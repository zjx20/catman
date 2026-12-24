import { CollaborationManager } from "./core/collaboration/manager.js";
import { internal as collabKey } from "./core/collaboration/store.js";
import { delegated, validGrant } from "./core/mcp/delegation.js";
import type { Delegates } from "./core/mcp/tasks.js";
import { scheduleStorageHealth } from "./core/storage-health.js";
import { controlPath, readablePath, initStorage, initClaude } from "./core/storage.js";
import { ContextStore, requireExecutionLayout, readExecutionState } from "./core/execution/contexts.js";
import { RuntimeManager } from "./core/execution/runtime.js";
import { VaultService } from "./core/execution/vault.js";
import { parseVaultReleaseBinding, VaultReleasePush, type VaultReleaseBinding } from "./core/execution/vault-release-push.js";
import { VaultStore } from "./core/execution/vault-store.js";
import { createVaultWeb, startVaultWeb, vaultWebConfig } from "./dashboard/vault-web.js";
import { OpsManager } from "./core/execution/ops.js";
import { CapabilityBroker } from "./core/execution/broker.js";
import { resolveHarness } from "./core/execution/harness.js";
import { ModelCatalog } from "./core/execution/model-catalog.js";
import { ContextScriptRunner } from "./core/execution/cron-runner.js";
import { ExecutionApi } from "./dashboard/api-execution.js";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadConfig, type Config } from "./config.js";
import { Agent } from "./core/agent.js";
import { SessionManager } from "./core/session.js";
import { FileStore, readJsonFile } from "./core/file-store.js";
import { Gateway } from "./core/gateway.js";
import { UserRegistry } from "./core/users.js";
import { adminBaseline, initialSharedAgentsMd } from "./core/persona.js";
import { TokenAlerter } from "./core/token-alert.js";
import { allowAll, type AdmissionPolicy } from "./core/admission.js";
import { GlobalSettings } from "./core/settings.js";
import { PrefsStore } from "./core/prefs.js";
import { TurnTokens } from "./core/turn-tokens.js";
import { generatedSkillsDir, migrateLegacySkills, writeSkills } from "./core/skills.js";
import { NotifyTokens } from "./core/notify-tokens.js";
import { writeNotifyBin } from "./core/notify-bin.js";
import { NotifyRateLimiter } from "./dashboard/api-notify.js";
import { StdinChannel } from "./channels/stdin.js";
import { BridgeChannel } from "./channels/bridge.js";
import { IpcClient } from "./ipc/client.js";
import { IpcAccountsProxy } from "./dashboard/accounts-proxy.js";
import { DashboardChannel } from "./channels/dashboard.js";
import { CompositeChannel, compositeAdmission } from "./channels/composite.js";
import type { Channel } from "./channels/types.js";
import type { AttachmentLimits } from "./core/attachments.js";
import { Dashboard } from "./dashboard/server.js";
import { installLogStamps, redirectConsoleToStderr } from "./core/log-stamp.js";
import { findAppRoot, readVersion, versionLine, type VersionInfo } from "./core/version.js";
import { syncSrcRepoToRelease } from "./core/src-repo-sync.js";
import { runSelfCheck } from "./core/selfcheck.js";
import { ScriptDeployControl } from "./core/deploy.js";
import { CalendarStore } from "./core/cron/calendar.js";
import { CronStore, DEFAULT_RUN_MAX_AGE_MS } from "./core/cron/store.js";
import { CronScheduler } from "./core/cron/scheduler.js";
import { RealAgentTaskRunner } from "./core/cron/agent-runner.js";
import { NoticeSpool } from "./core/cron/notices.js";
import type { CronApiDeps } from "./dashboard/api-cron.js";
import { formatDeployReport, parseDeployReport } from "./core/deploy-report.js";
import { RescueRunner } from "./rescue/runner.js";

async function main(): Promise<void> {
  // 第一件事:给所有 console 输出加时间戳。放在最前面,连启动期的日志也带上 ——
  // 排查发送失败之类的问题时,"这两条隔了多久"是最基本的信息。
  installLogStamps();

  // 自检模式:装配一遍 + 探一次大脑就退出,不起渠道、不起 dashboard、不碰真实数据。
  // 部署流水线在**切换之前**跑它,所以这个分支必须排在任何会碰 /data 的动作前面。
  if (process.env["CATMAN_SELFCHECK"]) return await selfCheckMain();

  const version = readVersion();
  console.info(`catman 启动中,${versionLine(version)}`);

  const config = loadConfig();

  // ── 守护人格:机械层**先于装配**起来 ──────────────────────────────
  //
  // 顺序就是这条不变量本身。它存在的理由是「失败域诚实条款」:磁盘满 / 内存尽 /
  // token 过期这三样同样会废掉大脑 —— 而那正是最需要看门狗与状态页的时候。
  // 放在装配之后的话,一次 `mkdirSync` 或 `writeSkills` 写盘失败就会让整个进程退出,
  // **状态页从来没起过** —— 于是"大脑起不来时它还在"这句话只是一句注释,不是事实。
  // (这正是评审在 IPC secret 那条上抓到的同一类错误:注释描述了一个不存在的东西。)
  //
  // 所以:它自带 try/catch,起不来只记一行,绝不拖垮别的;而下面的装配若失败,
  // 守护人格**不退出** —— 见文件末尾 main().catch 的分流。
  let rescueRef: RescueRunner | undefined;
  if (config.persona === "rescue") {
    try {
      rescueRef = new RescueRunner({
        dataDir: config.mainDataDir,
        releasesDir: config.releasesDir,
        deployDir: config.deployDir,
        courierDir: config.courierDir,
        primaryContainer: process.env["CATMAN_CONTAINER"] ?? "catman",
        courierContainer: process.env["CATMAN_COURIER_CONTAINER"] ?? "catman-courier",
        statusPort: config.rescueStatusPort,
        token: rescueToken(config),
      });
      rescueRef.start();
    } catch (err) {
      console.error("[rescue] 机械层起不来(这很严重,它本该是最后一道):", err);
    }
  }

  requireExecutionLayout(config.dataDir);

  initStorage(config, "controller");
  // 控制面探测使用独立配置。聊天和 cron 的 SDK HOME 仍按上下文隔离。
  const configDir = initClaude(config.dataDir, process.env.CLAUDE_CONFIG_DIR);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  mkdirSync(config.workspaceDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });


  const modelCatalog = new ModelCatalog({
    config,
    cachePath: `${config.dataDir}/execution/model-catalog.json`,
    configDir,
  });

  // 配置三层由外到内装配:全局层要先建,每用户层拿它当默认值,会话层拿它算超时。
  const settings = new GlobalSettings({
    path: config.settingsPath,
    env: { ...config, adminUserKeys: resolveAdminBaseline(config) },
    dynamicModels: () => modelCatalog.dynamicAllowlist(),
  });
  const prefs = new PrefsStore({
    path: config.prefsPath,
    // 传函数不是快照:管理员改了全局默认要立刻跟随,不能等重启。
    defaults: () => settings.effective(),
    compatibleModel: (harness, model) => modelCatalog.compatibleModelFor(harness, model),
  });

  let gatewayRef: Gateway | undefined;
  const contexts = new ContextStore(config.dataDir);
  let collab: CollaborationManager | undefined;
  let delegates: Delegates | undefined;
  const runtimes = new RuntimeManager(config, contexts, {
    delegation: (key, id) => collabKey(key) ? collab?.scope(key,id) : delegates?.scope(key, id),
    media: (r, req, res, path) => broker.proxy(req,res,r,path),
    isAdmin: userKey => settings.isAdmin(userKey),
    collaborationBusy: id => !!collab?.executing(id),
    harnessFor: (userKey,id) => collab?.harness(userKey) ?? prefs.effective(userKey,contexts.get(id,userKey)?.choice).harness,
    disabledSkills: () => settings.effective().disabledSkills,
    notify: async (userKey, text) => {
      if (!gatewayRef) throw new Error("渠道尚未启动");
      await gatewayRef.push(userKey, text, "announce");
    },
  });
  const broker: CapabilityBroker = new CapabilityBroker(config.dataDir + "/execution/shared-tools.json", runtimes,
    userKey => settings.isAdmin(userKey), {
      // 沿用本部署共享 mc 客户端的默认服务地址。管理员的同名配置可覆盖或禁用此映射。
      delegateServices: { mediacenter: {url:"http://mediacenter:8080"} },
    });
  const ops = new OpsManager(config, contexts, runtimes, {
    isAdmin: userKey => settings.isAdmin(userKey),
    notify: (userKey, contextId, text) => runtimes.notifyUser(userKey, contextId, text),
  });
  let vaultConfig: ReturnType<typeof vaultWebConfig>;
  let enrollmentReady = false;
  if (config.persona === "primary") {
    try { vaultConfig = vaultWebConfig(config.dataDir, process.env); }
    catch (error) { console.error("[vault] 保险箱配置无效:", (error as Error).message); }
  }
  const vaultStore = vaultConfig && new VaultStore(vaultConfig.dataDir, vaultConfig.keyDir);
  let releaseBinding: VaultReleaseBinding | undefined;
  if (config.persona === "primary" && process.env.CATMAN_RELEASE_VAULT_PUSH) {
    try { releaseBinding = parseVaultReleaseBinding(process.env.CATMAN_RELEASE_VAULT_PUSH); }
    catch { console.error("[vault-release] 发布绑定无效"); }
  }
  const vault = vaultConfig && vaultStore && new VaultService({
    store: vaultStore,
    isAdmin: user => settings.isAdmin(user),
    mayEnroll: () => enrollmentReady,
    mayEnrollRelease: (user, name) => releaseBinding?.owner === user && releaseBinding.credential === name && settings.isAdmin(user),
    origin: vaultConfig.origin,
    notify: (scope, text) => runtimes.notifyUser(scope.userKey, scope.contextId, text),
    notifyEnrollment: async (userKey, text) => {
      if (!gatewayRef) throw new Error("渠道尚未启动");
      await gatewayRef.push(userKey, text, "announce");
    },
  });
  const vaultWeb = vault && createVaultWeb(vault);
  const execution = { contexts, runtimes, broker, ops, modelCatalog, vault };
  const agent = new Agent(config, execution);
  const sessions = new SessionManager({
    store: new FileStore(config.statePath),
    timeoutMs: config.sessionTimeoutMs,
    timeoutMsFor: (userKey) => prefs.effective(userKey).sessionTimeoutMs,
  });
  sessions.coalesce((key,id)=>{
    const c=contexts.bySession(key,id);
    return c?.kind==="chat" && c.sdkStarted ? c.logicalId ?? c.sdkSessionId : id;
  });
  const users = new UserRegistry({
    path: config.usersPath,
    workspaceRoot: config.workspaceDir,
  });
  // 只在共享指令缺席时初始化；RuntimeManager 在创建 worker 时合并共享与个人指令。
  users.ensureSharedAgentsMd(initialSharedAgentsMd(config.persona));
  const turns = new TurnTokens();
  turns.runtimeResolver = token => {
    const runtime = runtimes.resolve(token);
    if (!runtime || delegated(runtime.userKey)) return undefined;
    return turns.allFor(runtime.userKey).find(turn => turn.contextId === runtime.contextId) ?? {
      userKey: runtime.userKey, contextId: runtime.contextId, detached: true,
      abort: new AbortController(), done: Promise.resolve(),
      progress: { startedAt: runtime.createdAt, steps: 0, lastAt: runtime.lastInteractionAt, fed: 0 },
    };
  };

  // 接口说明做成 skill(按需加载,常态不占 token)。每次启动按权限分层写入 generated-skills,保证跟代码同步。
  // 主人格同时平滑迁移存量 claude/skills 中的自定义共享 skill 到 shared/skills/{user,admin}。
  const releaseRoot = findAppRoot();
  if (config.persona === "primary") {
    migrateLegacySkills(config.dataDir, releaseRoot);
  }
  const skillSources = { dataDir: config.dataDir, ...(releaseRoot ? { releaseDir: releaseRoot } : {}) };
  const refreshSkills = () =>
    writeSkills(
      generatedSkillsDir(config.dataDir),
      { modelAllowlist: settings.effective().modelAllowlist },
      {
        srcDir: config.srcDir,
        deployBinDir: `${config.deployDir}/bin`,
        releasesDir: config.releasesDir,
        deployDir: config.deployDir,
        courierDir: config.courierDir,
      },
      config.persona,
    );
  refreshSkills();
  modelCatalog.onChange(refreshSkills);

  // 推送令牌与 `catman-notify`。
  //
  // 这一对存在的理由是一句一直兑现不了的承诺:脱钩的长任务活得过会话,但回合令牌
  // 不会,于是"跑完通知你"从来只能说成"你下次开口时我再去看日志"。令牌落盘(寿命
  // 与回合无关),脚本挂进回合 PATH —— 与 skill 同一条规矩:每次启动覆盖写,
  // 真相源是代码不是磁盘。
  const notifyTokens = new NotifyTokens(controlPath(config.dataDir, "notify-tokens.json"));
  const binDir = `${config.dataDir}/bin`;
  writeNotifyBin(binDir, config.apiBase);

  // 守护人格**不给**部署控制面:它跑 pinned release,不自进化;而 `/发布` `/回滚`
  // 是全局动作,让两个人格都能发等于多了一条谁也说不清是谁按的路径。
  // 它要动版本时走的是状态页上那个按钮(或看门狗自动),两者都经固化的 deployer。
  const releasePush = config.persona === "primary" ? new VaultReleasePush({
    ...(releaseBinding ? { binding: releaseBinding } : {}),
    ...(vaultStore ? { store: vaultStore } : {}),
    statePath: controlPath(config.dataDir, "vault-release-push.json"),
    releasesDir: config.releasesDir,
    ...(version?.sha ? { runningSha: version.sha } : {}),
    supportsVault: () => {
      try { return readFileSync(`${config.deployDir}/bin/deployer.sh`, "utf8").includes("--vault-push)"); }
      catch { return false; }
    },
    latestReport: () => parseDeployReport(readJsonFile<unknown>(`${config.deployDir}/report.json`, undefined)),
    isAdmin: userKey => settings.isAdmin(userKey),
    notify: async (userKey, text) => {
      console.info(`[vault-release] ${text}`);
      if (!gatewayRef) throw new Error("渠道尚未启动");
      await gatewayRef.push(userKey, text, "announce");
    },
  }) : undefined;
  const deploy = config.persona === "rescue" ? undefined : resolveDeployControl(config, version, releasePush);

  // 有一条还没送出去的部署结果就在启动时打出来,**无条件**。
  // 网关起来之后会主动把它推给该收到的人(发起人;没有发起人时是管理员名单的第一位),
  // 但推送要有一份可用的回复上下文,而"名单为空"或"上下文已失效"时没有任何人收得到。
  // 而这恰恰是最不能丢的一条:用户接下来说的话,都建立在"改动已生效"这个错误前提上。
  // 日志是它唯一不依赖任何配置的出口,所以不管播不播得出去,先在这里留一份。
  // 只打不标记已播报:该收到的人照样会收到。
  const pendingReport = deploy?.pendingReport();
  if (pendingReport) {
    console.warn(`[deploy] 有一条尚未播报的部署结果:${formatDeployReport(pendingReport)}`);
  }

  // 部署之后把源码仓库的主线拨到线上版本 —— deployer 干不了这件事(源码仓库属 10001,
  // 它跑在 10002 下,`.git` 对它不可写),而 catman 每次部署后都会重启,启动这一刻
  // 正好既知道自己是哪个 sha、又拥有那个仓库。不做的话下次开分支的基线天生陈旧,
  // 分叉就成了默认结果。守护人格不参与:它跑 pinned、且 /data 对它只读。
  //
  // **不 await**:这是省事用的,不值得让启动为它多等一毫秒,更不该被它拖垮。
  if (config.persona !== "rescue" && version) {
    void syncSrcRepoToRelease({
      srcDir: config.srcDir,
      sha: version.sha,
      // **不能传 version.branch** —— 那是制备时所在的分支(evolve/xxx),不是主线。
      // 传它的话这里会变成"把刚制备完的那个临时分支拨到它自己",静默空转。
      mainline: config.upstreamBranch,
    })
      .then((r) => {
        if (r.detail) console.info(`[deploy] ${r.detail}`);
        if (r.dropped.length) console.info(`[deploy] 顺手删掉已合入的分支:${r.dropped.join(" ")}`);
      })
      .catch((err) => console.warn(`[deploy] 同步源码仓库失败(不影响运行):${err}`));
  }

  // 聊天记录落盘:网页没有本地记录,不存的话重启后页面空白、而助手那边的会话还在。
  const chat = new DashboardChannel({ path: config.chatLogPath });
  // 闭包读 settings:改了上限立刻生效,与 maxConcurrentTurns 那套一致。
  // gateway 要在 createChannel 之后建,而 bridge 的 onDetach 要指向 gateway ——
  // 用一个后填的引用打破这个环。detach 帧在 gateway 装好之前不可能到达
  // (bridge 要等 start() 才开始拉取),所以这里的 undefined 窗口是安全的。
  let cronRef: { store: CronStore; calendar: CalendarStore } | undefined;
  const { channel, admission, ipcClient: bridgeClient } = createChannel(
    config,
    chat,
    () => {
      const s = settings.effective();
      return { maxImageBytes: s.maxImageBytes, maxImagesPerTurn: s.maxImagesPerTurn };
    },
    (userKey) => gatewayRef?.detachUser(userKey),
  );
  if (config.persona==="primary") collab = new CollaborationManager({
    contexts, runtimes, agent, catalog: modelCatalog, reminderEvery: config.collabReminderEvery,
    currentHarness: (user,id) => prefs.effective(user,contexts.get(id,user)?.choice).harness,
    admitted:user => admission(user).ok,
    allowlist:()=>settings.hasExplicitModelAllowlist() ? settings.effective().modelAllowlist : undefined,
    slot:()=>gatewayRef?.delegateSlot(),
    wake:(ctx,text,begin,signal)=>gatewayRef?.wakeCollaboration(ctx,text,begin,signal),
    notify:(user,text)=>gatewayRef!.push(user,text,"announce"),
  });
  const gateway = new Gateway({
    delegateCommand: (parent, arg) => delegates?.command(parent, arg) ?? "当前未启用 MCP 委派。",
    execution: {...execution,collab},
    modelCatalog,
    channel,
    agent,
    sessions,
    users,
    prefs,
    settings,
    turns,
    apiBase: config.apiBase,
    notifyTokens,
    binDir,
    admission,
    version,
    persona: config.persona,
    skillSources,
    // token 到期告警的微信出口。仅当前 Harness 支持本地 OAuth 过期时间戳时才启用告警,
    // API Key 模式或 env 长效 token 没有这份信息,安静跳过 —— 绝不编。
    tokenAlert: new TokenAlerter({
      expiry: () => resolveHarness(config).credentialExpiry?.(configDir),
      seenPath: controlPath(config.dataDir, "token-alert-seen.json"),
    }),
    ...(deploy ? { deploy } : {}),
    ...(releasePush ? { releasePush } : {}),
    // /切换会话 切换前确认目标的 JSONL 还在(兼容 Claude SDK 目录与控制面 transcripts 目录) ——
    // 记录没了 resume 必然失败,提前给句人话并出清死引用,比让回合炸出原始报错友好得多。
    sessionExists: (userKey, sessionId) => contexts.sessionExists(userKey, sessionId),
    quota: {
      timeZone: config.tz,
      windowsFor(userKey, sessionId, signal) {
        let harness: Config["harness"];
        if (sessionId === undefined) {
          const current = sessions.currentOf(userKey);
          harness = prefs.effective(userKey,current ? contexts.bySession(userKey,current.sessionId)?.choice : sessions.draftFor(userKey)).harness;
        } else {
          const context = contexts.bySession(userKey, sessionId);
          if (!context?.harness || (context.logicalId ?? context.sdkSessionId) !== sessionId) return undefined;
          harness = context.harness;
        }
        return resolveHarness({ harness, acpUpstream: config.acpUpstream }).getQuotaWindows?.({ broker }, signal);
      },
    },
    // 提醒轮询:取超时时长的 1/10,但不短于 1 分钟。
    reminderIntervalMs: Math.max(60_000, Math.floor(config.sessionTimeoutMs / 10)),
    // `/任务` 的数据源。任务表在 gateway 之后才建,用一个后填的引用打破这个环 ——
    // 与上面 gatewayRef 同一个手法,而且 `/任务` 要等用户开口才可能被调到。
    cron: {
      jobsOf: (userKey) => cronRef?.store.ofUser(userKey) ?? [],
      tz: config.tz,
      calendar: () => cronRef?.calendar.data(),
    },
  });
  gatewayRef = gateway;

  // ── 定时任务 ────────────────────────────────────────────────────
  //
  // **只在主人格里跑。** 守护人格挂的主 /data 是只读的,执行记录一个字都写不下去;
  // 而"每类状态只有一个写者"这条纪律里,任务表的写者就是主人格。两边都跑的话,
  // 一次 `/救援` 期间两个进程会各自去点同一批火。
  const cron =
    config.persona === "primary"
      ? createCron(config, settings, turns, gateway, {
          agent,
          users,
          prefs,
          notifyTokens,
          binDir,
          skillSources,
          contexts, runtimes, modelCatalog,
        })
      : undefined;
  cronRef = cron;

  const adminToken = resolveAdminToken(config);
  // 渠道起来之前一律报 bootOk=false:部署的健康门等的就是这个翻转,
  // 提前报 true 会让它把一个还没就绪的进程判成部署成功。
  let bootOk = false;
  const startedAt = Date.now();
  const dashboard = new Dashboard({
    configDir,
    workspaceRoot: config.workspaceDir,
    port: config.dashboardPort,
    adminToken,
    users,
    ...(bridgeClient ? { accounts: new IpcAccountsProxy(bridgeClient) } : {}),
    chat,
    contexts,
    executionApi: new ExecutionApi({ config, collab, contexts, runtimes, broker, turns, ops, vault, releasePush, isAdmin: userKey => settings.isAdmin(userKey) }),
    selfApi: { turns, prefs, users, sessions, settings, configDir, contexts, modelCatalog },
    notifyApi: {
      tokens: notifyTokens,
      limiter: new NotifyRateLimiter(),
      // 与定时任务播报同一条出路,于是也同享那份纪律:发不出去有信使的发件队列兜着。
      push: (userKey, text) => gateway.push(userKey, text, "announce"),
    },
    ...(cron ? { cronApi: cron.api } : {}),
    ...(cron
      ? {
          cronAdmin: {
            store: cron.store,
            calendar: cron.calendar,
            scheduler: cron.scheduler,
            tz: config.tz,
            enabled: () => settings.effective().cronEnabled,
          },
        }
      : {}),
    adminApi: { settings, prefs, users },
    health: {
      version,
      bootOk: () => bootOk,
      channels: () => channel.health?.() ?? [],
      gateway: () => gateway.healthSnapshot(),
      startedAt,
    },
  });

  // 保留期清理以 ContextStore 为范围，跳过 cron 和活跃 runtime；删除后同步清理路由死引用。
  const runCleanup = () => {
    const deletedSessionIds: string[] = [];
    let cleanedContexts = 0;
    const active = new Set(runtimes.all().map(runtime => runtime.contextId));
    const keep = collab?.prune(settings.effective().retentionMs);
    for (const context of contexts.all()) {
      if (collabKey(context.userKey) || keep?.has(context.id)) continue;
      if (context.kind === "chat" && !active.has(context.id) && Date.now() - context.lastActivityAt > settings.effective().retentionMs) {
        deletedSessionIds.push(context.logicalId ?? context.sdkSessionId,context.sdkSessionId, ...(context.previousSessionIds ?? []));
        contexts.remove(context.id);
        cleanedContexts += 1;
      }
    }
    // 当前会话与 /切换会话 的历史名单都要剔除死引用,否则会把用户领到
    // 一段 resume 必然失败的会话上。
    sessions.dropSessionIds(deletedSessionIds);
    if (cleanedContexts) console.info(`[cleanup] 清理了 ${cleanedContexts} 个过期会话`);
  };
  runCleanup();

  // 清理间隔不同:它是 setInterval 的参数,改了必须重建定时器才生效。
  let cleanupTimer = scheduleCleanup(settings.effective().cleanupIntervalMs);
  settings.onChange(() => {
    clearInterval(cleanupTimer);
    cleanupTimer = scheduleCleanup(settings.effective().cleanupIntervalMs);
  });
  function scheduleCleanup(intervalMs: number): NodeJS.Timeout {
    const t = setInterval(runCleanup, intervalMs);
    t.unref?.();
    return t;
  }

  const stopStorageHealth = config.persona === "primary" ? scheduleStorageHealth(config.dataDir, contexts) : undefined;
  let stopDelegates: (() => Promise<void>) | undefined;
  const shutdown = async () => {
    collab?.stop();
    await stopDelegates?.();
    stopStorageHealth?.();
    console.info("正在关闭 catman…");
    clearInterval(cleanupTimer);
    // 只停轮询,**不碰在跑的容器**:它们是 detached 的,本来就该活过这次重启,
    // 回来之后照常认领(见 cron/docker.ts 开头)。
    cron?.scheduler.stop();
    modelCatalog.close();
    runtimes.close();
    ops.close();
    vault?.close();
    releasePush?.close();
    vaultWeb?.closeAllConnections();
    vaultWeb?.close();
    agent.close();
    await broker.close();
    await gateway.stop();
    await dashboard.stop();
    await rescueRef?.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // dashboard 先起:渠道连接可能要好几秒,这期间 /health 就该答得出
  // (bootOk=false),否则 deployer 的健康门只能干等到超时,分不清"还在起"
  // 与"起不来"。
  if (vaultWeb && vaultConfig) {
    try {
      await startVaultWeb(vaultWeb, vaultConfig.port);
      enrollmentReady = true;
    } catch (error) { console.error("[vault] 录入页监听失败:", (error as Error).message); }
  }
  dashboard.start();
  await gateway.start();
  // 调度器**排在渠道之后**起:它起来就会去收上一轮遗留的执行,而收完是要发通知的 ——
  // 渠道还没起来时那条结果只能石沉大海,而它恰恰是用户睡前定下、等着看的那一条。
  modelCatalog.start();
  cron?.scheduler.start();
  runtimes.start();
  ops.start();
  collab?.start();
  vault?.start();
  releasePush?.start();

  // 默认关闭，按需加载 MCP SDK，不给守护人格和未启用的实例增加常驻负担。
  if (config.persona === "primary" && process.env.CATMAN_MCP_ORIGIN) {
    try {
      const { accessConfig, mcpServer } = await import("./core/mcp/server.js");
      const { Delegates } = await import("./core/mcp/tasks.js");
      const { startRunner } = await import("./core/mcp/runner.js");
      const { publicDelegateSkills } = await import("./core/skills.js");
      const cfg = accessConfig(process.env)!;
      const accounts = bridgeClient && new IpcAccountsProxy(bridgeClient);
      let bound = new Set<string>(), validUntil = 0;
      async function refresh() {
        if (!accounts) return;
        const list = await accounts.list();
        bound = new Set(list.filter(a => a.boundUserId).map(a => "wechat:" + a.accountId + ":" + a.boundUserId));
        validUntil = Date.now() + 60_000;
      }
      await refresh();
      const policy = readExecutionState<{defaults?: string[]; deny?: string[]}>(
        config.dataDir + "/execution/delegates/policy.json", {});
      if (!policy || Array.isArray(policy) || typeof policy !== "object" || Object.keys(policy).some(k => !["defaults", "deny"].includes(k)) ||
          ![policy.defaults,policy.deny].every(a => a === undefined || (Array.isArray(a) && a.every(validGrant))) ||
          policy.defaults?.some(id => !id.startsWith("public:"))) throw Error("委派策略格式无效");
      const store = new Delegates({
        defaults: policy.defaults, deny: policy.deny,
        root: config.dataDir, origin: cfg.origin,
        publicSkills: () => publicDelegateSkills(skillSources, settings.effective().disabledSkills ?? []),
        disabledSkills: () => settings.effective().disabledSkills ?? [],
        binding: (owner,id) => {
          const [kind,name] = id.split(":");
          if (kind === "vault" || kind === "oauth") return vaultStore?.metadata(owner,name!,kind === "vault" ? "http" : "oauth")?.revision;
          return broker.delegatedVersion(owner,id);
        },
        allowed: owner => admission(owner).ok && (!owner.startsWith("wechat:") || (Date.now() < validUntil && bound.has(owner))),
        notify: async (owner, text) => { await gateway.push(owner, text, "announce"); },
        transcript: (key, id) => {
          const c = contexts.get(id, key);
          if (!c || !delegated(key) || !c.sdkStarted) return "";
          return contexts.read(c.sdkSessionId, key).filter(e => e.role === "assistant" && e.text)
            .map(e => e.text).join("\n\n").slice(0, 256 * 1024);
        },
        purge: key => {
          if (!/^delegate:[a-f0-9]{16}:worker$/.test(key) || runtimes.all(key).length) throw new Error("执行环境尚未回收");
          for (const c of contexts.all(key)) contexts.remove(c.id);
          rmSync(users.workspaceDirOf(key), { recursive: true, force: true });
        },
        cleanup: (key, id) => {
          if (!delegated(key) || runtimes.all(key).some(r => r.contextId === id)) throw new Error("执行环境尚未回收");
          if (contexts.get(id, key)) contexts.remove(id);
        },
      });
      const http = mcpServer(cfg, store);
      await new Promise<void>((resolve, reject) => {
        http.once("error", reject);
        http.listen(cfg.port, "0.0.0.0", () => { http.off("error", reject); resolve(); });
      });
      http.on("error", () => console.error("[mcp] 监听异常"));
      delegates = store;
      const poll = setInterval(() => { void refresh().catch(() => console.warn("[mcp] 账号绑定刷新失败")); }, 20_000);
      const stop = startRunner(store, { gateway, contexts, runtimes, agent, turns, prefs });
      stopDelegates = async () => { clearInterval(poll); http.close(); http.closeAllConnections(); await stop(); };
      console.info("[mcp] 委派入口已启用", cfg.port);
    } catch (error) {
      console.error("[mcp] 委派入口未启动", (error as NodeJS.ErrnoException).code ?? (error as Error).name);
    }
  }
  bootOk = true;
  console.info(`catman 已启动,渠道=${channel.name},${versionLine(version)}`);
}

/**
 * 装配定时任务:任务表 + docker 执行面 + 调度器 + 给 agent 用的接口。
 *
 * 配置一律**现读**(闭包里 `settings.effective()`),与并发上限、图片闸门同一套 ——
 * 管理员在 dashboard 上把总开关关掉,下一次 tick 就停,不必重启。
 */
function createCron(
  config: Config,
  settings: GlobalSettings,
  turns: TurnTokens,
  gateway: Gateway,
  deps: {
    agent: Agent;
    users: UserRegistry;
    prefs: PrefsStore;
    notifyTokens: NotifyTokens;
    binDir: string;
    skillSources: { dataDir: string; releaseDir?: string };
    contexts: ContextStore;
    runtimes: RuntimeManager;
    modelCatalog: ModelCatalog;
  },
): { store: CronStore; calendar: CalendarStore; scheduler: CronScheduler; api: CronApiDeps } {
  const calendar = new CalendarStore({
    path: `${config.dataDir}/cron/calendar.json`,
  });
  const store = new CronStore({
    dir: `${config.dataDir}/cron`,
    contexts: deps.contexts,
    hostDataRoot: config.hostDataDir,
    // 宿主路径由**装配处**给出:只有这里同时知道容器内与宿主两个视角。
    ...(config.hostDataDir ? { hostDir: `${config.hostDataDir.replace(/\/$/, "")}/cron` } : {}),
  });
  const scheduler = new CronScheduler({
    store,
    calendar: () => calendar.data(),
    notify: (userKey, text, kind) => gateway.push(userKey, text, kind),
    runner: new ContextScriptRunner(deps.contexts, deps.runtimes, store),
    contextBusy: job => {
      const context = deps.contexts.all(job.userKey).find(c => c.jobId === job.id);
      const runtime = context && deps.runtimes.all(job.userKey).find(r => r.contextId === context.id);
      return !!runtime && (runtime.tasks.some(t => t.status === "running") || runtime.sdkTasks.some(t => !t.ambient));
    },
    stopContext: async job => {
      const context = deps.contexts.all(job.userKey).find(c => c.jobId === job.id);
      if (context) await deps.runtimes.stop(context.id, "cron 任务停止或被替换");
    },
    // agent 任务的执行面。它自己铸令牌、自己挑 skill —— 与用户回合共用同一份
    // 环境组装规则(core/turn-env.ts),抄两份迟早走样。
    agentRunner: new RealAgentTaskRunner({
      agent: deps.agent,
      contexts: deps.contexts,
      modelCatalog: deps.modelCatalog,
      users: deps.users,
      prefs: deps.prefs,
      settings,
      turns,
      apiBase: config.apiBase,
      persona: config.persona,
      skillSources: deps.skillSources,
      // 定时 agent 任务里的助手同样会起长任务,`catman-notify` 对它一样有用。
      notifyTokens: deps.notifyTokens,
      binDir: deps.binDir,
      // 定时 agent 任务跑在同样的会话容器里,私有目录对它一样该在 —— 用户让它
      // "每天早上收一遍邮件"时,它要读的正是那份凭据。

    }),
    // 静默时段攒下来的结果。落盘 —— 部署很可能就发生在攒着的那几个小时里。
    notices: new NoticeSpool(`${config.dataDir}/cron/notices.json`),
    runtime: () => {
      const s = settings.effective();
      return {
        enabled: s.cronEnabled,
        maxConcurrent: s.cronMaxConcurrent,
        catchUpMs: s.cronCatchUpMs,
        runMaxAgeMs: DEFAULT_RUN_MAX_AGE_MS,
      };
    },
    tz: config.tz,
  });
  const api: CronApiDeps = {
    turns,
    store,
    scheduler,
    validateContext: () => {
      const s = settings.effective();
      return {
        defaultTz: config.tz,
        minIntervalMs: s.cronMinIntervalMs,
        defaultKeepRuns: s.cronKeepRuns,
        modelAllowlist: s.modelAllowlist,
        hostDataDir: config.hostDataDir,
        now: Date.now(),
        calendar: calendar.data(),
      };
    },
    tz: config.tz,
  };
  return { store, calendar, scheduler, api };
}

/**
 * 自检入口。结论以**单行 JSON** 打到 stdout —— deployer 是脚本,人也可能直接
 * `docker run` 它,两边都要能读。退出码只有 0/1:分类信息在 JSON 里,
 * 用退出码编码分类会诱使调用方去记一张数字表。
 */
async function selfCheckMain(): Promise<void> {
  // stdout 在这个模式下是**结果通道**,只该有最后那一行 JSON —— deployer 解析它来
  // 判定这份 release 能不能上线。console.log/info/debug 在 Node 里默认也写 stdout,
  // 漏一行进去 deployer 就读不到 JSON,于是好版本被判死。见 redirectConsoleToStderr。
  redirectConsoleToStderr();
  const result = await runSelfCheck();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  console.info(`[selfcheck] ${result.ok ? "通过" : `失败(${result.category})`}:${result.detail}`);
  process.exit(result.ok ? 0 : 1);
}

/**
 * 建渠道,同时给出配套的准入策略 —— 「谁能用」和「消息从哪来」是同一个决定,
 * 分开配置容易出现新渠道忘了配准入、结果全放行。
 *
 * dashboard 聊天始终在列:它的入口本身就要 admin token 才进得来,所以准入放行。
 * 复合渠道对未登记的 channel 前缀一律拒绝 —— 漏配应当表现为不工作,而不是没防护。
 */
function createChannel(
  config: Config,
  chat: DashboardChannel,
  /** 图片闸门。取函数而非值 —— 管理员改了上限,下一张图就按新值走,不必重启。 */
  limits: () => AttachmentLimits,
  /** 收到 detach 控制帧:把这个用户的在飞回合转后台。 */
  onDetach: (userKey: string) => void,
): {
  channel: Channel;
  admission: AdmissionPolicy;
  /** 有信使时给出,dashboard 的账号页靠它代理过去。 */
  ipcClient?: IpcClient;
} {
  const kind = process.env.CATMAN_CHANNEL ?? "stdin";
  const byChannel: Record<string, AdmissionPolicy> = { dashboard: allowAll };
  let primary: Channel;
  let ipcClient: IpcClient | undefined;
  switch (kind) {
    case "stdin":
      // 本地测试通道,消息只可能来自跑这个进程的人。
      primary = new StdinChannel(limits);
      byChannel["stdin"] = allowAll;
      break;
    case "wechat": {
      // 微信连接**不在这个进程里** —— 它归信使(见 src/courier/)。这里只有一根管子。
      //
      // 准入随之也搬走了:信使在消息跨 IPC **之前**就判过,未获准的一步都不往前走。
      // 所以这里放行 —— 不是"没有准入",而是"准入在更前面"。写死成 allowAll 而不是
      // 留个 accountAdmission 的影子,是因为后者要 import accounts.ts,
      // 而人格进程**一行都不能 import 它**(见下面 assertNoAccountStore 的说明)。
      const secret = config.ipcSecret;
      if (!secret) {
        throw new Error(
          "CATMAN_CHANNEL=wechat 需要 CATMAN_IPC_SECRET —— 微信连接在信使进程里,人格靠它认身份",
        );
      }
      ipcClient = new IpcClient({ socketPath: config.ipcSocketPath, secret });
      primary = new BridgeChannel({
        client: ipcClient,
        spoolDir: `${config.courierDir}/spool`,
        onDetach,
      });
      byChannel["wechat"] = allowAll;
      break;
    }
    default:
      throw new Error(`未知渠道 CATMAN_CHANNEL=${kind}`);
  }
  return {
    channel: new CompositeChannel([primary, chat]),
    admission: compositeAdmission(byChannel),
    ...(ipcClient ? { ipcClient } : {}),
  };
}

/**
 * 装配部署控制面 —— 只在这台机器**真的固化过部署脚本**时才给。
 *
 * 判据是那个脚本存不存在,而不是某个开关:开关会与现实脱节(配了开关但没 bless,
 * 于是 `/回滚` 起一个不存在的脚本然后报一句看不懂的 ENOENT)。没有它时网关会
 * 明说"这台机器没配自进化",本地开发与 stdin 调试就是这种情况。
 */
function resolveDeployControl(
  config: Config,
  version: VersionInfo | undefined,
  releasePush?: VaultReleasePush,
): ScriptDeployControl | undefined {
  const runnerPath = `${config.deployDir}/bin/deployer-run.sh`;
  if (!existsSync(runnerPath)) return undefined;
  console.info(`[deploy] 已固化的部署脚本:${runnerPath}`);
  return new ScriptDeployControl({
    runnerPath,
    reportPath: `${config.deployDir}/report.json`,
    seenPath: config.deploySeenPath,
    // 里程碑由固化的 deployer 追加。这台机器上那份还不会写时,文件不存在 =
    // 没有里程碑可播,报告照旧 —— 部署机制属 Tier 3,它的更新要经人。
    progressPath: `${config.deployDir}/progress.jsonl`,
    progressSeenPath: config.deployProgressSeenPath,
    releasesDir: config.releasesDir,
    historyPath: `${config.releasesDir}/verified-history.json`,
    runningSha: version?.sha,
    releasePush,
  });
}

/**
 * 取 dashboard 令牌。未配置 CATMAN_ADMIN_TOKEN 时自动生成一个并落盘复用 ——
 * 不阻塞启动(本地开发友好),但也不会出现无鉴权的 dashboard:
 * 能打开它的人可以扫码接入,而接入者拥有宿主 root 级别的能力。
 */
/**
 * 管理员名单的 env 基线:读盘 + 说一句日志,判断本身在 `core/persona.ts` 里。
 *
 * **只当基线,不写盘。** 本进程 settings.json 若显式设过 `adminUserKeys`,
 * 那份照旧赢 —— 与整套三层配置的优先级一致。
 */
function resolveAdminBaseline(config: Config): string[] {
  const main =
    config.persona === "rescue"
      ? readJsonFile<unknown>(readablePath(config.mainDataDir, "settings.json"), undefined)
      : undefined;
  const { keys, source } = adminBaseline(config.persona, config.adminUserKeys, main);
  if (config.persona !== "rescue") return keys;
  if (source === "inherited") {
    console.info(`[rescue] 管理员名单继承自主 settings.json:${keys.length} 人`);
  } else if (source === "empty") {
    // 说出来。否则管理员切过来发现自己什么都干不了,而日志里一个字都没有。
    console.warn(
      "[rescue] 主 settings.json 里没有 adminUserKeys —— 切到守护人格的人会是普通用户," +
        "看不到诊断用的 skill。可用 CATMAN_ADMIN_USER_KEYS 显式指定。",
    );
  }
  return keys;
}

/**
 * 守护人格的访问令牌。**只读,绝不生成。**
 *
 * 两个站点两份令牌意味着出事时人要先想起来是哪一份,而那时他正着急。所以它读的是
 * 主 dashboard 那一份(`CATMAN_ADMIN_TOKEN`,或主 /data 下那个文件)。
 * 读不到就给一个当场生成的随机值 —— 那等于**没人进得来**,但比"无鉴权"好:
 * 能打开这一页的人可以重启容器、回退版本。同时打一行日志说清是这种状态。
 */
function rescueToken(config: Config): string {
  if (config.adminToken) return config.adminToken;
  try {
    const existing = readFileSync(readablePath(config.mainDataDir, "dashboard-token"), "utf8").trim();
    if (existing) return existing;
  } catch {
    // 读不到 —— 落到下面那句。
  }
  console.error(
    "[rescue] 取不到主 dashboard 的令牌,状态页将无人可进。" +
      "在 .env 里设 CATMAN_ADMIN_TOKEN,或确认主 /data 已只读挂载进来。",
  );
  return randomBytes(16).toString("hex");
}

function resolveAdminToken(config: Config): string {
  if (config.adminToken) return config.adminToken;

  try {
    const existing = readFileSync(config.dashboardTokenPath, "utf8").trim();
    if (existing) return existing;
  } catch {
    // 不存在则生成。
  }
  const token = randomBytes(16).toString("hex");
  writeFileSync(config.dashboardTokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  console.warn(
    `[dashboard] 未设置 CATMAN_ADMIN_TOKEN,已自动生成访问令牌(也写入 ${config.dashboardTokenPath}):\n` +
      `  ${token}\n` +
      `  打开 http://<内网IP>:${config.dashboardPort}/?token=${token}`,
  );
  return token;
}

main().catch((err) => {
  console.error("catman 启动失败:", err);
  // 守护人格的机械层(看门狗 + 状态页)在装配**之前**就起来了,而它恰恰是为
  // "大脑起不来"这种处境准备的 —— 这里退出等于把最后一道防线跟着一起关掉。
  // 所以它只报错、继续跑;主人格与信使照旧退出(让 restart 策略去重试)。
  if (process.env["CATMAN_PERSONA"] === "rescue") {
    console.error("[rescue] 大脑那半没起来,机械层继续跑 —— 去状态页看看,它还在。");
    return;
  }
  process.exit(1);
});

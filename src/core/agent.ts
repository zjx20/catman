import { ChatHistory,historyHelp } from "./execution/history.js";
import { encodeProjectDir,sessionFileExists } from "./transcript.js";
import { traceId, traceEvent } from "./execution/turn-diagnostics.js";
import { randomUUID } from "node:crypto";
import type { SDKUserMessage, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../config.js";
import type { EffortLevel } from "./settings.js";
import type { Attachment } from "./attachments.js";
import { delegated } from "./mcp/delegation.js";
import { ContextStore, readTenantFile, type ExecutionContext } from "./execution/contexts.js";
import { RuntimeManager, networkEnvironment } from "./execution/runtime.js";
import { CapabilityBroker } from "./execution/broker.js";
import { resolveHarness, type HarnessSession } from "./execution/harness.js";
import type { ModelCatalog } from "./execution/model-catalog.js";
import { BUILTIN_SKILLS, skillsOnDisk } from "./skills.js";
import { neutralizeControlTags } from "./untrusted-content.js";
/**
 * Agent SDK 封装。目标:尽量还原 Claude Code 的行为("脾气"),
 * 关键是三项非默认配置 —— 系统提示词 preset、加载 setting sources、启用 skills。
 * 参考:code.claude.com/docs/en/agent-sdk/claude-code-features
 */

export interface AgentReply {
  partial?: boolean;
  /** 要发回给用户的最终文本。 */
  text: string;
  /** 本轮的 session id;供会话层记录以便下次 resume。 */
  sessionId: string;
  /** 是否为错误结果(鉴权失败、超限等)。 */
  isError: boolean;
  /** 这一轮实际用掉的模型往返数。后台续接靠它算"用户那份额度还剩多少"。 */
  turns?: number;
}

/** 一次回合中的中间过程事件,供上层向用户透出进度。 */
export type AgentProgressEvent =
  | { kind: "thinking"; text: string }
  /**
   * 助手**中途**说的话(不是最终答复)。
   *
   * "中途"这个限定是硬的:最终答复本身也是一个 text 块,原样透出去的话用户会
   * 收到两遍同一句话 —— 一遍当进度、一遍当正文。所以 text 块**延后一拍**发:
   * 只有当后面还有别的动作(又一个 text、思考、或工具调用)时,前一个 text 才
   * 确定不是答复,这时才把它交出去。回合结束时手上那个一律丢掉。
   */
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; input: unknown };

/** SDK 内容块里我们认得的那几样。只声明用得上的字段,免得跟着 SDK 的类型走。 */
export interface ContentBlockLike {
  readonly type: string;
  readonly thinking?: string;
  readonly text?: string;
  readonly name?: string;
  readonly input?: unknown;
}

/**
 * 内容块 → 进度事件。**存在的理由只有一条:text 块要延后一拍。**
 *
 * 最终答复本身也是一个 text 块,当场透出去用户就会收到两遍同一句话 ——
 * 一遍当进度、一遍当正文。而"这个 text 是不是最终答复"只有看它后面还有没有动静
 * 才知道:后面又来了块,它就是中途说的话;回合结束时它还攒着,它就是答复。
 *
 * 单独拎出来是为了能测 —— `query()` 是直接 import 的,那个循环没法在单测里驱动。
 */
export class ProgressFan {
  private pending: AgentProgressEvent | undefined;

  /** 交一条 assistant 消息的内容块进来,拿回**此刻**该推出去的事件(按序)。 */
  take(blocks: readonly ContentBlockLike[]): AgentProgressEvent[] {
    const out: AgentProgressEvent[] = [];
    for (const block of blocks) {
      // display 未生效或被覆盖时 thinking 可能为空串,跳过以免发出空的 💭 消息。
      const ev: AgentProgressEvent | undefined =
        block.type === "thinking" && block.thinking?.trim()
          ? { kind: "thinking", text: block.thinking }
          : block.type === "tool_use" && block.name
            ? { kind: "tool", name: block.name, input: block.input }
            : block.type === "text" && block.text?.trim()
              ? { kind: "text", text: block.text }
              : undefined;
      if (!ev) continue;
      // 后面来了动静,攒着的那个就确定不是答复了 —— 按原顺序先放它出去。
      if (this.pending) {
        out.push(this.pending);
        this.pending = undefined;
      }
      if (ev.kind === "text") {
        this.pending = ev;
        continue;
      }
      out.push(ev);
    }
    return out;
  }
}

/**
 * 往**正在跑的**回合里追加一批输入。回合已收摊则返回 false。
 *
 * 追加进去的内容会被 SDK 折进当前 turn,模型在下一次请求就能看到 ——
 * 这正是"用户中途补一句话"该有的语义。调用方拿到 false 时应当回落到
 * 起一个新回合,而不是把消息丢掉。
 */
export type AgentFeed = (prompt: string, attachments: readonly Attachment[]) => boolean;

export interface AgentRunOptions {
  onModel?: (id: string) => void;
  strictResume?: boolean;
  context?: ExecutionContext;
  /** 由 cron 执行器生成的单次结果路径，不从任务输入透传任意环境变量。 */
  cronResultFile?: string;
  /** 本回合使用的底层引擎；缺省回落到 config.harness。 */
  harness?: Config["harness"];
  /** 传入则 resume 该会话;不传则开启新会话。 */
  resumeSessionId?: string;
  /**
   * 本次回合的工作目录。多用户下每人一个,不传则回落到全局 workspaceDir。
   * cwd 同时决定 SDK 把会话 JSONL 写到哪个 project 目录,因此它也是会话隔离的载体。
   */
  cwd?: string;
  /**
   * 本回合用的模型。不传则回落到 config.model;两个都空就完全不传给 SDK,
   * 由它自己决定 —— 这是配置兜底链的末端,保证 agent 永远能起来。
   */
  model?: string;
  /**
   * 思考强度(SDK 的 effort)。不传就不给 SDK,由它按模型默认 —— 与 model 同一条
   * 兜底原则:设置项坏了也不能让回合起不来。
   */
  effort?: EffortLevel;
  /** 调用方提供的回合元数据；真实 worker 环境由执行计划统一生成。 */
  env?: Record<string, string | undefined>;
  /** 本回合可见的 skill 名单。注意这是上下文过滤而非沙箱,详见 skills.ts。 */
  skills?: string[];
  /**
   * 本回合最多几轮。不传则不限(日常对话就该不限:回合该跑多久由任务决定)。
   *
   * 存在的理由是自检:smoke 要的是"大脑通不通"这一个事实,一次请求就够了,
   * 而它跑在部署流水线里、没有人盯着 —— 万一模型开始自顾自地干活,烧的是订阅额度
   * 且会把部署门拖到超时。给它一个硬上限,自检就不可能跑飞。
   */
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** An automatic continuation consumes only the events it was dispatched for. */
  backgroundEventIds?: readonly string[];
  /** 供 /取消 中断本回合。abort 后 run() 抛错,由上层的错误分支处理。 */
  abortController?: AbortController;
  /** 中间过程回调(思考/工具调用)。回调应快速返回,耗时操作自行异步化。 */
  onProgress?: (ev: AgentProgressEvent) => void;
  /**
   * 「还在动」。**每条 SDK 消息都调一次**,与 onProgress 透出的那两类无关。
   *
   * 这跟心跳用的是同一个判据(见下面 lastAt 那行):工具结果回填、API 重试
   * 同样是活着的证据,只认 onProgress 会把一个正常推进、但半天没有新工具调用的
   * 回合误判成没动静。调用方要节流自己节流 —— 这里给的是原始事实。
   */
  onAlive?: () => void;
  /**
   * 日志里标识这是谁的回合(网关传 userKey)。多用户并发时,不带这个的话
   * 几个回合的日志会交织成一团分不开。
   */
  logLabel?: string;
  /**
   * 随本回合带上的图片。会作为 image content block **内联**进这一轮的用户消息,
   * 模型第一次推理就能看到 —— 而不是先落盘再让它自己去 Read(那要多一次
   * 工具往返,且模型可能压根不去读)。
   */
  attachments?: readonly Attachment[];
  /**
   * 回合已经可以接收追加输入了,把句柄交给调用方。
   *
   * 在 `query()` 建好之后**同步**调用一次。给出的 `feed` 在本回合收摊后失效
   * (返回 false),调用方不必自己判断时机。
   */
  onFeedReady?: (feed: AgentFeed) => void;
  /**
   * 给**用户**发一条带外通知(目前只有内存看门狗在用)。
   *
   * 与 onProgress 分开:进度是"助手在干什么",这条是"系统对这个回合做了什么"。
   * 混在进度里的话,用户按偏好关掉进度推送就再也看不到看门狗动手了 ——
   * 而那恰恰是最该让他知道的一类消息。
   */
  onNotice?: (text: string) => void;
  /**
   * 一拿到 sessionId 就喊一声(第一条 SDK 消息就带,远早于任何工具调用)。
   *
   * 存在的理由只有一个:**回合抛错时 `run()` 的返回值拿不到了**,而 sessionId
   * 恰好是那时最需要的东西 —— 没有它,被中止的那段对话在盘上完好无损却再也没人
   * 指得到,用户下一句话会开一个全新会话。真机上发生过:内存看门狗中止了某人
   * 会话的**第一个**回合,他说"再试试",大脑答"我没有之前的上下文"。
   */
  onSessionId?: (id: string) => void;
  /**
   * 环境信息,挂在**首条**消息的末尾当独立 block(见 buildUserMessage)。
   *
   * 只给首条 —— 回合中途的追加输入(tryFeed)不重复,那是同一个回合、
   * 同一份上下文,说第二遍只是噪音。
   */
  ambient?: string;
}

/**
 * 把文本与附件拼成一条 SDK 用户消息。
 *
 * 图片放在文字**前面**:提问往往在指代图片("这张图里是什么"),先图后文才让
 * 指代有对象。文本与附件**不能同时为空** —— 空 content 会被模型侧拒收;
 * 调用方(网关的 handle 与 tryFeed)负责挡在前面。
 */
export function buildUserMessage(
  prompt: string,
  attachments: readonly Attachment[],
  ambient?: string,
): SDKUserMessage {
  const content: SDKUserMessage["message"]["content"] = attachments.map((a) => ({
    type: "image" as const,
    source: { type: "base64" as const, media_type: a.mediaType, data: a.data },
  }));
  // 空 text block 会被模型侧拒绝,所以只在真有文字时才加。
  // 中和用户输入中可能夹带的伪造 <system-reminder> 等控制标签,确保该标签只代表控制面可信注入。
  if (prompt.trim()) content.push({ type: "text", text: neutralizeControlTags(prompt) });
  // 环境信息(如版本变了)挂在**最后一个独立 block**,不拼进用户那句话里。
  //
  // 两个理由,都吃过亏才知道:
  // ① 拼进 text 会污染命令解析 —— 用户那句可能是 `/发布 abc1234`。
  // ② 单独发一条消息则会被读成"用户说了句他没说的话"(InputChannel.push 收的是
  //    SDKUserMessage,身份就是用户)。同一条消息里的另一个 block 才是环境信息
  //    该有的形态。
  if (ambient?.trim()) {
    content.push({ type: "text", text: `<system-reminder>\n${ambient.trim()}\n</system-reminder>` });
  }

  return {
    type: "user",
    session_id: "",
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

/**
 * 把一个回合产出的各段正文拼成最终回复。
 *
 * 正常回合只有一段;追加输入落在 turn 边界上时会多出几段(见 run 的收尾注释)。
 *
 * 空正文的兜底话术**必须分失败与成功两种**:SDK 以错误结束时 `errors` 可能是空数组、
 * `result` 可能是空串,此时沿用"助手没有返回内容"会把一次失败伪装成一次无话可说 ——
 * 而这两者用户该做的事恰好相反(去查订阅/配置 vs 换个问法再问一遍)。
 */
export function joinReplyTexts(texts: readonly string[], isError: boolean): string {
  const joined = texts.filter((t) => t.trim()).join("\n\n");
  if (joined) return joined;
  return isError ? "(回合失败,SDK 没有给出错误详情)" : "(助手没有返回内容)";
}

/**
 * 回合的输入通道:一个**常开**的 AsyncIterable,回合跑起来之后仍能往里追加消息。
 *
 * **为什么必须常开**:SDK 只在流式输入下接受回合中途的追加输入。喂进来的消息会被
 * 折进**正在跑的那个 turn**,模型下一次请求就看到 —— 这正是"用户中途补一句话"
 * 该有的语义。传 string(或一个 yield 完就结束的 iterable)等于告诉 SDK
 * "输入到此为止",追加无从谈起。代价是纯文本回合也走流式输入,不再传 string。
 *
 * **关闭语义**:`close()` 只表示"不会再有新输入",**不丢**已经 push 进来的消息 ——
 * 它们照样会被执行,只是可能各自跑成一个 turn。所以回合收尾时无脑 close 是安全的,
 * 不存在"消息挤在 result 与 close 之间被吞掉"的竞态(实测确认,见 run 里的收尾注释)。
 */
export class InputChannel {
  private readonly queue: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(msg: SDKUserMessage): void {
    this.queue.push(msg);
    this.wake?.();
  }

  /** 幂等:回合的正常收尾与 finally 的兜底都会调它。 */
  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      // 先排空再判关闭:close() 之后剩在队列里的消息仍要交出去。
      while (this.queue.length) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/**
 * 已知无害、每回合都会出现的 stderr。
 *
 * stderr 是 SDK 报错的唯一去处,所以 agent.ts 无条件转发它 —— 那条设计依赖
 * "正常回合一个字都不输出"。会话容器化之后 docker 每次都吐一句 swap 告警,
 * 这条性质就没了:一条固定噪音会把真正的错误淹掉(与双 tini 那三行同一个坑)。
 *
 * 只滤**已知的这一条**,其余照旧放行 —— 宁可多看几行,不可把没见过的错误藏起来。
 * (那句告警本身无害:宿主 SwapTotal=0,"只管 RAM"就等于管住一切,
 * 实测内存炸弹照样 2 秒被 OOM 掉。)
 */
function isBenignStderr(line: string): boolean {
  return /kernel does not support swap limit/i.test(line);
}

interface LiveSessionSlot {
  history?:ChatHistory;
  session: HarnessSession;
  options: AgentRunOptions;
  harnessId: Config["harness"];
  model?: string;
  effort?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

/** Multi-harness transport (`claude` SDK / `agy acp` / generic ACP) for owner-scoped execution contexts. */
export class Agent {
  private readonly live = new Map<string, LiveSessionSlot>();
  constructor(private readonly config: Config, private readonly execution?: {
    contexts: ContextStore; runtimes: RuntimeManager; broker: CapabilityBroker; modelCatalog?: ModelCatalog;
  }, private readonly probe = false) {}

  static forProbe(config: Config): Agent { return new Agent(config, undefined, true); }

  async run(prompt: string, opts: AgentRunOptions = {}): Promise<AgentReply> {
    if (this.probe) return this.runProbe(prompt, opts);
    const e = this.execution, context = opts.context;
    if (!e || !context) throw new Error("agent 必须在有归属的执行上下文中运行");
    const effectiveConfig = opts.harness && opts.harness !== this.config.harness
      ? { ...this.config, harness: opts.harness }
      : this.config;
    const harness = resolveHarness(effectiveConfig);
    if (opts.strictResume && context.sdkStarted &&
      (context.sdkSessionId !== opts.resumeSessionId || (context.harness ?? "claude") !== harness.id)) throw Error("CONTEXT_LOST");
    e.runtimes.activity(context.id);
    const runtime = await e.runtimes.ensure(context, harness.id);
    const paths = e.contexts.paths(context);
    let activeContext = e.contexts.get(context.id, context.userKey) ?? context;
    if (opts.strictResume && (activeContext.sdkSessionId !== context.sdkSessionId ||
      activeContext.sdkStarted !== context.sdkStarted)) throw Error("CONTEXT_LOST");
    if (opts.abortController?.signal.aborted) throw Error("已取消");
    let entry = this.live.get(activeContext.id);
    if (entry && !entry.session.alive) { this.live.delete(activeContext.id); entry = undefined; }
    let harnessSwitchNote = "";
    const ordinary=activeContext.kind==="chat" && !delegated(context.userKey) && !opts.strictResume;
    const original=activeContext;
    const changing=original.sdkStarted && (original.harness ?? "claude")!==harness.id;
    if (activeContext.sdkStarted && (activeContext.harness ?? "claude") !== harness.id) {
      const previousHarness = activeContext.harness ?? "claude";
      if (entry) { entry.session.close(); this.live.delete(activeContext.id); entry = undefined; }
      activeContext = ordinary ? e.contexts.target(activeContext,harness.id) :
        e.contexts.rebindHarness(activeContext.id, harness.id);
      if (activeContext.kind === "chat") {
        harnessSwitchNote = `系统执行引擎已由 ${previousHarness} 切换为 ${harness.id}；旧引擎的对话已保留，当前继续沿用同一工作目录（${paths.work}）与个人目录（/user）。`;
      }
    }
    // A different session (fresh cron) cannot attach to the previous CLI.
    if (entry && (opts.resumeSessionId === undefined && activeContext.sdkStarted === false)) {
      entry.session.close(); this.live.delete(activeContext.id); entry = undefined;
    }
    if (
      entry &&
      (entry.harnessId !== harness.id ||
        entry.model !== opts.model ||
        entry.effort !== opts.effort ||
        entry.maxTurns !== opts.maxTurns ||
        // 环境变量只在 CLI 启动时注入。chain 可恢复会话，但不能沿用上一轮的回执路径。
        entry.options.cronResultFile !== opts.cronResultFile ||
        entry.maxBudgetUsd !== opts.maxBudgetUsd)
    ) {
      if (runtime.sdkTasks.length || entry.session.hasBackgroundTasks) throw new Error("此上下文仍有 SDK 后台任务；请先结束任务，再切换模型、思考设置或执行预算");
      entry.session.close(); this.live.delete(activeContext.id); entry = undefined;
    }
    if (!entry) {
      if (ordinary && harness.id==="claude" && activeContext.sdkStarted &&
          !sessionFileExists(paths.sdk,encodeProjectDir(paths.work),activeContext.sdkSessionId)) {
        activeContext={...activeContext,sdkStarted:false,sdkSessionId:randomUUID()};
        opts.onNotice?.("原 Claude 会话记录不可用，将从聊天历史恢复。");
      }
      const agentId = randomUUID();
      const codex = harness.id === "codex" ? this.config : undefined;
      const configuredModel = harness.id === this.config.harness ? this.config.model : undefined;
      const startupModel = opts.model ?? (codex?.model && e.modelCatalog
        ? e.modelCatalog.compatibleModelFor("codex", codex.model)
        : configuredModel);
      const env: Record<string, string | undefined> = {
        ...(delegated(context.userKey) ? {} : networkEnvironment(this.config.apiBase, codex?.codexModelApiBase, codex?.codexAccountApiBase)),
        PATH: "/runtime/bin:/usr/local/bin:/usr/bin:/bin", HOME: paths.sdk, TZ: this.config.tz,
        ...harness.sessionEnv(codex?.codexAccountApiBase ?? this.config.apiBase, runtime.token, paths, startupModel),
        ...(activeContext.kind === "cron" && opts.cronResultFile ? { CATMAN_CRON_RESULT_FILE: opts.cronResultFile } : {}),
        CATMAN_API_BASE: this.config.apiBase,
        CATMAN_SESSION_TOKEN: runtime.token, CATMAN_RUNTIME_TOKEN: runtime.token, CATMAN_AGENT_ID: agentId,
        CATMAN_CONTEXT_ID: activeContext.id, CATMAN_CONTEXT_DIR: paths.work, CATMAN_USER_PRIVATE_DIR: "/user",
        ...(process.env.DOCKER_API_VERSION ? { DOCKER_API_VERSION: process.env.DOCKER_API_VERSION } : {}),
      };
      const personalMcp = delegated(context.userKey) ? undefined : readTenantFile(paths.home, "mcp.json");
      const privateServers: Record<string, McpServerConfig> = personalMcp ? JSON.parse(personalMcp) : {};
      for (const [name, server] of Object.entries(privateServers)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || !server || typeof server !== "object" || server.type === "sdk") throw new Error("个人 MCP 配置无效");
      }
      const mcpServers = {
        ...Object.fromEntries(Object.entries(privateServers).map(([name, config]) => [`user_${name}`, config])),
        ...Object.fromEntries(Object.entries(e.broker.mcpServers(runtime, this.config.apiBase)).map(([name, config]) => [`public_${name}`, config])),
      };
      const allSkills = [...new Set([...(opts.skills ?? []), ...(delegated(context.userKey) ? [] : skillsOnDisk(paths.home).filter(name => !(BUILTIN_SKILLS as readonly string[]).includes(name)))])];
      const history=ordinary ? new ChatHistory(paths,original,harness.id) : undefined;
      if (changing && history && !original.slots?.[original.harness??"claude"])
        e.contexts.synced(original.id,original.harness??"claude",original.sdkSessionId,history.cursor);
      if (changing) history?.add({role:"event",text:"切换引擎 "+(original.harness??"claude")+" → "+harness.id});
      const slot: LiveSessionSlot = {
        history,
        session: undefined!, options: opts, harnessId: harness.id, model: opts.model, effort: opts.effort, maxTurns: opts.maxTurns, maxBudgetUsd: opts.maxBudgetUsd,
      };
      const session = harness.openSession({
        history,
        config: codex ? { ...effectiveConfig, model: startupModel } : effectiveConfig,
        context: activeContext,
        strictResume: opts.strictResume,
        paths,
        wrapperPath: e.runtimes.wrapper(activeContext, runtime),
        env,
        model: opts.model,
        effort: opts.effort,
        maxTurns: opts.maxTurns,
        maxBudgetUsd: opts.maxBudgetUsd,
        skills: allSkills,
        mcpServers,
        isAdmin: runtime.admin,
        onStderr: data => { if (data.trim() && !isBenignStderr(data.trim())) console.warn(`[agent ${activeContext.id}] ${data.slice(0, 2000)}`); },
        stopAgent: () => e.runtimes.rpc(runtime, `/agents/${agentId}`, "DELETE"),
        onClose: () => {
          if (this.live.get(activeContext.id)?.session === slot.session) { this.live.delete(activeContext.id); e.runtimes.sdkTasks(activeContext.id, []); }
        },
        onModelsDiscovered: models => e.modelCatalog?.recordDiscoveredModels(harness.id, models),
        onBackgroundTasksChanged: tasks => e.runtimes.sdkTasks(activeContext.id, tasks),
        onBackgroundNotice: (text, id) => e.runtimes.report(activeContext.id, text, id),
      });
      slot.session = session; entry = slot; this.live.set(activeContext.id, slot);
      e.runtimes.onStop(activeContext.id, () => session.close(new Error("执行环境已回收")));
    }
    entry.options = opts;
    e.runtimes.activity(activeContext.id);
    opts.onFeedReady?.((text, attachments) => {
      if (!entry!.session.feed(text, attachments)) return false;
      e.runtimes.activity(activeContext.id); return true;
    });
    const available = opts.backgroundEventIds ? e.runtimes.selected(activeContext.id, opts.backgroundEventIds) : e.runtimes.pending(activeContext.id);
    const pendingEvents = [];
    let events = "";
    for (const event of available) {
      const text = event.text.slice(0, 12000);
      if (pendingEvents.length && events.length + text.length + 2 > 12000) break;
      pendingEvents.push(event); events += (events ? "\n\n" : "") + text;
    }
    const ambient = [harnessSwitchNote, ordinary ? historyHelp : "", opts.ambient, events ? `后台任务记录：\n${events}` : ""].filter(Boolean).join("\n\n");
    const signal = opts.abortController?.signal ?? new AbortController().signal;
    traceEvent(activeContext.id, traceId(signal), "agent.run", { harness: harness.id });
    const log=entry.history;
    const native=original.slots?.[harness.id];
    const reply = await entry.session.run({
      historyFor: id=>{
        if (!log) return;
        const lost=activeContext.sdkStarted && id!==activeContext.sdkSessionId;
        if (lost) opts.onNotice?.("引擎未能恢复原连接，将从聊天历史恢复。");
        const after=!lost && activeContext.sdkStarted && native?.id===id ? native.cursor : 0;
        if (changing || lost || (original.sdkStarted && !activeContext.sdkStarted) ||
            (native && after<log.cursor)) return log.handoff(after);
      },
      prompt,
      attachments: opts.attachments ?? [],
      ...(ambient ? { ambient } : {}),
      signal,
      onSessionId: id => {
        if (opts.strictResume && activeContext.sdkStarted && id !== activeContext.sdkSessionId) throw Error("CONTEXT_LOST");
        e.contexts.started(activeContext.id, id, harness.id);
        opts.onSessionId?.(id);
      },
      onModel: opts.onModel,
      onAlive: () => opts.onAlive?.(),
      onProgress: ev => {
        e.runtimes.activity(activeContext.id);
        opts.onProgress?.(ev);
      },
      onNotice: text => opts.onNotice?.(text),
    });
    e.runtimes.activity(activeContext.id);
    if (!reply.isError && !opts.abortController?.signal.aborted) {
      if (log && !reply.partial) e.contexts.synced(activeContext.id,harness.id,reply.sessionId,log.cursor);
      e.runtimes.acknowledge(pendingEvents.map(event => event.id), activeContext.id);
    }
    return reply;
  }

  close(): void { for (const { session } of this.live.values()) session.close(); this.live.clear(); }

  private async runProbe(prompt: string, opts: AgentRunOptions): Promise<AgentReply> {
    const effectiveConfig = opts.harness && opts.harness !== this.config.harness
      ? { ...this.config, harness: opts.harness }
      : this.config;
    return resolveHarness(effectiveConfig).runProbe(
      prompt,
      { cwd: opts.cwd, model: opts.model, abortController: opts.abortController },
      effectiveConfig,
    );
  }
}

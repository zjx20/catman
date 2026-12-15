import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readScopedFile } from "../scoped-files.js";
import type { ContextStore } from "../execution/contexts.js";
import type { ModelCatalog } from "../execution/model-catalog.js";
import type { Agent } from "../agent.js";
import type { PrefsStore } from "../prefs.js";
import type { GlobalSettings } from "../settings.js";
import type { UserRegistry } from "../users.js";
import type { TurnTokens } from "../turn-tokens.js";
import { buildTurnEnv } from "../turn-env.js";
import { discoverAvailableSkills, skillsFor, skillsOnDisk } from "../skills.js";
import type { Persona } from "../../config.js";
import type { AgentTask, CronJob } from "./types.js";

/**
 * agent 任务的执行面:到点让大脑去做一件需要判断的事。
 *
 * ## 与用户回合的三处刻意不同
 *
 * 1. **自己的会话。** 绝不 resume 用户正在聊的那一段 —— 共用的话,半夜一次巡检
 *    会把他第二天早上「接着昨天说」的上下文顶掉,而他完全不知道发生了什么。
 *    `chain` 模式续的是**这个任务自己**上一次的会话(id 存在任务表里)。
 *
 * 2. **没有进度推送。** 用户没在等它,中途插播「🔧 Bash: df -h」只会让他莫名其妙,
 *    还要吃掉发送预算。只有结果会推,而且是按 notify 策略推。
 *
 * 3. **有硬上限。** maxTurns + 超时(由调度器 abort)。没有人盯着的回合不能没有
 *    上限 —— 它烧的是订阅额度,而症状要到月底才看得见。
 *
 * 接口做成一个小的 interface,是为了让调度器能用替身测时序而不必真的起大脑。
 */

export interface AgentTaskRequest {
  readonly job: CronJob;
  readonly task: AgentTask;
  /** 由调度器给,超时或删任务时 abort。 */
  readonly abort: AbortController;
}

export interface AgentTaskResult {
  readonly ok: boolean;
  /** 大脑最后说的话。进执行记录,也是通知里的正文。 */
  readonly text: string;
  /** 这一次用的会话 id;chain 模式下次接着它。 */
  readonly sessionId?: string;
}

export interface AgentTaskRunner {
  run(req: AgentTaskRequest): Promise<AgentTaskResult>;
}

export interface RealAgentTaskRunnerOptions {
  contexts?: ContextStore;
  modelCatalog?: ModelCatalog;
  readonly agent: Agent;
  readonly users: UserRegistry;
  readonly prefs: PrefsStore;
  readonly settings: GlobalSettings;
  readonly turns: TurnTokens;
  readonly apiBase: string;
  readonly persona: Persona;
  /** 分层 skill 数据源（控制面数据目录 + 当前 release 目录）。 */
  readonly skillSources?: { dataDir: string; releaseDir?: string };
  readonly skillsDir?: string;
  /** 推送令牌的发放处。定时任务里的助手同样会起长任务,它也需要 `catman-notify`。 */
  readonly notifyTokens?: { for(userKey: string): string };
  /** 挂进 PATH 的目录(`catman-notify` 住在那儿)。 */
  readonly binDir?: string;

}

// 工具子进程失败后模型仍可能正常回复，reply.isError 看不到业务失败。
// 只读本轮脚本写的短回执，不从模型回复猜状态，也不向用户转发任意文件内容。
function resultError(cwd: string, file: string): string | undefined {
  try {
    const result = readScopedFile(cwd, file, 64).trim();
    if (result === "ok") return undefined;
    if (result === "failed") return "交付脚本报告失败。";
    return "本次任务的结果回执格式无效。";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? "未收到本次任务的结果回执，无法确认交付成功。"
      : "无法读取本次任务的结果回执。";
  }
}

export class RealAgentTaskRunner implements AgentTaskRunner {
  constructor(private readonly opts: RealAgentTaskRunnerOptions) {}

  async run(req: AgentTaskRequest): Promise<AgentTaskResult> {
    const { job, task } = req;
    const o = this.opts;
    const cronContext = o.contexts?.cron(job.userKey, job.id);
    const context = cronContext && task.session === "fresh" ? o.contexts!.fresh(cronContext.id) : cronContext;
    const cwd = context ? o.contexts!.paths(context).work : o.users.ensureWorkspace(job.userKey);
    // 同一 cron 复用工作区，旧回执或上次延迟退出的脚本都不能替本轮报成功。
    const cronResultFile = task.requireResult ? join(cwd, `.catman-result-${randomUUID()}`) : undefined;
    const isAdmin = o.settings.isAdmin(job.userKey);
    // 令牌与用户回合是同一套:任务里的助手照样能调 /api/me、/api/me/cron ——
    // 「每周整理一次我的定时任务」这种事因此是做得到的。用完立刻作废。
    const turn = o.turns.mint(job.userKey);
    // ⚠️ **立刻标成 detached,这一行不能省。**
    //
    // mint 会把这一轮登记进该用户的在飞名单,而名单里第一个非 detached 的就是
    // 「前台回合」—— 也就是他正在等的那一个。定时任务显然不是:不标的话,
    // 任务一跑起来,用户发的下一条消息会被判成「前台还在跑」,于是先尝试追加
    // (定时任务没有 feed,失败),再退化成**等这一轮结束**。症状就是
    // 「半夜那个巡检任务在跑,我发消息它十分钟不理我」,而日志里一切正常。
    //
    // detached 在这个代码库里的含义正是「还在跑,但没有人在等它」—— 与被
    // `/新会话` 切走的那些回合是同一种东西,所以复用它而不是新造一个概念。
    turn.ctx.detached = true;
    // 模型与引擎:任务显式指定的优先,否则跟着这个用户当前的偏好走。若任务显式指定的模型
    // 归属另一个已就绪引擎(如 gemini-* 归属 agy),自动路由到对应引擎。
    const userPrefs = o.prefs.effective(job.userKey);
    const model = task.model ?? userPrefs.model;
    const harness =
      task.model && o.modelCatalog
        ? (o.modelCatalog.entries().find((e) => e.available && o.modelCatalog!.ownsModel(e.harness, task.model!))?.harness ?? userPrefs.harness)
        : userPrefs.harness;

    try {
      const reply = await o.agent.run(task.prompt, {
        cwd,
        cronResultFile,
        harness,
        ...(context ? { context } : {}),
        ...(task.session === "chain" && (context?.sdkStarted || job.agentSessionId)
          ? { resumeSessionId: context?.sdkSessionId ?? job.agentSessionId }
          : {}),
        ...(model ? { model } : {}),
        env: buildTurnEnv({
          apiBase: o.apiBase,
          sessionToken: turn.token,
          isAdmin,
          ...(o.notifyTokens ? { notifyToken: o.notifyTokens.for(job.userKey) } : {}),
          ...(o.binDir ? { binDir: o.binDir } : {}),
        }),
        skills: skillsFor(o.persona, isAdmin, {
          ...(o.skillSources
            ? { onDisk: discoverAvailableSkills({ ...o.skillSources, isAdmin }) }
            : o.skillsDir
              ? { onDisk: skillsOnDisk(o.skillsDir) }
              : {}),
          disabled: o.settings.effective().disabledSkills,
        }),
        // 用调度器给的那个:超时与「任务被删了」都从它那边掐。
        abortController: req.abort,
        maxTurns: task.maxTurns,
        logLabel: `cron:${job.id}`,
      });
      const error = cronResultFile && !reply.isError ? resultError(cwd, cronResultFile) : undefined;
      return {
        ok: !reply.isError && !error,
        text: error ? `**${error}**\n\n${reply.text}` : reply.text,
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
      };
    } finally {
      // **一定要作废**:令牌活着的每一秒都是一把能改这个用户配置的钥匙。
      turn.revoke();
      if (cronResultFile) {
        try { rmSync(cronResultFile, { force: true }); }
        catch { console.warn(`[cron] ${job.id} 清理本轮回执失败`); }
      }
    }
  }
}

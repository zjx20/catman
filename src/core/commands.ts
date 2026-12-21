/**
 * 硬指令:不经过 LLM、由后台直接响应的一组命令。
 *
 * ## 两类指令
 *
 * **immediate** 的要绝对即时:`/取消` 这种救命的等不了聚合窗口那 1.5 秒,
 * 也不该排在前一批消息的处理(含发 greeting 那样的网络 IO)后面。所以它们在
 * onMessage 里就地执行,绕过聚合与队列。代价是与分拣节点、与在飞回合都并发,
 * 因此**只允许做幂等的只读/中断操作**。
 *
 * **改会话状态的**(`/新会话` `/继续` `/切换会话`)一律走队列,在分拣节点里
 * 与消息投递保持先后 —— 一批消息按到达顺序线性处理,指令之前的话落在原来那段
 * 会话,之后的话落在切过去那段。就地执行会与投递并发,那句话就落到谁也说不清的
 * 地方。走队列**不再意味着"卡在回合后面"**:分拣节点投递完就返回、不等回合跑完,
 * 所以卡死的 agent 堵不住它。
 *
 * ## 形式:只认斜杠,无例外
 *
 * 规则只有一条 —— 以 `/` 开头且整串精确匹配的才是指令。裸词一律不是,
 * 所以「帮助我写个脚本」「继续帮我改」这类正常说话永远走 LLM,不存在被截胡的疑虑。
 * 代价是发现性全靠 greeting:它必须把这张表写全,那是唯一的入口。
 *
 * 唯一的口子是 takesArg 指令:「/切换会话 abc123」按「首个空白前的 token 精确
 * 匹配指令、其余是参数」解析。口子只对声明了 takesArg 的指令开 ——
 * 「/帮助 一下」依旧不是指令,截胡的疑虑没有回来。
 *
 * COMMAND_TABLE 是单一真相源,帮助文案从它生成。
 */

export type CommandName =
  | "approveCollab"
  | "denyCollab"
  | "collabStatus"
  | "resumeCollab"
  | "endCollab"
  | "delegates"
  | "setupReleaseVault"
  | "openVault"
  | "approveVault"
  | "denyVault"
  | "grantOps"
  | "revokeOps"
  | "opsStatus"
  | "autoRun"
  | "extendRuntime"
  | "reclaimRuntime"
  | "help"
  | "status"
  | "quota"
  | "jobs"
  | "nop"
  | "harness"
  | "model"
  | "effort"
  | "newSession"
  | "cancel"
  | "continue"
  | "switchSession"
  | "publish"
  | "rollback"
  | "upgradeStatus"
  | "rescue"
  | "primaryPersona"
  | "bind";

/**
 * 谁执行这条指令。
 *
 * `courier` 的那几条(路由切换、应急绑定)由**信使**在消息进人格之前就地消化 ——
 * 它们的语义住在信使的路由表与准入里,而不是人格的会话状态里。
 *
 * 仍然登记在这张表里,是因为**帮助文案必须列全**:这张表是指令的单一真相源,
 * 而发现性全靠 greeting 与 `/帮助`。分成两张表的结果一定是"信使加了条指令,
 * 用户永远不知道它存在"。
 *
 * 人格侧收到 `where === "courier"` 的指令一律**当它不是指令**(照常走 LLM)——
 * 正常情况下它压根到不了人格;真到了,说明跑着的信使版本比人格老、还不认识它,
 * 这时候安静地退化成普通消息,比回一句"这条我不管"有用。
 */
export type CommandWhere = "persona" | "courier";

export interface CommandDef {
  readonly name: CommandName;
  /** 规范形式,帮助文案里展示的就是它。 */
  readonly canonical: string;
  readonly aliases: readonly string[];
  readonly desc: string;
  /** true 表示绕过串行队列就地执行(见文件头)。 */
  readonly immediate: boolean;
  /** 可带一个参数(见文件头「唯一的口子」)。 */
  readonly takesArg?: boolean;
  /** 参数在帮助文案里的占位名,如「会话id」。 */
  readonly argHint?: string;
  /**
   * 只有管理员能用,且**只对管理员显示**。
   *
   * 这个字段不是装饰:部署类指令的影响是**全局**的 —— 一次回滚会把所有用户
   * 都换到另一个版本。而 catman 是多用户的(朋友扫码即可接入),没有这道闸的话,
   * 任何人打一句带斜杠的话就能触发,这正是"失误"本身,必须机械拦截而不是靠
   * 文案劝阻。非管理员发这些指令按"未知指令"处理(见 gateway),不透露它们存在。
   */
  readonly adminOnly?: boolean;
  /** 谁执行(见 CommandWhere)。缺省是人格。 */
  readonly where?: CommandWhere;
  /**
   * 不列进帮助文案。
   *
   * 与 `adminOnly` 是两件事:那个是**权限**,这个是**相关性**。目前只有 `/绑定` ——
   * 它只在"还没绑定"时有意义,而能看到 `/帮助` 的人全都已经绑定过了,
   * 对它的全部受众来说那是一行死文案。发现性由安装时给出的那份带外口令承担。
   */
  readonly hidden?: boolean;
}

export const COMMAND_TABLE: readonly CommandDef[] = [
  { name: "approveCollab", canonical: "/批准协作", aliases: [], desc: "批准指定协作申请", immediate: false, takesArg: true, argHint: "组ID" },
  { name: "denyCollab", canonical: "/拒绝协作", aliases: [], desc: "拒绝协作申请", immediate: false, takesArg: true, argHint: "组ID" },
  { name: "collabStatus", canonical: "/协作状态", aliases: [], desc: "查看协作组与待审批请求", immediate: false, takesArg: true, argHint: "组ID" },
  { name: "resumeCollab", canonical: "/继续协作", aliases: [], desc: "恢复指定协作组", immediate: false, takesArg: true, argHint: "组ID" },
  { name: "endCollab", canonical: "/结束协作", aliases: [], desc: "停止协作组及其自动唤醒", immediate: false, takesArg: true, argHint: "组ID" },
  { name: "delegates", canonical: "/委派", aliases: ["/mcp"], desc: "管理 MCP 子用户、权限与任务", immediate: false, takesArg: true, argHint: "帮助" },
  { name: "setupReleaseVault", canonical: "/设置发布密钥", aliases: ["/保险箱发布设置", "/vault-release-setup"], desc: "查看远端代码仓库同步设置，获取发布密钥的录入网址", immediate: false, adminOnly: true },
  { name: "openVault", canonical: "/保险箱录入", aliases: ["/vault-enroll"], desc: "获取录入个人保险箱凭据的短期链接", immediate: false },
  { name: "approveVault", canonical: "/保险箱授权", aliases: ["/vault-approve"], desc: "批准一次凭据使用申请", immediate: false, takesArg: true, argHint: "申请ID" },
  { name: "denyVault", canonical: "/保险箱拒绝", aliases: ["/vault-deny"], desc: "拒绝凭据使用申请", immediate: false, takesArg: true, argHint: "申请ID" },
  { name: "grantOps", canonical: "/授权", aliases: ["/authorize"], desc: "批准指定运维申请，与原会话容器同生共死", immediate: false, adminOnly: true, takesArg: true, argHint: "运维申请ID" },
  { name: "revokeOps", canonical: "/运维回收", aliases: ["/ops-revoke"], desc: "回收指定运维容器并终止其 SSH 连接，保留 workspace", immediate: true, adminOnly: true, takesArg: true, argHint: "运维环境ID" },
  { name: "opsStatus", canonical: "/运维", aliases: ["/ops"], desc: "查看运维申请、授权和挂载清单", immediate: true, adminOnly: true },
  { name: "autoRun", canonical: "/自动运行", aliases: ["/autorun"], desc: "为当前任务指定自动续接时长，到期暂停，发 /取消 可提前停止", immediate: false, adminOnly: true, takesArg: true, argHint: "24小时 [任务说明]" },
  { name: "extendRuntime", canonical: "/延长", aliases: ["/extend"], desc: "延长指定执行环境的闲置期限，最多 240 分钟", immediate: true, takesArg: true, argHint: "环境ID [分钟]" },
  { name: "reclaimRuntime", canonical: "/回收", aliases: ["/reclaim"], desc: "立即停止指定执行环境，保留文件和聊天记录", immediate: true, takesArg: true, argHint: "环境ID" },
  {
    name: "help",
    canonical: "/帮助",
    aliases: ["/help", "/幫助"],
    desc: "看这份使用指引",
    immediate: true,
  },
  {
    name: "status",
    canonical: "/状态",
    aliases: ["/status", "/狀態"],
    desc: "看当前模型、会话空闲时长、各项生效配置(不花额度)",
    immediate: true,
  },
  {
    name: "quota",
    canonical: "/额度",
    aliases: ["/quota", "/額度"],
    desc: "查询当前所选引擎的订阅额度",
    immediate: true,
  },
  {
    name: "jobs",
    canonical: "/任务",
    aliases: ["/jobs", "/定时", "/任務"],
    desc: "列出你的定时任务与下次触发时刻(不花额度)",
    // immediate:只读、幂等,而且**正是助手卡住时最该问得出的东西** ——
    // "那个半夜的备份到底还在不在"不该排在一个卡死的回合后面。
    immediate: true,
  },
  {
    name: "nop",
    canonical: "/nop",
    aliases: ["/noop"],
    desc: "什么也不做、也不回话 —— 但这条消息本身会把微信那边的发送额度续上,进度停住时发它(不花额度)",
    // 续额靠的不是这条指令做了什么,而是**这条消息存在**:iLink 的每条来信都带来
    // 新的 context_token,信使那边的计数随之归零(见 courier/reply-store.ts)。
    // 所以它的实现只剩一件事:重置进度节流器。幂等,符合 immediate 的约束 ——
    // 而 immediate 正是它需要的:额度耗尽最常发生在长回合跑到一半,
    // 那时队列里的消息还轮不到。
    //
    // 它**不回话**,一个字都不回:确认话术要从它刚续回来的额度里花掉一条,
    // 挤掉的正是用户发它想看的那条进度。理由详见 gateway.ts 的 `case "nop"`。
    //
    // 刻意**不是 adminOnly**:任何用户都可能撞上额度耗尽,而进度的最后一条会把
    // 这个口令直接告诉他。
    immediate: true,
  },
  {
    name: "harness",
    canonical: "/引擎",
    aliases: ["/harness", "/大脑"],
    desc: "看或切底层引擎(claude / agy / codex / acp):不带参数查看各引擎就绪状态与模型目录,带上引擎名就切换(下一轮生效),「默认」清掉你的设置",
    immediate: true,
    takesArg: true,
    argHint: "引擎名",
  },
  {
    name: "model",
    canonical: "/模型",
    aliases: ["/model"],
    desc: "看或切模型:不带参数按引擎列出可用模型,带上模型名自动切换(支持 引擎:模型、「刷新」与「默认」,下一轮生效)",
    // immediate:只改自己的偏好、幂等,而且**正是"当前这个模型不行了"的时候最该使得上
    // 的东西** —— 走队列就会被卡死的回合堵住,那这条指令的意义就没了。它不碰会话状态、
    // 不与消息投递抢先后,所以不违背 immediate 的约束(见文件头)。
    immediate: true,
    takesArg: true,
    argHint: "模型名",
  },
  {
    name: "effort",
    canonical: "/思考",
    aliases: ["/effort", "/思考强度"],
    desc: "看或切思考强度(low / medium / high / xhigh / max,也可写 低 / 中 / 高 / 极高 / 最大),下一轮生效",
    // 与 /模型 同一个理由。
    immediate: true,
    takesArg: true,
    argHint: "档位",
  },
  {
    name: "newSession",
    canonical: "/新会话",
    aliases: ["/new", "/clear", "/新會話"],
    desc: "丢掉当前上下文重新开始。上下文太长把我卡住时用这个",
    // 与 /继续 /切换会话 同属"改会话状态"的一类,一律走队列在分拣节点里
    // 线性执行。走队列不再意味着"卡在回合后面"—— 分拣节点投递完就返回,
    // 不等回合跑完,所以卡死的 agent 堵不住它,救命能力没有损失。
    // 反过来,就地执行会与分拣节点并发:它正把话投递给当前会话,
    // 这边把会话换掉了,那句话就落到了谁也说不清的地方。
    immediate: false,
  },
  {
    name: "cancel",
    canonical: "/取消",
    aliases: ["/cancel", "/stop"],
    desc: "中断正在进行的这一轮",
    immediate: true,
  },
  {
    name: "continue",
    canonical: "/继续",
    aliases: ["/continue", "/繼續"],
    desc: "续上当前会话，重置自动续接额度，有待处理结果时会恢复推理",
    // 非 immediate,但同样不进 LLM(由网关在分拣节点里直接消化)。
    // 走队列的理由:它改会话时钟,与投递必须保持先后 —— 分拣节点按到达顺序
    // 线性处理一批,「/继续 + 问题」里的问题因此必定落在被它续上的那段会话里。
    immediate: false,
  },
  {
    name: "switchSession",
    canonical: "/切换会话",
    aliases: ["/switch", "/切換會話"],
    desc: "切回指定的旧对话,会话 id 给开头几位即可;只发指令本身则列出最近的对话(不花额度)",
    // 与 /继续 同理走队列:分拣节点按到达顺序线性处理,所以「/切换会话 xxx + 问题」
    // 里的问题必定落在切过去的那段会话里,而指令之前的话仍落在原来那段。
    immediate: false,
    takesArg: true,
    argHint: "会话id",
  },
  {
    name: "upgradeStatus",
    canonical: "/升级状态",
    aliases: ["/version", "/升級狀態"],
    desc: "看当前版本、上次升级的结果、可回退的版本(不花额度)",
    // 纯读磁盘上的报告与版本戳,幂等 —— 符合 immediate 的约束。
    // 而它恰恰是升级出问题时最该立刻答得出的那条:回合可能正卡着。
    immediate: true,
    adminOnly: true,
  },
  {
    name: "publish",
    canonical: "/发布",
    aliases: ["/publish", "/發布"],
    desc:
      "把制备好的版本部署上线,参数是版本号前 6 位(制备完我会报给你);" +
      "后面可以再跟一个秒数缩短观察期,如 `/发布 abc1234 60`",
    // **确认口令必须是硬指令,不能交给 LLM 转述。**
    // 它是自进化流水线里那把"人批准了什么 = 机器部署了什么"的机械锁:sha 由人亲手打进来、
    // 由网关按字面解析。让 agent 代为识别「发布 abc123」再去起 deployer 的话,这把锁就
    // 挂在一个会看错字、会自作主张、而且**正是被部署的那一方**的环节上 —— 那等于没有锁。
    //
    // 走队列而不是 immediate:它会重启进程,与 immediate 的「只做幂等只读/中断」正相反。
    immediate: false,
    takesArg: true,
    argHint: "版本号前6位",
    adminOnly: true,
  },
  {
    name: "rollback",
    canonical: "/回滚",
    aliases: ["/rollback", "/回退"],
    desc: "把版本退回上一个已验证的 release(升级后发现不对劲时用)",
    // 走队列而不是 immediate:它会重启进程,与"只做幂等只读/中断操作"的
    // immediate 约束正相反。走队列也不意味着排在回合后面 —— 分拣节点不等回合。
    immediate: false,
    adminOnly: true,
  },

  // ── 下面三条由**信使**执行(见 CommandWhere) ──────────────────────
  {
    name: "rescue",
    canonical: "/救援",
    aliases: ["/rescue"],
    desc: "把自己切到守护人格 —— 主人格卡死或答非所问时用它",
    // 信使就地消化,不进任何人格的队列:主人格卡死时它照样管用,那正是它存在的理由。
    immediate: true,
    adminOnly: true,
    where: "courier",
  },
  {
    name: "primaryPersona",
    canonical: "/主人格",
    aliases: ["/primary"],
    desc: "从守护人格切回主人格",
    immediate: true,
    adminOnly: true,
    where: "courier",
  },
  {
    name: "bind",
    canonical: "/绑定",
    aliases: ["/bind"],
    desc: "用安装时给的应急口令强制完成账号绑定(准入出问题时的逃生阀)",
    // **刻意不是 adminOnly**:它要救的恰恰是"主人被准入挡在门外、因而不可能被认作
    // 管理员"这种处境。安全前提是口令本身(带外给出、0600 落盘)。
    immediate: true,
    takesArg: true,
    argHint: "口令",
    where: "courier",
    hidden: true,
  },
];

const BY_TOKEN = new Map<string, CommandDef>();
for (const cmd of COMMAND_TABLE) {
  for (const token of [cmd.canonical, ...cmd.aliases]) {
    BY_TOKEN.set(token.toLowerCase(), cmd);
  }
}

/** parseCommand 的结果:指令 + 参数(无参指令与不带参数时为空串)。 */
export interface ParsedCommand {
  readonly cmd: CommandDef;
  readonly arg: string;
}

/**
 * 识别硬指令。必须以 `/` 开头且整串精确匹配 —— 「/帮助 一下」不算,
 * 「帮助」也不算。takesArg 指令另有带参形式:首个空白前的 token 精确匹配,
 * 其余是参数(见文件头「唯一的口子」)。
 */
export function parseCommand(text: string): ParsedCommand | undefined {
  const t = text.trim();
  if (!t.startsWith("/")) return undefined;
  const exact = BY_TOKEN.get(t.toLowerCase());
  if (exact) return { cmd: exact, arg: "" };

  const sp = t.search(/\s/);
  if (sp < 0) return undefined;
  const cmd = BY_TOKEN.get(t.slice(0, sp).toLowerCase());
  if (!cmd?.takesArg) return undefined;
  return { cmd, arg: t.slice(sp + 1).trim() };
}

/**
 * 帮助文案里的指令清单,每行形如 `` `/帮助`(`/help`)— 看这份使用指引 ``。
 *
 * **指令一律包在反引号里**,理由不止是好看:带参那条的占位名是 `<会话id>`,
 * 裸着出现在 markdown 里会被当成 HTML 标签整个吃掉 —— 用户看到的是一条
 * 没有参数的 `/切换会话`,而这恰恰是最需要说清参数的那条。
 *
 * `isAdmin` 决定要不要列出 adminOnly 的那几条。默认不列 —— 漏传的后果应当是
 * "少显示几条"而不是"把管理员指令告诉所有人"。
 */
export function commandHelpLines(isAdmin = false): string[] {
  return COMMAND_TABLE.filter((c) => !c.hidden && (isAdmin || !c.adminOnly)).map((c) => {
    const arg = c.takesArg && c.argHint ? ` <${c.argHint}>` : "";
    const alt = c.aliases.length ? `(${c.aliases.map((a) => `\`${a}\``).join(" ")})` : "";
    return `\`${c.canonical}${arg}\`${alt} — ${c.desc}`;
  });
}

/** 供 reminderText 等文案引用规范形式,避免手写字符串跟表脱节。 */
export function canonicalOf(name: CommandName): string {
  const cmd = COMMAND_TABLE.find((c) => c.name === name);
  if (!cmd) throw new Error(`未知指令 ${name}`);
  return cmd.canonical;
}

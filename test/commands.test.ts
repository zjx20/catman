import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_TABLE,
  canonicalOf,
  commandHelpLines,
  parseCommand,
} from "../src/core/commands.js";

test("规范形式与别名都能识别", () => {
  assert.equal(parseCommand("/委派 创建 Agent")?.cmd.name, "delegates");
  assert.equal(parseCommand("/帮助")?.cmd.name, "help");
  assert.equal(parseCommand("/help")?.cmd.name, "help");
  assert.equal(parseCommand("/HELP")?.cmd.name, "help", "大小写不敏感");
  assert.equal(parseCommand("  /状态  ")?.cmd.name, "status", "前后空白无所谓");
  for (const command of ["/额度", "/quota", "/額度"]) {
    assert.equal(parseCommand(command)?.cmd.name, "quota");
  }
  assert.equal(parseCommand("/noop")?.cmd.name, "nop");
  assert.equal(parseCommand("/new")?.cmd.name, "newSession");
  assert.equal(parseCommand("/cancel")?.cmd.name, "cancel");
  assert.equal(parseCommand("/继续")?.cmd.name, "continue");
  assert.equal(canonicalOf("setupReleaseVault"), "/设置发布密钥");
  assert.equal(parseCommand("/保险箱发布设置")?.cmd.name, "setupReleaseVault");
});

test("带参指令允许省略参数、保留大小写；绑定口令和发布版本原样交付", () => {
  for (const [text, name, arg] of [
    ["/切换会话", "switchSession", ""],
    ["/切换会话 abcd1234", "switchSession", "abcd1234"],
    ["  /SWITCH   AbCd  ", "switchSession", "AbCd"],
    ["/绑定 abc123", "bind", "abc123"],
    ["/发布", "publish", ""],
    ["/发布 a1b2c3d", "publish", "a1b2c3d"],
  ] as const) {
    const parsed = parseCommand(text);
    assert.equal(parsed?.cmd.name, name, text);
    assert.equal(parsed?.cmd.takesArg, true, text);
    assert.equal(parsed?.arg, arg, text);
  }
});

test("裸词、非整串匹配和给无参命令追加文字均不拦截", () => {
  for (const text of [
    "帮助", "help", "幫助", "继续", "繼續", "新会话", "取消", "状态", "clear",
    "/帮助 一下", "/继续 聊", "/cancel now", "/新会话 开一个",
    "帮助我写个脚本", "继续帮我改", "先/取消再说", "//help",
  ]) assert.equal(parseCommand(text), undefined, text);
});

test("改状态的指令一律走队列,只读/中断的才 immediate", () => {
  // 分界线是"会不会改状态"。改状态的必须在分拣节点里与消息投递保持先后 ——
  // 就地执行会与投递并发,那句话就落到谁也说不清的会话里。走队列不再意味着
  // "卡在回合后面":分拣节点投递完就返回,不等回合(gateway.test 守着这半句)。
  // /回滚 同属这一类:它会重启进程,与 immediate 的"幂等只读"约束正相反。
  // /模型 /思考 改的是**自己的偏好**而不是会话状态:幂等、不与消息投递抢先后,
  // 而且正是助手卡住时最该使得上的 —— 所以它们是 immediate,不在这份名单里。
  const queued: string[] = ["autoRun", "approveCollab","denyCollab","resumeCollab","endCollab","collabStatus","delegates", "continue", "switchSession", "newSession", "rollback", "publish", "grantOps", "openVault", "approveVault", "denyVault", "setupReleaseVault"];
  for (const cmd of COMMAND_TABLE) {
    assert.equal(cmd.immediate, !queued.includes(cmd.name), `${cmd.canonical} 的 immediate 不对`);
  }
});

test("管理权限、信使路由与隐藏命令各自只允许指定集合", () => {
  const names = (check: (cmd: typeof COMMAND_TABLE[number]) => boolean) =>
    COMMAND_TABLE.filter(check).map(cmd => cmd.name).sort();
  assert.deepEqual(names(cmd => !!cmd.adminOnly), [
    "autoRun", "grantOps", "revokeOps", "opsStatus", "setupReleaseVault", "upgradeStatus",
    "publish", "rollback", "rescue", "primaryPersona",
  ].sort());
  assert.deepEqual(names(cmd => cmd.where === "courier"), ["bind", "primaryPersona", "rescue"]);
  // 需要绑定的用户还没有准入，口令应当可解析，但不出现在已绑定用户的帮助里。
  assert.deepEqual(names(cmd => !!cmd.hidden), ["bind"]);
});

test("/模型 与 /思考:带参与不带参都认,immediate,人人可用", () => {
  // 换模型最需要的时刻是"当前这个不行了"——那时要排队的回合根本轮不上,
  // 所以必须 immediate;而且不能只给管理员,每个人的模型是每个人自己的事。
  for (const [text, name, arg] of [
    ["/模型", "model", ""],
    ["/模型 opus", "model", "opus"],
    ["/model sonnet", "model", "sonnet"],
    ["/思考", "effort", ""],
    ["/思考 高", "effort", "高"],
    ["/effort max", "effort", "max"],
    ["/思考强度 low", "effort", "low"],
  ] as const) {
    const p = parseCommand(text);
    assert.equal(p?.cmd.name, name, text);
    assert.equal(p?.arg, arg, text);
    assert.equal(p?.cmd.immediate, true, text);
    assert.equal(p?.cmd.adminOnly, undefined, text);
  }
});

test("每个指令的规范形式与别名都以 / 开头且互不冲突", () => {
  const seen = new Set<string>();
  for (const cmd of COMMAND_TABLE) {
    for (const token of [cmd.canonical, ...cmd.aliases]) {
      assert.ok(token.startsWith("/"), `${token} 必须以 / 开头`);
      assert.equal(parseCommand(token)?.cmd.name, cmd.name, token);
      const lower = token.toLowerCase();
      assert.equal(seen.has(lower), false, `${token} 与别的指令冲突`);
      seen.add(lower);
    }
  }
});

test("帮助展示所有可用指令，默认隐藏管理员入口，任何身份均不列绑定口令", () => {
  for (const admin of [false, true]) {
    const lines = admin ? commandHelpLines(true) : commandHelpLines();
    for (const cmd of COMMAND_TABLE) {
      const line = lines.find(l => l.split(/[` ]/)[1] === cmd.canonical);
      const visible = !cmd.hidden && (admin || !cmd.adminOnly);
      assert.equal(!!line, visible, cmd.canonical);
      if (line) assert.ok(line.includes(cmd.desc), cmd.canonical);
    }
  }
});

test("canonicalOf 让文案引用规范形式,不必手写字符串", () => {
  assert.equal(canonicalOf("continue"), "/继续");
  assert.equal(canonicalOf("newSession"), "/新会话");
  assert.throws(() => canonicalOf("nope" as never), /未知指令/);
});

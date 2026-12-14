import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PERSONA,
  RoutingTable,
  routeExpiredText,
  switchedToPrimaryText,
  switchedToRescueText,
} from "../src/courier/routing.js";
import { fallbackText } from "../src/courier/fallback.js";
import { canonicalOf } from "../src/core/commands.js";

const U = "wechat:acc1:u1";

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "catman-routing-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 路由表 ────────────────────────────────────────────────────────

test("路由:默认归主人格,切过去再切回来", () => {
  withDir((dir) => {
    const t = new RoutingTable({ path: join(dir, "routes.json") });
    assert.equal(t.personaFor(U), DEFAULT_PERSONA);

    const to = t.switchTo(U, "rescue");
    assert.deepEqual(to, { changed: true, previous: "primary" });
    assert.equal(t.personaFor(U), "rescue");

    const back = t.switchTo(U, "primary");
    assert.deepEqual(back, { changed: true, previous: "rescue" });
    assert.equal(t.personaFor(U), "primary");
  });
});

test("路由:切到已经在的那个不算变更,但仍刷新时钟", () => {
  let now = 1000;
  withDir((dir) => {
    const t = new RoutingTable({ path: join(dir, "routes.json"), ttlMs: 500, now: () => now });
    t.switchTo(U, "rescue");
    now = 1400;
    const again = t.switchTo(U, "rescue");
    assert.equal(again.changed, false);
    now = 1800; // 距首次切换 800 > ttl,但距刚才那次刷新只有 400
    assert.deepEqual(t.sweepExpired(), [], "用户刚刚明确表达过「我还要待在这儿」");
  });
});

test("路由:非默认路由闲置到点自动回落,并报出是从哪儿回来的", () => {
  // 「忘了切回」是最现实的失败模式:人切过去排查完就去忙别的,而主人格从此再也
  // 收不到他的消息 —— 在他那边表现为"catman 变傻了",他根本想不到是路由的问题。
  let now = 1000;
  withDir((dir) => {
    const t = new RoutingTable({ path: join(dir, "routes.json"), ttlMs: 500, now: () => now });
    t.switchTo(U, "rescue");
    now = 1400;
    assert.deepEqual(t.sweepExpired(), [], "还没到点");
    now = 1600;
    assert.deepEqual(t.sweepExpired(), [{ userKey: U, from: "rescue" }]);
    assert.equal(t.personaFor(U), "primary");
    assert.deepEqual(t.sweepExpired(), [], "回落只报一次");
  });
});

test("路由:回到默认之后不再有超时 —— 那是常态,不该被反复扫", () => {
  let now = 1000;
  withDir((dir) => {
    const t = new RoutingTable({ path: join(dir, "routes.json"), ttlMs: 500, now: () => now });
    t.switchTo(U, "rescue");
    t.switchTo(U, "primary");
    now = 10_000_000;
    assert.deepEqual(t.sweepExpired(), []);
  });
});

test("路由:跨重启存活 —— 丢了就是「切到救援之后重启又回到那个卡死的主人格」", () => {
  // 而那恰好发生在最需要救援的时候。
  withDir((dir) => {
    const path = join(dir, "routes.json");
    new RoutingTable({ path }).switchTo(U, "rescue");
    assert.equal(new RoutingTable({ path }).personaFor(U), "rescue");
  });
});

test("路由:盘上读不懂的条目丢掉 = 回到默认,那是安全的一侧", () => {
  withDir((dir) => {
    const path = join(dir, "routes.json");
    writeFileSync(path, JSON.stringify({ [U]: { persona: "未来人格" }, x: "不是对象" }));
    const t = new RoutingTable({ path });
    assert.equal(t.personaFor(U), "primary");
    assert.deepEqual(t.snapshot(), []);
  });
});

test("路由:touch 刷新 TTL,对默认路由是空操作", () => {
  let now = 1000;
  withDir((dir) => {
    const t = new RoutingTable({ path: join(dir, "routes.json"), ttlMs: 500, now: () => now });
    t.switchTo(U, "rescue");
    now = 1400;
    t.touch(U);
    now = 1800;
    assert.deepEqual(t.sweepExpired(), [], "有活动就不该被扫掉");
    t.touch("从来没切过的人"); // 不该抛
  });
});

// ── 文案 ──────────────────────────────────────────────────────────

test("文案:切换与回落都从 COMMAND_TABLE 取指令写法,不手写字面量", () => {
  // 指令改名时文案要自动跟上 —— 手写的话改名之后会教出一条不存在的指令。
  assert.ok(switchedToRescueText().includes(canonicalOf("primaryPersona")));
  const expired = routeExpiredText("rescue");
  assert.ok(expired.includes(canonicalOf("rescue")));
  assert.ok(switchedToPrimaryText().length > 0);
  assert.match(expired, /主人格/);
});

// ── 兜底文案(路由感知) ──────────────────────────────────────────

test("兜底:路由在主人格时,告诉管理员可以召唤守护人格", () => {
  const t = fallbackText({ persona: "primary", isAdmin: true });
  assert.match(t, /没有响应/);
  assert.ok(t.includes(canonicalOf("rescue")));
});

test("兜底:普通用户不该看到一条他用不了的建议", () => {
  // /救援 是 adminOnly,对普通用户提它等于给一个按了没用的按钮。
  const t = fallbackText({ persona: "primary", isAdmin: false });
  assert.equal(t.includes(canonicalOf("rescue")), false);
  assert.match(t, /收着了/, "但要让他知道消息没丢");
});

test("兜底:已经在守护人格了,就绝不再劝他切到守护人格", () => {
  // 评审专门点过这一条:他照做,什么也没发生,而他会认为是自己操作错了。
  const t = fallbackText({ persona: "rescue", isAdmin: true });
  assert.equal(t.includes(canonicalOf("rescue")), false);
  assert.match(t, /两边都没起来|也没有响应/);
});

test("兜底:知道状态页地址就给出来 —— 那时它才是真出口", () => {
  const t = fallbackText({ persona: "rescue", isAdmin: true, rescueStatusUrl: "http://x:8788" });
  assert.match(t, /http:\/\/x:8788/);
});

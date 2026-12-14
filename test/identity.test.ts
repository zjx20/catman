import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantId } from "../src/core/execution/contexts.js";
import {
  makeUserKey,
  parseUserKey,
  newAccountId,
} from "../src/core/identity.js";

test("userKey 只用前两个冒号分隔，保留 userId 原文", () => {
  for (const userId of ["o9cq80yCc7@im.wechat", "weird:id:with:colons", "张三", "a b\tc", "-_.~!*'()"]) {
    const key = makeUserKey("wechat", "a1b2c3d4", userId);
    assert.equal(key, "wechat:a1b2c3d4:" + userId);
    assert.deepEqual(parseUserKey(key), { channel: "wechat", accountId: "a1b2c3d4", userId });
  }
});

test("拒绝空段和导致 userKey 歧义的冒号", () => {
  assert.throws(() => makeUserKey("we:chat", "acct", "u"));
  assert.throws(() => makeUserKey("wechat", "ac:ct", "u"));
  assert.throws(() => makeUserKey("", "acct", "u"));
  assert.throws(() => makeUserKey("wechat", "", "u"));
  assert.throws(() => makeUserKey("wechat", "acct", ""));
});

test("非法 userKey 解析返回 null(旧格式裸 userId 等)", () => {
  for (const bad of ["", "local", "a:b", "a:b:", ":b:c", "a::c"]) {
    assert.equal(parseUserKey(bad), null, `应判为非法: ${JSON.stringify(bad)}`);
  }
});

test("租户目录映射稳定，不受路径字符、长度或显示名归一化影响", () => {
  // 保留已落盘的目录映射，防止升级后为同一用户创建空白 home。
  assert.equal(tenantId("wechat:acct:x/y"), "cf69ba322d44473b8099496cb9de8c3e");
  const keys = ["x/y", "x-y", "../../etc/passwd", "用".repeat(500)];
  const ids = keys.map(id => tenantId("wechat:acct:" + id));
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(new Set(ids).size, keys.length);
});

test("newAccountId 是 8 位十六进制且不含冒号", () => {
  const id = newAccountId();
  assert.match(id, /^[0-9a-f]{8}$/);
});

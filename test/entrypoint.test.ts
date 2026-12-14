import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ENTRY = fileURLToPath(new URL("../docker/entrypoint.sh", import.meta.url));

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "catman-entry-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "current");
  const release = join(dir, "release");
  const src = join(release, "dist", "src");
  mkdirSync(join(src, "courier"), { recursive: true });
  writeFileSync(join(src, "index.js"), 'console.log("APP", process.cwd());');
  writeFileSync(join(src, "courier", "main.js"), 'console.log("COURIER", process.cwd());');

  function run(args: string[] = [], role = "", expectedStatus = 0): string {
    const result = spawnSync("sh", [ENTRY, ...args], {
      encoding: "utf8", timeout: 5_000,
      env: {
        PATH: dir + ":" + process.env.PATH, CATMAN_ROLE: role, CATMAN_RELEASE_LINK: link,
        CATMAN_BOOTSTRAP_RETRY_SECONDS: "17", TEST_RELEASE: release,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expectedStatus, result.stderr);
    return result.stdout + result.stderr;
  }
  return { dir, link, release, run };
}

test("显式命令绕过引导和应用启动，无论是否已有 release", t => {
  const { run, link, release } = fixture(t);
  const args = ["echo", "COMMAND-RAN"];
  assert.equal(run(args), "COMMAND-RAN\n");
  symlinkSync(release, link);
  assert.equal(run(args), "COMMAND-RAN\n");
});

test("缺失或悬空的链接先进入引导，等待后重新解析并启动新到位的 release", t => {
  const { dir, link, release, run } = fixture(t);
  // 替身只在第一次 sleep 时补上链接。错误的等待时长或多次重试都会失败。
  writeFileSync(join(dir, "sleep"), [
    "#!/bin/sh", "set -eu",
    '[ "$1" = 17 ] && [ ! -e "$CATMAN_RELEASE_LINK" ] || exit 2',
    'ln -sfn "$TEST_RELEASE" "$CATMAN_RELEASE_LINK"',
  ].join("\n"), { mode: 0o755 });
  for (const missing of [true, false]) {
    if (!missing) {
      rmSync(link);
      symlinkSync(join(dir, "deleted"), link);
    }
    const out = run();
    assert.match(out, /还没有可运行的 release.*init\.sh.*APP /s);
    assert.ok(out.endsWith("APP " + release + "\n"));
  }
});

test("默认与守护人格从真实 release 目录启动，共用入口，信使使用独立入口", t => {
  const { run, release, link } = fixture(t);
  symlinkSync(release, link);
  for (const role of ["", "primary", "rescue", "courier"]) {
    const start = role === "courier" ? "COURIER" : "APP";
    const out = run([], role);
    assert.ok(out.includes("[entrypoint] release=" + release), role);
    assert.ok(out.endsWith(start + " " + release + "\n"), role);
  }
});

test("角色拼错必须退出，避免同时启动两个主人格", t => {
  const { run, release, link } = fixture(t);
  symlinkSync(release, link);
  assert.match(run([], "recue", 1), /primary \/ courier \/ rescue/);
});

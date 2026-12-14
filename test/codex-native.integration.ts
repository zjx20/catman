import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { codexInstalled, withLocalCodex } from "../src/core/execution/codex.js";
import { AcpSession } from "../src/core/execution/acp-session.js";
import { CODEX_PROBE_MODEL, CODEX_PROBE_PAT, startCodexProbeUpstream } from "../src/core/execution/codex-probe.js";
import { checkCodexInstructions } from "../src/core/execution/instruction-check.js";
import { close, listen } from "./helpers/http.js";

const path = process.env.CATMAN_CODEX_TEST_INSTALL;
assert.ok(path, "请将 CATMAN_CODEX_TEST_INSTALL 指向安装了 codex 和 codex-acp 的目录");
const testInstall = resolve(path);
assert.ok(codexInstalled(testInstall), "缺少可执行的 codex 或 codex-acp，请检查 CATMAN_CODEX_TEST_INSTALL");

test("native Codex PAT proxy delivers chat and cron instruction layers", { timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "catman-codex-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const persona of ["primary", "rescue"] as const) {
    await checkCodexInstructions(join(root, persona), persona, 40_000, testInstall);
  }
});

test("native Codex resumes the same session with its selected model and a new broker capability", { timeout: 45_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "catman-codex-resume-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const requests: string[] = [];
  const selected = "gpt-6.2-astra";
  const upstream = startCodexProbeUpstream(request => requests.push(JSON.stringify(request)), [CODEX_PROBE_MODEL, selected]);
  try {
    const base = await listen(upstream);
    let sessionId: string | undefined;
    for (const marker of ["codex first turn marker", "codex resumed turn marker"]) {
      await withLocalCodex(testInstall, join(root, "sdk", ".codex"), {
        model: selected, pat: () => CODEX_PROBE_PAT, upstream: { auth: base + "/auth", account: base + "/account", model: base + "/model" },
      }, async spawn => {
        const session = new AcpSession(() => spawn(cwd), {
          cwd, resumeSessionId: sessionId, model: selected,
          onClose: () => {}, stopAgent: async () => {},
        });
        try {
          const notices: string[] = [];
          const reply = await session.run({
            prompt: marker, attachments: [], signal: AbortSignal.timeout(20_000),
            onNotice: notice => notices.push(notice),
          });
          assert.equal(JSON.parse(requests.at(-1)!).model, selected);
          assert.doesNotMatch(notices.join("\n"), /recorded with model.*resuming with/i);
          assert.equal(reply.text, "ok");
          if (sessionId) assert.equal(reply.sessionId, sessionId);
          sessionId = reply.sessionId;
        } finally { session.close(); }
      });
    }
    assert.ok(sessionId);
    assert.ok(requests.some(request => request.includes("codex first turn marker") && request.includes("codex resumed turn marker")));
  } finally {
    await close(upstream);
    rmSync(root, { recursive: true, force: true });
  }
});

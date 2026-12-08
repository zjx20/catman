import { createServer } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { CODEX_WHOAMI } from "./codex-broker.js";

export const CODEX_PROBE_PAT = "at-catman-instruction-probe-only";
export const CODEX_PROBE_MODEL = "catman-instruction-probe";
const accountId = "catman-instruction-workspace";

const model = {
  slug: CODEX_PROBE_MODEL,
  display_name: "Catman instruction probe",
  visibility: "list",
  supported_in_api: true,
  supported_reasoning_levels: [{ effort: "medium", description: "Medium" }],
  default_reasoning_level: "medium",
  priority: 1,
  shell_type: "unified_exec",
  support_verbosity: false,
  truncation_policy: { mode: "tokens", limit: 8_000 },
  experimental_supported_tools: [],
  context_window: 30_000,
};

export function startCodexProbeUpstream(onPrompt: (request: unknown) => void, modelIds = [CODEX_PROBE_MODEL]) {
  const models = modelIds.map((slug, index) => ({ ...model, slug, priority: index + 1 }));
  return createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${CODEX_PROBE_PAT}`) {
      res.writeHead(401).end();
      return;
    }
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET") {
      if (path === "/auth" + CODEX_WHOAMI) return json({
        email: null, chatgpt_account_id: accountId, chatgpt_user_id: "catman-instruction-user",
        chatgpt_plan_type: "enterprise", chatgpt_account_is_fedramp: false,
      });
      if (path === "/model/models") return json({ models });
      if (path === "/account/wham/accounts/check") return json({
        accounts: [{
          id: accountId, plan_type: "enterprise", workspace_backend_origin: "NO_CONSTRAINT",
          account_routing_override: "NO_CONSTRAINT",
        }],
      });
      if (path === "/account/wham/config/bundle" || path === "/account/wham/settings/user") return json({});
    }
    if (req.method !== "POST" || path !== "/model/responses") {
      res.writeHead(404).end();
      return;
    }
    try {
      if (req.headers["chatgpt-account-id"] !== accountId) {
        res.writeHead(403).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      const body = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw;
      onPrompt(JSON.parse(body.toString("utf8")));
      const item = {
        id: "msg_probe", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      };
      const completed = {
        id: "resp_probe", status: "completed", output: [item],
        usage: { input_tokens: 8, output_tokens: 1, total_tokens: 9 },
      };
      const events = [
        { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: completed },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
}

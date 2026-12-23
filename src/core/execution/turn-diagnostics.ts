import { randomUUID } from "node:crypto";

// The signal is shared by gateway, agent and harness. Never log the turn capability.
const ids = new WeakMap<AbortSignal, string>();
export function traceId(signal?: AbortSignal): string {
  if (!signal) return randomUUID();
  let id = ids.get(signal);
  if (!id) { id = randomUUID(); ids.set(signal, id); }
  return id;
}

export function traceEvent(contextId: string | undefined, turnId: string | undefined, event: string, fields: object = {}): void {
  console.info("[turn] " + JSON.stringify({ at: Date.now(), contextId, turnId, event, ...fields }));
}

interface LiveTurn {
  turnId: string;
  snapshot: () => object;
  waitingForApproval?: () => boolean;
  activity: (kind: string) => void;
  upstream: Map<string, number>;
  retryAfter?: string;
}
export const liveTurns = new Map<string, LiveTurn>();

// Capture at dispatch: delayed callbacks must not update a subsequent turn.
export function modelRequest(contextId: string, provider: string) {
  const turn = liveTurns.get(contextId);
  const requestId = randomUUID(), start = Date.now();
  const emit = (event: string, fields: object = {}) =>
    traceEvent(contextId, turn?.turnId, "model." + event, { provider, requestId, elapsedMs: Date.now() - start, ...fields });
  emit("start", { possibleRetryOf: turn?.retryAfter });
  if (turn) { turn.retryAfter = undefined; turn.upstream.set(requestId, start); }
  let chunks = 0, lastChunkAt: number | undefined, status: number | undefined;
  return {
    headers(code: number) { status = code; emit("headers", { status }); },
    chunk() {
      lastChunkAt = Date.now();
      if (++chunks === 1) emit("first");
      if (status && status >= 200 && status < 300) turn?.activity("model.data");
    },
    end(reason: "complete" | "timeout" | "disconnect" | "stream_error" | "request_error") {
      turn?.upstream.delete(requestId);
      if (turn && (reason !== "complete" || status === 429 || (status && status >= 500))) turn.retryAfter = requestId;
      emit("end", { reason, status, chunks, lastChunkAt });
    },
  };
}

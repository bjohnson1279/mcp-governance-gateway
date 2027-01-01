/**
 * Audit log: one JSON object per line (JSONL), one file per day.
 *
 * Design choices:
 *  - Every tool call is logged, allowed or denied. Denials are often the most
 *    useful signal, for security and for spotting access people actually need.
 *  - Arguments are hashed, never stored. The hash lets you match a log entry to
 *    a known request during an investigation without copying client or
 *    employee data into the log. It is a keyed hash (HMAC-SHA256): a plain
 *    SHA-256 of short inputs like {"sku":"CMP-2002"} could be reversed by
 *    hashing likely values, which the secret key prevents.
 *  - A permitted call is logged twice: "tool_call_start" before it runs, so
 *    nothing runs unrecorded, and "tool_call" with the outcome afterwards.
 *    Both carry the same callId. A start without an outcome means the gateway
 *    stopped, or could not write, while the call was running.
 *  - Writes are synchronous and the gateway refuses to start if it cannot
 *    write here (fail closed): no audit trail, no access.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { join } from "node:path";

export type Outcome = "success" | "tool_error" | "denied" | "rate_limited" | "upstream_error";

export interface AuditEvent {
  ts: string;
  event: "session_start" | "session_end" | "tool_call_start" | "tool_call";
  sessionId: string;
  user: string;
  role: string;
  callId?: string;
  server?: string;
  tool?: string;
  decision?: "allow" | "deny";
  reason?: string;
  argsHash?: string;
  durationMs?: number;
  outcome?: Outcome;
  detail?: string;
}

/** JSON with object keys sorted, so the same arguments always hash the same. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/**
 * HMAC-SHA256 of the arguments when a key is provided (production), plain
 * SHA-256 otherwise. Same arguments + same key = same hash, so repeated
 * requests can still be correlated.
 */
export function hashArgs(args: unknown, key?: string): string {
  const data = stableStringify(args ?? {});
  return key
    ? createHmac("sha256", key).update(data).digest("hex")
    : createHash("sha256").update(data).digest("hex");
}

export class AuditLog {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** Path of today's file (UTC date). */
  currentFile(): string {
    return join(this.dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
  }

  write(event: Omit<AuditEvent, "ts">): void {
    const line: AuditEvent = { ts: new Date().toISOString(), ...event };
    appendFileSync(this.currentFile(), JSON.stringify(line) + "\n", "utf8");
  }
}

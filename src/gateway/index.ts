#!/usr/bin/env node
/**
 * MCP Governance Gateway.
 *
 * To Claude, this is an ordinary MCP server. Behind it, it is an MCP client
 * to every approved upstream server. Every request passes through here, which
 * makes this the one place to enforce identity, policy, rate limits and audit.
 *
 *   Claude ──stdio──▶ GATEWAY ──stdio──▶ inventory server (and any others)
 *                       │
 *                       ├─ who is calling?        (identity)
 *                       ├─ may they use this tool? (policy, deny by default)
 *                       ├─ too many calls?         (rate limit)
 *                       └─ write it down           (audit log)
 *
 * Environment:
 *   GATEWAY_USER     who the caller is (demo only: self-declared)
 *   GATEWAY_ROLE     the caller's role, must exist in policy.json
 *   GATEWAY_CONFIG   path to gateway config   (default: ./gateway.config.json)
 *   GATEWAY_POLICY   path to policy           (default: ./policy.json)
 *   GATEWAY_AUDIT_DIR where audit files go    (default: ./audit)
 *   GATEWAY_AUDIT_KEY secret for hashing arguments (HMAC). Set it outside the
 *                    demo; without it the gateway falls back to plain SHA-256.
 */
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { AuditLog, hashArgs, type Outcome } from "./audit.js";
import { loadConfig, qualify, splitQualified, type UpstreamConfig } from "./config.js";
import { evaluate, findRole, loadPolicy, RateLimiter } from "./policy.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const log = (msg: string) => console.error(`[gateway] ${msg}`); // stdout is reserved for MCP

// ── 1. Identity ─────────────────────────────────────────────────────────────
// Demo shortcut: the caller declares who they are. In production this comes
// from a verified token (for example Entra ID sign-in), never from the caller.
const user = process.env.GATEWAY_USER?.trim() || "anonymous";
const role = process.env.GATEWAY_ROLE?.trim() || "none";
const sessionId = randomUUID();

// ── 2. Policy, config, audit ────────────────────────────────────────────────
const policy = loadPolicy(process.env.GATEWAY_POLICY ?? join(projectRoot, "policy.json"));
const upstreamConfigs = loadConfig(process.env.GATEWAY_CONFIG ?? join(projectRoot, "gateway.config.json"));
const audit = new AuditLog(process.env.GATEWAY_AUDIT_DIR ?? join(projectRoot, "audit"));
const limiter = new RateLimiter();
const rateLimit = findRole(policy, role)?.rateLimitPerMinute;
const auditKey = process.env.GATEWAY_AUDIT_KEY;
if (!auditKey) log("warning: GATEWAY_AUDIT_KEY not set, argument hashes use plain SHA-256");

// Fail closed: if we can't write the audit trail, we don't serve anything.
try {
  audit.write({ event: "session_start", sessionId, user, role, detail: `upstreams: ${upstreamConfigs.map((u) => u.name).join(", ")}` });
} catch (err) {
  log(`cannot write audit log, refusing to start: ${(err as Error).message}`);
  process.exit(1);
}
if (!findRole(policy, role)) log(`warning: role '${role}' is not in policy.json, so every tool will be denied`);

// ── 3. Connect to each approved upstream server as an MCP client ───────────
interface Upstream {
  config: UpstreamConfig;
  client: Client;
}
const upstreams = new Map<string, Upstream>();

for (const config of upstreamConfigs) {
  const client = new Client({ name: "governance-gateway", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    // Upstreams get a minimal environment plus what the config grants them,
    // not the gateway's full environment.
    env: { ...getDefaultEnvironment(), ...config.env },
    stderr: "inherit",
  });
  await client.connect(transport);
  upstreams.set(config.name, { config, client });
  log(`connected to upstream '${config.name}'`);
}

// ── 4. The gateway's own MCP server, facing Claude ─────────────────────────
const server = new Server(
  { name: "governance-gateway", version: "0.1.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "All tools are provided through a governance gateway. If a call is denied, tell the user which tool was blocked and why; do not try to work around it.",
  },
);

// tools/list: show only what this role may use. This is for a clean user
// experience. It is NOT the security boundary; tools/call checks again.
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const visible: Tool[] = [];
  for (const [serverName, { client }] of upstreams) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const { tools, nextCursor } = await client.listTools({ cursor });
      for (const tool of tools) {
        if (evaluate(policy, role, serverName, tool.name).allowed) {
          visible.push({
            ...tool,
            name: qualify(serverName, tool.name),
            description: `[${serverName}] ${tool.description ?? ""}`.trim(),
          });
        }
      }
      // A repeated cursor would loop forever.
      cursor = nextCursor && !seen.has(nextCursor) ? nextCursor : undefined;
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  return { tools: visible };
});

const denied = (message: string): CallToolResult => ({
  content: [{ type: "text", text: `Denied by governance gateway: ${message}` }],
  isError: true,
});

// For the audit log: the kind of error only. An upstream's message can repeat
// the arguments, which must never be stored.
const errorKind = (err: unknown): string =>
  err instanceof McpError ? `MCP error ${err.code} (${ErrorCode[err.code] ?? "unknown"})` : "unexpected error";

// tools/call: the actual security boundary.
server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const started = performance.now();
  const { name, arguments: args = {} } = request.params;
  const argsHash = hashArgs(args, auditKey);
  const target = splitQualified(name);
  const serverName = target?.server ?? "unknown";
  const toolName = target?.tool ?? name;

  const call = { sessionId, user, role, callId: randomUUID(), server: serverName, tool: toolName, argsHash };

  const record = (decision: "allow" | "deny", outcome: Outcome, reason?: string) =>
    audit.write({
      event: "tool_call",
      ...call,
      decision,
      reason,
      durationMs: Math.round(performance.now() - started),
      outcome,
    });

  // a) Is this a tool on an approved server at all?
  const upstream = target ? upstreams.get(target.server) : undefined;
  if (!target || !upstream) {
    const reason = `'${name}' is not a tool on any approved server`;
    record("deny", "denied", reason);
    return denied(reason);
  }

  // b) Does policy allow this role to use it?
  const decision = evaluate(policy, role, target.server, target.tool);
  if (!decision.allowed) {
    record("deny", "denied", decision.reason);
    return denied(`${decision.reason}. Ask the AI platform team if you need access.`);
  }

  // c) Within the rate limit?
  if (!limiter.tryAcquire(user, rateLimit)) {
    const reason = `rate limit of ${rateLimit} calls per minute exceeded for user '${user}'`;
    record("deny", "rate_limited", reason);
    return denied(reason);
  }

  // d) Record the call before running it. No audit trail, no access.
  try {
    audit.write({ event: "tool_call_start", ...call, decision: "allow" });
  } catch (err) {
    log(`cannot write audit log, call refused: ${(err as Error).message}`);
    return denied("the audit log cannot be written, so the call was not run");
  }

  // e) Forward unchanged, with a timeout.
  try {
    const result = (await upstream.client.callTool(
      { name: target.tool, arguments: args },
      undefined,
      { timeout: upstream.config.timeoutMs },
    )) as CallToolResult;
    record("allow", result.isError ? "tool_error" : "success");
    return result;
  } catch (err) {
    const message = (err as Error).message;
    record("allow", "upstream_error", errorKind(err));
    return { content: [{ type: "text", text: `Upstream server '${target.server}' failed: ${message}` }], isError: true };
  }
});

// ── 5. Lifecycle ────────────────────────────────────────────────────────────
let closing = false;
async function shutdown(why: string) {
  if (closing) return;
  closing = true;
  try {
    audit.write({ event: "session_end", sessionId, user, role, detail: why });
  } catch {
    /* already shutting down */
  }
  await Promise.allSettled([...upstreams.values()].map((u) => u.client.close()));
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.stdin.on("close", () => void shutdown("client disconnected"));

await server.connect(new StdioServerTransport());
log(`running for user '${user}' with role '${role}' (session ${sessionId})`);

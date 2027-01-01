/**
 * The real gateway, run in this process between a test client and a scripted
 * upstream server, so failures can be simulated. gateway.e2e.test.ts covers the
 * same gateway as a separate process.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface SpawnOptions {
  command: string;
  env: Record<string, string>;
}
const links = vi.hoisted(() => ({
  gatewaySide: undefined as unknown,
  spawn: (_options: unknown): unknown => undefined,
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: swaps stdio for the in-memory connection
      return links.gatewaySide as object;
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", async (original) => ({
  ...(await original<object>()),
  StdioClientTransport: class {
    constructor(options: unknown) {
      // biome-ignore lint/correctness/noConstructorReturn: swaps the child process for the scripted upstream
      return links.spawn(options) as object;
    }
  },
}));

type Args = Record<string, unknown>;
const ok = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

let dir: string;
let auditDir: string;
let spawned: SpawnOptions[];
let received: { tool: string; args: Args }[];
let respond: (args: Args) => CallToolResult | Promise<CallToolResult>;
let pages: string[][];
let repeatCursor: boolean;
let listeners: Record<string, () => void>;
let exits: unknown[];
let logged: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gateway-test-"));
  auditDir = join(dir, "audit");
  [spawned, received, pages, exits, logged, listeners] = [[], [], [["read", "write"]], [], [], {}];
  respond = () => ok("done");
  repeatCursor = false;

  links.spawn = (options) => {
    spawned.push(options as SpawnOptions);
    const upstream = new Server({ name: "scripted", version: "0.0.0" }, { capabilities: { tools: {} } });
    upstream.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
      const page = Number(params?.cursor ?? 0);
      return {
        tools: pages[page].map((name) => ({ name, description: `${name} things`, inputSchema: { type: "object" as const } })),
        ...((page + 1 < pages.length || repeatCursor) && { nextCursor: String(Math.min(page + 1, pages.length - 1)) }),
      };
    });
    upstream.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      received.push({ tool: params.name, args: params.arguments ?? {} });
      return respond(params.arguments ?? {});
    });
    const [gatewayEnd, upstreamEnd] = InMemoryTransport.createLinkedPair();
    void upstream.connect(upstreamEnd);
    return gatewayEnd;
  };

  // Capture the gateway's shutdown hooks instead of letting them end the test process.
  const capture = (target: NodeJS.EventEmitter, events: string[]) => {
    const on = target.on.bind(target);
    vi.spyOn(target, "on").mockImplementation((event, listener) => {
      if (!events.includes(String(event))) return on(event, listener);
      listeners[String(event)] = listener as () => void;
      return target;
    });
  };
  capture(process, ["SIGINT", "SIGTERM"]);
  capture(process.stdin, ["close"]);
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exits.push(code);
    if (code) throw new Error(`exit ${code}`);
    return undefined as never;
  });
  vi.spyOn(console, "error").mockImplementation((message) => void logged.push(String(message)));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const defaultRoles = { reader: { tools: { files: ["read"] } }, limited: { tools: { files: ["read"] }, rateLimitPerMinute: 2 } };

async function start(
  role: string | undefined,
  { roles = defaultRoles, upstream = {}, key = "k" }: { roles?: object; upstream?: object; key?: string } = {},
) {
  const write = (name: string, content: object) => {
    writeFileSync(join(dir, name), JSON.stringify(content));
    return join(dir, name);
  };
  vi.stubEnv("GATEWAY_USER", role && " ana ");
  vi.stubEnv("GATEWAY_ROLE", role);
  vi.stubEnv("GATEWAY_AUDIT_KEY", key);
  vi.stubEnv("GATEWAY_AUDIT_DIR", auditDir);
  vi.stubEnv("GATEWAY_POLICY", write("policy.json", { version: 1, defaultDecision: "deny", roles }));
  vi.stubEnv("GATEWAY_CONFIG", write("config.json", { upstreams: { files: { command: "files-server", ...upstream } } }));

  const [clientSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  links.gatewaySide = gatewaySide;
  vi.resetModules();
  await import("../src/gateway/index.js");
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return {
    tools: async () => (await client.listTools()).tools,
    call: async (name: string, args: Args = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      return { isError: result.isError ?? false, text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("") };
    },
  };
}

const auditText = () => readdirSync(auditDir).map((f) => readFileSync(join(auditDir, f), "utf8")).join("");
const audit = () =>
  auditText()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const auditedCalls = () => audit().filter((e) => e.event === "tool_call");

describe("access", () => {
  it("lists only permitted tools, prefixed with their server", async () => {
    const gateway = await start("reader");
    expect(await gateway.tools()).toEqual([
      { name: "files__read", description: "[files] read things", inputSchema: { type: "object" } },
    ]);
  });

  it("forwards a permitted call unchanged and audits it under the trimmed user", async () => {
    const gateway = await start("reader");
    respond = (args) => ok(JSON.stringify(args));
    expect(await gateway.call("files__read", { path: "/a", n: [1] })).toEqual({ isError: false, text: '{"path":"/a","n":[1]}' });
    expect(received).toEqual([{ tool: "read", args: { path: "/a", n: [1] } }]);
    expect(auditedCalls()).toMatchObject([
      { user: "ana", role: "reader", server: "files", tool: "read", decision: "allow", outcome: "success" },
    ]);
  });

  it.each([
    ["files__write", "files", "write"],
    ["files__READ", "files", "READ"],
    ["files__unknown", "files", "unknown"],
    ["other__read", "other", "read"],
    ["read", "unknown", "read"],
    ["files__", "unknown", "files__"],
  ])("denies and audits %s without contacting the upstream", async (name, server, tool) => {
    const gateway = await start("reader");
    expect(await gateway.call(name)).toMatchObject({ isError: true, text: expect.stringContaining("Denied by governance gateway") });
    expect(received).toEqual([]);
    expect(auditedCalls()).toMatchObject([{ server, tool, decision: "deny", outcome: "denied" }]);
  });

  it("gives a caller without a role nothing, and records them as anonymous", async () => {
    const gateway = await start(undefined);
    expect(await gateway.tools()).toEqual([]);
    expect((await gateway.call("files__read")).isError).toBe(true);
    expect(auditedCalls()).toMatchObject([{ user: "anonymous", role: "none", decision: "deny" }]);
    expect(logged.join()).toContain("role 'none' is not in policy.json");
  });

  it("stops at the rate limit before contacting the upstream; denied calls do not count", async () => {
    const gateway = await start("limited");
    const calls = ["files__write", "files__read", "files__read", "files__read"];
    for (const name of calls) await gateway.call(name);
    expect(auditedCalls().map((e) => e.outcome)).toEqual(["denied", "success", "success", "rate_limited"]);
    expect(received).toHaveLength(2);
  });
});

describe("upstream servers", () => {
  it("receive only the environment the config grants them", async () => {
    vi.stubEnv("SECRET_TOKEN", "s3cret");
    await start("reader", { upstream: { env: { GRANTED: "yes" } } });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ command: "files-server", env: { GRANTED: "yes" } });
    expect(spawned[0].env).not.toHaveProperty("SECRET_TOKEN");
    expect(spawned[0].env).not.toHaveProperty("GATEWAY_AUDIT_KEY");
  });

  it("have their own tool errors passed through and audited", async () => {
    const gateway = await start("reader");
    respond = () => ({ ...ok("no such file"), isError: true });
    expect(await gateway.call("files__read")).toEqual({ isError: true, text: "no such file" });
    expect(auditedCalls()).toMatchObject([{ decision: "allow", outcome: "tool_error" }]);
  });

  it("are given up on after the configured timeout", async () => {
    const gateway = await start("reader", { upstream: { timeoutMs: 50 } });
    respond = () => new Promise(() => {});
    expect(await gateway.call("files__read")).toMatchObject({ isError: true, text: expect.stringMatching(/'files' failed: .*timed out/i) });
    expect(auditedCalls()).toMatchObject([{ decision: "allow", outcome: "upstream_error" }]);
  });
});

describe("audit trail", () => {
  it("never contains argument values, and matches equal arguments by hash", async () => {
    const gateway = await start("reader");
    await gateway.call("files__read", { path: "/payroll", mode: "r" });
    await gateway.call("files__write", { mode: "r", path: "/payroll" });
    await gateway.call("files__read", { path: "/other" });
    const [a, b, c] = auditedCalls().map((e) => e.argsHash);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(auditText()).not.toContain("payroll");
  });

  it("warns when hashes are not keyed", async () => {
    await start("reader", { key: "" });
    expect(logged.join()).toContain("GATEWAY_AUDIT_KEY not set");
  });

  it("is required to start: no upstream is launched without it", async () => {
    // A folder where today's file belongs makes the first write fail.
    mkdirSync(join(auditDir, `${new Date().toISOString().slice(0, 10)}.jsonl`), { recursive: true });
    await expect(start("reader")).rejects.toThrow("exit 1");
    expect(logged.join()).toContain("refusing to start");
    expect(spawned).toEqual([]);
  });

  it.each(["SIGINT", "SIGTERM", "close"])("records one session end on %s", async (event) => {
    await start("reader");
    listeners[event]();
    listeners[event]();
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect(audit().map((e) => e.event)).toEqual(["session_start", "session_end"]);
    expect(new Set(audit().map((e) => e.sessionId)).size).toBe(1);
  });

  it("does not block shutdown when it can no longer be written", async () => {
    await start("reader");
    rmSync(auditDir, { recursive: true });
    listeners.SIGTERM();
    await vi.waitFor(() => expect(exits).toEqual([0]));
  });
});

describe("regressions", () => {
  it("does not run a tool when the call cannot be audited", async () => {
    const gateway = await start("reader");
    rmSync(auditDir, { recursive: true });
    expect(await gateway.call("files__read")).toMatchObject({ isError: true, text: expect.stringContaining("was not run") });
    expect(received).toEqual([]);
  });

  it("leaves a start record when the outcome cannot be written", async () => {
    const gateway = await start("reader");
    let startLog = "";
    respond = () => {
      startLog = auditText();
      rmSync(auditDir, { recursive: true });
      return ok("done");
    };
    await expect(gateway.call("files__read")).rejects.toThrow();
    expect(JSON.parse(startLog.trim().split("\n")[1])).toMatchObject({ event: "tool_call_start", tool: "read", decision: "allow" });
  });

  it("links each start record to its outcome; denied calls have no start", async () => {
    const gateway = await start("reader");
    await gateway.call("files__read");
    await gateway.call("files__write");
    const [, started, finished, refused] = audit();
    expect([started.event, finished.event, refused.event]).toEqual(["tool_call_start", "tool_call", "tool_call"]);
    expect(started).toMatchObject({ callId: finished.callId, argsHash: finished.argsHash });
    expect(refused.callId).not.toBe(finished.callId);
  });

  it.each(["constructor", "toString", "__proto__"])("audits calls by the undefined role '%s'", async (role) => {
    const gateway = await start(role);
    await gateway.call("files__read").catch(() => {});
    expect(received).toEqual([]);
    expect(auditedCalls()).toMatchObject([{ role, decision: "deny", outcome: "denied" }]);
  });

  it("keeps argument values out of the audit trail when an upstream error repeats them", async () => {
    const gateway = await start("reader");
    respond = (args) => {
      throw new Error(`cannot open ${args.path}`);
    };
    await gateway.call("files__read", { path: "/payroll" });
    expect(auditedCalls()).toMatchObject([{ outcome: "upstream_error", reason: "MCP error -32603 (InternalError)" }]);
    expect(auditText()).not.toContain("payroll");
  });

  it("rejects a misspelled policy setting instead of ignoring it", async () => {
    const roles = { limited: { tools: { files: ["read"] }, rateLimitPerMin: 1 } };
    await expect(start("limited", { roles })).rejects.toThrow(/Invalid policy/);
  });

  it("lists permitted tools from every page of an upstream's list", async () => {
    pages = [["write"], ["read"]];
    const gateway = await start("reader");
    expect((await gateway.tools()).map((t) => t.name)).toEqual(["files__read"]);
  });

  it("stops listing when an upstream repeats a page cursor", async () => {
    pages = [["read"], ["write"]];
    repeatCursor = true;
    const gateway = await start("reader");
    expect((await gateway.tools()).map((t) => t.name)).toEqual(["files__read"]);
  });
});

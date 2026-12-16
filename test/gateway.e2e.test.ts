/**
 * End-to-end: start the real gateway (which starts the real inventory server),
 * connect as an MCP client, and check behavior plus the audit file.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const auditDir = mkdtempSync(join(tmpdir(), "gateway-audit-"));
afterAll(() => rmSync(auditDir, { recursive: true, force: true }));

async function connectAs(user: string, role: string) {
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(root, "src/gateway/index.ts")],
      cwd: root,
      env: {
        ...getDefaultEnvironment(),
        GATEWAY_USER: user,
        GATEWAY_ROLE: role,
        GATEWAY_CONFIG: join(root, "gateway.dev.config.json"),
        GATEWAY_AUDIT_DIR: auditDir,
        GATEWAY_AUDIT_KEY: "test-key",
      },
      stderr: "ignore",
    }),
  );
  return client;
}

const text = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

const readAudit = () =>
  readdirSync(auditDir)
    .flatMap((f) => readFileSync(join(auditDir, f), "utf8").trim().split("\n"))
    .map((l) => JSON.parse(l));

describe("governance gateway (end to end)", () => {
  it("filters, enforces and audits for a viewer", async () => {
    const client = await connectAs("alice", "viewer");
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["inventory__get_stock_level", "inventory__list_products"]);

      const ok = (await client.callTool({ name: "inventory__get_stock_level", arguments: { sku: "CMP-2002" } })) as CallToolResult;
      expect(ok.isError).toBeFalsy();
      expect(JSON.parse(text(ok)).onHand).toBe(3);

      // Hidden tool, called by name anyway: must still be blocked.
      const blocked = (await client.callTool({
        name: "inventory__adjust_stock",
        arguments: { sku: "CMP-2002", delta: 5, reason: "test" },
      })) as CallToolResult;
      expect(blocked.isError).toBe(true);
      expect(text(blocked)).toMatch(/Denied by governance gateway/);
    } finally {
      await client.close();
    }

    const calls = readAudit().filter((e) => e.event === "tool_call" && e.user === "alice");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ tool: "get_stock_level", decision: "allow", outcome: "success" });
    expect(calls[1]).toMatchObject({ tool: "adjust_stock", decision: "deny", outcome: "denied" });
    // The audit line must not contain the argument values.
    const raw = readdirSync(auditDir).map((f) => readFileSync(join(auditDir, f), "utf8")).join("");
    expect(raw).not.toContain("CMP-2002");
    expect(calls[0].argsHash).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it("lets an editor use adjust_stock (dry run)", async () => {
    const client = await connectAs("bob", "editor");
    try {
      const r = (await client.callTool({
        name: "inventory__adjust_stock",
        arguments: { sku: "CMP-2002", delta: 20, reason: "received PO" },
      })) as CallToolResult;
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(text(r))).toMatchObject({ projectedOnHand: 23, applied: false });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("rate limits a contractor after 3 calls", async () => {
    const client = await connectAs("dana", "contractor");
    try {
      const results: CallToolResult[] = [];
      for (let i = 0; i < 4; i++) {
        results.push((await client.callTool({ name: "inventory__list_products", arguments: { limit: 1 } })) as CallToolResult);
      }
      expect(results.slice(0, 3).every((r) => !r.isError)).toBe(true);
      expect(results[3].isError).toBe(true);
      expect(text(results[3])).toMatch(/rate limit/);
    } finally {
      await client.close();
    }
  }, 30_000);
});

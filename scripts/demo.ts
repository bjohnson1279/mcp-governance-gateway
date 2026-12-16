/**
 * Scripted demo: plays the part of Claude (an MCP client) and connects to the
 * gateway as four different people, then prints the audit trail.
 *
 *   npm run demo
 *
 * No API key or Claude app needed. Uses a fresh audit folder (audit-demo/).
 */
import { rmSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const auditDir = join(root, "audit-demo");
rmSync(auditDir, { recursive: true, force: true });

const hr = (title: string) => console.log(`\n${"=".repeat(72)}\n${title}\n${"=".repeat(72)}`);

async function connectAs(user: string, role: string): Promise<Client> {
  const client = new Client({ name: "demo-client", version: "0.1.0" });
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
        GATEWAY_AUDIT_KEY: "demo-only-secret-change-me",
      },
      stderr: "ignore",
    }),
  );
  return client;
}

async function showTools(client: Client) {
  const { tools } = await client.listTools();
  console.log(`Tools this role can see (${tools.length}):`);
  for (const t of tools) console.log(`  - ${t.name}`);
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content
    .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
    .join("\n");
  const firstLines = text.split("\n").slice(0, 8).join("\n");
  const more = text.split("\n").length > 8 ? "\n  ..." : "";
  console.log(`\n> ${name} ${JSON.stringify(args)}`);
  console.log(result.isError ? `  ✗ ${firstLines}` : `  ✓ ${firstLines.replace(/\n/g, "\n    ")}${more}`);
}

// 1. Viewer: read-only access
hr("1. Alice, role 'viewer': can look things up, cannot change or see supplier data");
const alice = await connectAs("alice", "viewer");
await showTools(alice);
await call(alice, "inventory__get_stock_level", { sku: "CMP-2002" });
// adjust_stock is hidden from her list, but a client can still try to call it
// by name. Hiding is not security; the check on the call is.
await call(alice, "inventory__adjust_stock", { sku: "CMP-2002", delta: 20, reason: "restock" });
await call(alice, "inventory__get_supplier_contact", { sku: "CMP-2002" });
await call(alice, "billing__export_invoices", {});
await alice.close();

// 2. Editor: can adjust stock
hr("2. Bob, role 'editor': can preview a stock adjustment");
const bob = await connectAs("bob", "editor");
await showTools(bob);
await call(bob, "inventory__adjust_stock", { sku: "CMP-2002", delta: 20, reason: "Received PO 4471" });
await bob.close();

// 3. Purchasing: supplier contacts, but no stock changes
hr("3. Carol, role 'purchasing': sees supplier contacts, cannot adjust stock");
const carol = await connectAs("carol", "purchasing");
await call(carol, "inventory__get_supplier_contact", { sku: "HKE-3002" });
await call(carol, "inventory__adjust_stock", { sku: "HKE-3002", delta: 10, reason: "restock" });
await carol.close();

// 4. Contractor: rate limited to 3 calls per minute
hr("4. Dana, role 'contractor': limited to 3 calls a minute");
const dana = await connectAs("dana", "contractor");
for (let i = 1; i <= 4; i++) await call(dana, "inventory__list_products", { search: "helmet", limit: 2 });
await dana.close();

// 5. Unknown role
hr("5. Eve, role 'intern' (not in policy.json): sees nothing");
const eve = await connectAs("eve", "intern");
await showTools(eve);
await call(eve, "inventory__list_products", {});
await eve.close();

// 6. The audit trail
hr("6. The audit trail (audit-demo/*.jsonl)");
await new Promise((r) => setTimeout(r, 300)); // let session_end lines flush
const lines = readdirSync(auditDir)
  .filter((f) => f.endsWith(".jsonl"))
  .flatMap((f) => readFileSync(join(auditDir, f), "utf8").trim().split("\n"))
  .map((l) => JSON.parse(l))
  .filter((e) => e.event === "tool_call");

const pad = (s: unknown, n: number) => String(s ?? "").padEnd(n).slice(0, n);
console.log(`${pad("user", 7)}${pad("role", 12)}${pad("tool", 32)}${pad("decision", 9)}${pad("outcome", 14)}${pad("ms", 5)}args (HMAC)`);
for (const e of lines) {
  console.log(
    `${pad(e.user, 7)}${pad(e.role, 12)}${pad(`${e.server}.${e.tool}`, 32)}${pad(e.decision, 9)}${pad(e.outcome, 14)}${pad(e.durationMs, 5)}${e.argsHash.slice(0, 12)}…`,
  );
}
const deniedCount = lines.filter((e) => e.decision === "deny").length;
console.log(`\n${lines.length} tool calls logged: ${lines.length - deniedCount} allowed, ${deniedCount} denied. Arguments are hashed, never stored.`);
console.log(`Full JSON lines are in ${auditDir}`);

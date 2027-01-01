# Walkthrough: how the MCP governance gateway works

This document explains what the gateway does, how a request moves through it, what each file is responsible for, and why each design decision was made. The last sections cover what a production version needs and questions to expect when presenting it.

---

## 1. The problem

MCP (Model Context Protocol) is how Claude connects to tools: a database, a file store, an ERP system. MCP defines how a client and a server talk. It does **not** decide who is allowed to do what.

Without a gateway, every Claude installation connects straight to every MCP server. That means:

- Each server must implement its own authentication and access rules, and most third-party servers can't apply *your* company's rules.
- Nobody can answer "who used which tool, on which data, when" across the company.
- Any server someone installs is reachable, approved or not.

A gateway fixes this by putting one control point in the middle. Claude only knows about the gateway. The gateway knows about the approved servers, decides what each person may do, and records everything.

## 2. A request, step by step

The gateway is two things at once: an **MCP server** to Claude, and an **MCP client** to each approved upstream server.

### At startup

1. **Identity.** Read `GATEWAY_USER` and `GATEWAY_ROLE`. (Demo only. See section 6.)
2. **Load and validate** `policy.json` and `gateway.config.json` with zod. A malformed policy, including one with a misspelled setting, stops the gateway; it never guesses.
3. **Open the audit log** and write a `session_start` line. If that write fails, the gateway exits. No audit trail, no access.
4. **Connect** to each upstream server listed in `gateway.config.json` by starting it as a child process and opening an MCP client session over its stdin/stdout.

### When Claude asks "what tools do you have?" (`tools/list`)

5. The gateway asks every upstream for its tools.
6. It keeps only the tools this role is allowed to use, and renames them `<server>__<tool>`, for example `inventory__adjust_stock`, so tools from different servers can't collide and every call says which server it's for.
7. Claude gets the filtered list. A viewer never sees `adjust_stock`.

### When Claude calls a tool (`tools/call`)

8. **Hash the arguments** (HMAC-SHA256 with a secret key) for the audit line.
9. **Approved server?** If the name doesn't map to a server in the registry, deny.
10. **Allowed by policy?** Check the role against `policy.json` again. This is the real security check. Step 6 only made the list tidy; a client can call a tool by name without ever listing it, and the demo shows exactly that.
11. **Within the rate limit?** Per user, per rolling minute.
12. **Record the start** of a permitted call. If that write fails, the call is refused, so nothing runs unrecorded.
13. **Forward** the call unchanged to the upstream server, with a timeout.
14. **Audit** the outcome, allowed or denied: who, role, server, tool, reason, argument hash, duration, outcome. An upstream failure is logged by error code only, because its message could repeat the arguments.
15. **Return** the result. A denial comes back as a normal tool error with a clear message, so Claude can tell the user what was blocked and why instead of failing silently.

## 3. Tour of the code

### `src/inventory-server/`: the upstream

- **`store.ts`**: the data layer. Reads `data/products.json` and `data/suppliers.json`. `previewAdjustment` is a dry run: it computes the result and never changes data. Swap this class for a real database (section 7).
- **`index.ts`**: an ordinary MCP server built with the SDK's `McpServer` and `registerTool`. Four tools:

| Tool | What it does | Sensitivity |
| --- | --- | --- |
| `list_products` | Search products by name, SKU or category | Low |
| `get_stock_level` | On-hand quantity and reorder status for one SKU | Low |
| `adjust_stock` | Preview a stock change (dry run) | Write action |
| `get_supplier_contact` | Supplier contact person, email, phone, payment terms | Contact and commercial data |

It has **no access control**. That's the point: it represents servers you don't control.

### `src/gateway/`: the governance layer

- **`policy.ts`**: pure functions, easy to test.
  - `PolicySchema` validates `policy.json`. `defaultDecision` must be the literal `"deny"`, so a policy file can't accidentally switch to allow-by-default.
  - `evaluate(policy, role, server, tool)` returns allowed, or denied with a reason. Exact names only.
  - `RateLimiter` is a sliding 60-second window per user, kept in memory.
- **`audit.ts`**: the audit log.
  - `stableStringify` sorts object keys so `{sku, delta}` and `{delta, sku}` hash identically.
  - `hashArgs` uses HMAC-SHA256 with `GATEWAY_AUDIT_KEY` (plain SHA-256 if no key is set, with a startup warning).
  - `AuditLog.write` appends one JSON line to `audit/YYYY-MM-DD.jsonl`, synchronously.
- **`config.ts`**: the registry of approved servers. Server names must be simple lowercase names because they become tool-name prefixes. `qualify` and `splitQualified` add and remove the `server__` prefix.
- **`index.ts`**: wires it together. It uses the SDK's low-level `Server` class instead of `McpServer`, because the gateway's tool list isn't fixed: it depends on the caller's role and on what the upstreams report.

### Configuration files

- **`policy.json`**: four roles.

| Role | Can use | Rate limit |
| --- | --- | --- |
| viewer | list_products, get_stock_level | 30/min |
| editor | + adjust_stock | 30/min |
| purchasing | list_products, get_stock_level, get_supplier_contact | 30/min |
| contractor | list_products only | 3/min |

- **`gateway.config.json`**: one approved upstream, `inventory`, run from the built JavaScript. `gateway.dev.config.json` is the same but runs from TypeScript source, for the demo and tests.

### Tests

- `src/gateway/policy.test.ts`: policy decisions (allowed, wrong tool, unknown role, unknown server, no wildcards), policy validation, rate limiter, hashing, name handling.
- `test/gateway.e2e.test.ts`: starts the real gateway and server, connects as a client, and checks filtering, the hidden-tool call being blocked, the dry-run adjustment, the rate limit, and that **argument values never appear in the audit file**.

## 4. Design decisions, and why

| Decision | Why |
| --- | --- |
| **Deny by default** | A new tool added upstream stays unreachable until someone adds it to policy on purpose. Safe failure mode. |
| **No wildcards** | `"*"` would quietly grant tomorrow's new tools. Explicit lists make every grant a reviewed change. |
| **Check on call, not just on list** | Filtering the list is for the user experience. Clients can call tools by name, so the call check is the actual boundary. |
| **Namespaced tool names** (`server__tool`) | Two servers can both have a `search` tool. The prefix also makes every call and audit line say exactly which system was touched. |
| **Log denials, not just successes** | Denied attempts are the security signal, and they also show which access people genuinely need. |
| **Hash arguments, don't store them** | Investigators can match a log line to a known request without the log becoming a second copy of client or employee data. |
| **Keyed hash (HMAC), not plain SHA-256** | Short arguments like `{"sku":"CMP-2002"}` could be reversed by hashing likely values. The secret key prevents that. |
| **Fail closed on audit** | If the gateway can't record what happens, it doesn't serve anything. This is checked at startup and again before every permitted call. |
| **Minimal environment for upstreams** | Child servers get a basic environment plus only what the config grants, not the gateway's own secrets. |
| **Denials as readable tool errors** | Claude can explain the block to the user ("you need editor access") instead of retrying or guessing. |
| **Diagnostics on stderr only** | With stdio transport, stdout carries the MCP protocol. Stray output there would corrupt the session. |
| **Write tool is a dry run** | Even if policy had a bug, the demo can't change data. Defense in depth. |

## 5. Running the demo: what to point out

`npm run demo` connects as five people:

1. **Alice (viewer)** sees 2 tools. She checks stock (allowed). Then the script calls `adjust_stock` by name even though it's hidden from her (**denied: hiding isn't security**), tries supplier contacts (denied), and tries `billing__export_invoices` on a server that isn't in the registry (denied).
2. **Bob (editor)** sees 3 tools and previews a stock adjustment (allowed, dry run).
3. **Carol (purchasing)** gets supplier contacts (allowed) but can't adjust stock (denied). Roles aren't just a ladder; they follow job function.
4. **Dana (contractor)** makes 4 calls; the 4th is **rate limited**.
5. **Eve (role "intern", not in policy)** sees nothing and can do nothing.
6. **The audit table**: 12 calls, 6 allowed, 6 denied, each with a hash instead of arguments. Dana's repeated calls share a hash, which shows how identical requests can be correlated without storing them.

## 6. From proof of concept to production

| Proof of concept | Production (for example, at a Microsoft-based firm) |
| --- | --- |
| Identity from environment variables, self-declared | Sign-in through the company identity provider (Entra ID, OAuth). Each call carries the verified user's identity through to the tool ("on-behalf-of"), so upstream systems apply their own permissions too. |
| Local stdio, one user per gateway process | A shared gateway service over Streamable HTTP, one deployment for the whole company |
| Roles hard-coded in `policy.json` | Roles mapped from identity-provider groups, so access follows department and project membership automatically |
| One upstream server | A registry of approved servers (ERP, file storage, Microsoft 365, the data warehouse), each reviewed before it's added |
| Allow or deny only | Human approval step for high-risk tools: anything that writes, sends, deletes, or touches payroll |
| Results passed through unchanged | Response filtering: redact sensitive fields by role, scan tool output for prompt-injection text before it reaches the model |
| Upstream tool descriptions passed through | Pin and review tool descriptions; alert when a server changes them |
| Local JSONL file | Audit events shipped to the company's log platform or SIEM with retention rules |
| In-memory rate limiter | Shared store (for example Redis) so limits hold across instances; per-team budgets for model and tool spend |
| Policy changes by editing a file | Policy as code: changes go through pull requests and CI tests before deployment |
| Build it yourself | Build-vs-buy review. Managed and open-source MCP gateways exist; at a mid-size firm, buying and configuring one may beat building. |

## 7. Pointing it at a real database

Only `src/inventory-server/store.ts` changes. Keep the same four methods and back them with a database:

- Create a **read-only** database user for the read tools.
- Use **parameterized queries** only.
- Keep `adjust_stock` a dry run until there's an approval step in front of it.

The gateway, policy, audit log and tests don't change, which is the point of putting governance in a separate layer.

## 8. Questions to expect

**"Why not just put the access checks in each MCP server?"**
You can't for third-party servers, and even for your own, the rules would drift between servers. One enforcement point gives one policy, one audit trail and one place to change things.

**"Isn't hiding the tool enough?"**
No. A client can call any tool by name. The demo does exactly that, and the call check blocks it.

**"What stops someone from just setting `GATEWAY_ROLE=editor`?"**
Nothing, in this proof of concept. That's the first thing production replaces: identity has to come from a verified sign-in, not from the caller.

**"Why hash the arguments at all? Why not log nothing?"**
During an incident you need to tie a log line to a specific request. A keyed hash lets you confirm "this is the call that touched that record" without the log holding the data itself.

**"What would you build first at a real company?"**
Allowlist plus verified identity plus audit, on the first two or three internal tools people actually want. Approval flows, response filtering and fine-grained policy come once real usage shows where the risk is.

**"How was this built?"**
Answer plainly: built with AI assistance (Claude) as a learning project, with the design decisions in this document made and reviewed deliberately. That is the same AI-assisted workflow the role calls for. Be ready to explain any file line by line.

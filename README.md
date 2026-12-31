# MCP Governance Gateway (proof of concept)

Proof of concept: role-based MCP tool access, rate limiting and audit logging

A small TypeScript gateway that sits between Claude and an MCP server. It decides which tools each role can see and call, blocks everything else by default, rate-limits callers, and writes an audit line for every call with the arguments hashed instead of stored.

```
Claude ──stdio──▶ GATEWAY ──stdio──▶ inventory MCP server
                    │
                    ├─ identity     who is calling?
                    ├─ policy       may this role use this tool? (deny by default)
                    ├─ rate limit   too many calls?
                    └─ audit        one JSON line per call, arguments hashed
```

The inventory server has no access control of its own, on purpose. It stands in for the third-party and internal MCP servers a company connects, most of which can't enforce company policy themselves.

**How it works, file by file, and why each decision was made:** see [WALKTHROUGH.md](WALKTHROUGH.md).

## Quick start

Requires Node 24 or later.

```bash
npm install
npm test        # 17 unit + end-to-end tests
npm run demo    # scripted demo: five users, four roles, then the audit trail
```

The demo plays the part of Claude, so it needs no API key or Claude app.

## Use it from Claude Code

```bash
npm run build
claude          # run from this folder; .mcp.json registers the gateway
```

`.mcp.json` starts the gateway as `brent` with role `viewer`. Change `GATEWAY_ROLE` to `editor`, `purchasing` or `contractor` and restart Claude Code to see a different set of tools. Then try:

- "Which products need reordering?" (allowed for everyone but contractors)
- "Add 20 sleeping bags to stock." (denied for viewers, dry run for editors)
- "Who supplies the hydration pack?" (purchasing only)

Audit lines land in `audit/YYYY-MM-DD.jsonl`.

## Use it from Claude Desktop

Add this to `claude_desktop_config.json`, using absolute paths:

```json
{
  "mcpServers": {
    "governed-tools": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-governance-gateway/dist/gateway/index.js"],
      "env": {
        "GATEWAY_USER": "brent",
        "GATEWAY_ROLE": "viewer",
        "GATEWAY_AUDIT_KEY": "change-me-local-only"
      }
    }
  }
}
```

## Layout

```
src/inventory-server/   upstream MCP server: 4 tools over JSON seed data
src/gateway/index.ts    the gateway: MCP server to Claude, MCP client to upstreams
src/gateway/policy.ts   policy validation, evaluation, rate limiter (pure functions)
src/gateway/audit.ts    JSONL audit writer, keyed argument hashing
src/gateway/config.ts   registry of approved upstream servers
policy.json             roles -> allowed tools, deny by default
gateway.config.json     approved upstream servers (built JS)
gateway.dev.config.json same, run from TypeScript source (demo + tests)
scripts/demo.ts         scripted demo
test/                   end-to-end tests
```

## What this is not

A proof of concept. Identity is self-declared through environment variables, the audit log is a local file, and the rate limiter lives in memory. WALKTHROUGH.md lists what a production version needs.

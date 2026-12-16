/**
 * Gateway configuration: which upstream MCP servers exist and how to start them.
 *
 * This file is the "registry of approved servers". Claude can only reach the
 * servers listed here, because the gateway is the only MCP server Claude is
 * configured to talk to.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";

const UpstreamSchema = z.object({
  description: z.string().optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().positive().default(10_000),
});

const ConfigSchema = z.object({
  upstreams: z
    .record(
      // Server names become tool-name prefixes, so keep them simple.
      z.string().regex(/^[a-z][a-z0-9-]*$/, "server names: lowercase letters, digits and hyphens"),
      UpstreamSchema,
    )
    .refine((u) => Object.keys(u).length > 0, "at least one upstream is required"),
});

export type UpstreamConfig = z.infer<typeof UpstreamSchema> & { name: string; cwd: string };

export function loadConfig(path: string): UpstreamConfig[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const parsed = ConfigSchema.parse(raw);
  const baseDir = dirname(resolve(path));
  return Object.entries(parsed.upstreams).map(([name, u]) => ({
    ...u,
    name,
    cwd: baseDir,
    // "node" means "the same Node that runs the gateway", which avoids PATH
    // surprises when a desktop app launches the gateway.
    command: u.command === "node" ? process.execPath : u.command,
    args: u.args.map((a) => (a.endsWith(".js") || a.endsWith(".ts")) && !isAbsolute(a) ? resolve(baseDir, a) : a),
  }));
}

/** Tool names are exposed to Claude as "<server>__<tool>". */
export const SEPARATOR = "__";

export function qualify(server: string, tool: string): string {
  return `${server}${SEPARATOR}${tool}`;
}

export function splitQualified(name: string): { server: string; tool: string } | undefined {
  const i = name.indexOf(SEPARATOR);
  if (i <= 0 || i + SEPARATOR.length >= name.length) return undefined;
  return { server: name.slice(0, i), tool: name.slice(i + SEPARATOR.length) };
}

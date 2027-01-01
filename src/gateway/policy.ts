/**
 * Policy engine: pure functions, no I/O except loading the file.
 *
 * Rules:
 *  - Deny by default. A tool is allowed only if the caller's role lists it,
 *    by exact name, under the server it belongs to.
 *  - No wildcards. A new tool added upstream stays blocked until someone adds
 *    it to policy.json on purpose (and that change gets reviewed).
 *  - Unknown role = no access at all.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

// Strict: a misspelled setting is an error, not a rule that silently never applies.
const RoleSchema = z.strictObject({
  description: z.string().optional(),
  /** server name -> tool names this role may call on that server */
  tools: z.record(z.string(), z.array(z.string().min(1))),
  /** maximum tool calls per user per rolling 60 seconds (optional) */
  rateLimitPerMinute: z.number().int().positive().optional(),
});

export const PolicySchema = z.strictObject({
  version: z.literal(1),
  defaultDecision: z.literal("deny"),
  roles: z.record(z.string(), RoleSchema),
});

export type Policy = z.infer<typeof PolicySchema>;

export type Decision =
  | { allowed: true }
  | { allowed: false; reason: string };

export function parsePolicy(raw: unknown): Policy {
  const result = PolicySchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid policy file:\n  ${issues.join("\n  ")}`);
  }
  return result.data;
}

export function loadPolicy(path: string): Policy {
  return parsePolicy(JSON.parse(readFileSync(path, "utf8")));
}

/** Own entries only, so a name like "constructor" can't match a built-in object property. */
function lookup<T>(record: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

export function findRole(policy: Policy, role: string): Policy["roles"][string] | undefined {
  return lookup(policy.roles, role);
}

export function evaluate(policy: Policy, role: string, server: string, tool: string): Decision {
  const rolePolicy = findRole(policy, role);
  if (!rolePolicy) {
    return { allowed: false, reason: `unknown role '${role}'` };
  }
  const allowedTools = lookup(rolePolicy.tools, server);
  if (!allowedTools) {
    return { allowed: false, reason: `role '${role}' has no access to server '${server}'` };
  }
  if (!allowedTools.includes(tool)) {
    return { allowed: false, reason: `tool '${tool}' on server '${server}' is not permitted for role '${role}'` };
  }
  return { allowed: true };
}

/**
 * Sliding-window rate limiter, in memory, per user.
 * Production would keep this in a shared store (Redis, for example) so limits
 * hold across gateway instances.
 */
export class RateLimiter {
  private readonly calls = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records the call and returns true if it fits within the limit. */
  tryAcquire(key: string, limitPerMinute: number | undefined): boolean {
    if (!limitPerMinute) return true;
    const t = this.now();
    const recent = (this.calls.get(key) ?? []).filter((ts) => t - ts < 60_000);
    if (recent.length >= limitPerMinute) {
      this.calls.set(key, recent);
      return false;
    }
    recent.push(t);
    this.calls.set(key, recent);
    return true;
  }
}

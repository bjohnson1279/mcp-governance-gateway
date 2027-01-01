import { describe, expect, it } from "vitest";
import { evaluate, parsePolicy, RateLimiter } from "./policy.js";
import { hashArgs, stableStringify } from "./audit.js";
import { qualify, splitQualified } from "./config.js";

const policy = parsePolicy({
  version: 1,
  defaultDecision: "deny",
  roles: {
    viewer: { tools: { inventory: ["list_products", "get_stock_level"] } },
    editor: { tools: { inventory: ["list_products", "get_stock_level", "adjust_stock"] } },
  },
});

describe("evaluate (deny by default)", () => {
  it("allows a tool the role lists", () => {
    expect(evaluate(policy, "viewer", "inventory", "list_products")).toEqual({ allowed: true });
  });

  it("denies a tool the role does not list", () => {
    const d = evaluate(policy, "viewer", "inventory", "adjust_stock");
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toMatch(/not permitted for role 'viewer'/);
  });

  it("denies an unknown role entirely", () => {
    const d = evaluate(policy, "intern", "inventory", "list_products");
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toMatch(/unknown role/);
  });

  it("denies a server the role has no entry for", () => {
    const d = evaluate(policy, "editor", "billing", "list_products");
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toMatch(/no access to server 'billing'/);
  });

  it("does not treat a tool listed on one server as allowed on another", () => {
    const d = evaluate(policy, "editor", "payroll", "list_products");
    expect(d.allowed).toBe(false);
  });

  it("has no wildcards: '*' is just a literal name", () => {
    const p = parsePolicy({ version: 1, defaultDecision: "deny", roles: { r: { tools: { inventory: ["*"] } } } });
    expect(evaluate(p, "r", "inventory", "adjust_stock").allowed).toBe(false);
  });
});

describe("names of built-in object properties", () => {
  it.each(["constructor", "toString", "__proto__"])("'%s' is not a role or a server", (name) => {
    expect(evaluate(policy, name, "inventory", "list_products").allowed).toBe(false);
    expect(evaluate(policy, "viewer", name, "list_products").allowed).toBe(false);
  });
});

describe("parsePolicy", () => {
  it("rejects unknown settings at every level", () => {
    const base = { version: 1, defaultDecision: "deny" };
    expect(() => parsePolicy({ ...base, roles: {}, rolez: {} })).toThrow(/rolez/);
    expect(() => parsePolicy({ ...base, roles: { r: { tools: {}, rateLimitPerMin: 1 } } })).toThrow(/rateLimitPerMin/);
  });


  it("rejects a policy whose default is not deny", () => {
    expect(() => parsePolicy({ version: 1, defaultDecision: "allow", roles: {} })).toThrow(/Invalid policy/);
  });

  it("rejects malformed roles", () => {
    expect(() => parsePolicy({ version: 1, defaultDecision: "deny", roles: { viewer: { tools: "all" } } })).toThrow(
      /roles\.viewer\.tools/,
    );
  });
});

describe("RateLimiter", () => {
  it("allows up to the limit within a minute, then blocks, then recovers", () => {
    let t = 0;
    const limiter = new RateLimiter(() => t);
    expect(limiter.tryAcquire("dana", 2)).toBe(true);
    expect(limiter.tryAcquire("dana", 2)).toBe(true);
    expect(limiter.tryAcquire("dana", 2)).toBe(false);
    t = 61_000;
    expect(limiter.tryAcquire("dana", 2)).toBe(true);
  });

  it("tracks users separately and treats no limit as unlimited", () => {
    const limiter = new RateLimiter(() => 0);
    expect(limiter.tryAcquire("a", 1)).toBe(true);
    expect(limiter.tryAcquire("b", 1)).toBe(true);
    for (let i = 0; i < 100; i++) expect(limiter.tryAcquire("c", undefined)).toBe(true);
  });
});

describe("argument hashing", () => {
  it("is stable regardless of key order", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
    expect(hashArgs({ sku: "X", delta: 1 }, "k")).toBe(hashArgs({ delta: 1, sku: "X" }, "k"));
  });

  it("changes with the key, so hashes can't be precomputed without it", () => {
    expect(hashArgs({ sku: "CMP-2002" }, "key-1")).not.toBe(hashArgs({ sku: "CMP-2002" }, "key-2"));
  });
});

describe("tool name qualification", () => {
  it("round-trips server and tool", () => {
    expect(splitQualified(qualify("inventory", "adjust_stock"))).toEqual({ server: "inventory", tool: "adjust_stock" });
  });

  it("rejects names without a server prefix", () => {
    expect(splitQualified("adjust_stock")).toBeUndefined();
    expect(splitQualified("__adjust_stock")).toBeUndefined();
    expect(splitQualified("inventory__")).toBeUndefined();
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const dir = mkdtempSync(join(tmpdir(), "gateway-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const load = (content: unknown) => {
  const path = join(dir, "gateway.config.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return loadConfig(path);
};

describe("loadConfig", () => {
  it("fills in defaults and runs 'node' with the gateway's own Node", () => {
    expect(load({ upstreams: { inventory: { command: "node" } } })).toEqual([
      { name: "inventory", command: process.execPath, args: [], env: {}, timeoutMs: 10_000, cwd: dir },
    ]);
  });

  it("resolves script paths against the config file and leaves other arguments alone", () => {
    const absolute = resolve(dir, "abs", "server.js");
    const args = ["--import", "tsx", "src/server.ts", "dist/server.js", absolute, "data.json"];
    const [upstream] = load({ upstreams: { a: { command: "python", args, env: { K: "v" }, timeoutMs: 5 } } });
    expect(upstream).toMatchObject({ command: "python", env: { K: "v" }, timeoutMs: 5 });
    expect(upstream.args).toEqual([
      "--import",
      "tsx",
      join(dir, "src", "server.ts"),
      join(dir, "dist", "server.js"),
      absolute,
      "data.json",
    ]);
  });

  // An underscore would make "<server>__<tool>" ambiguous.
  it.each(["a_b", "a__b", "Inventory", "1st", "", "a b"])("rejects the server name '%s'", (name) => {
    expect(() => load({ upstreams: { [name]: { command: "node" } } })).toThrow();
  });

  it.each([
    ["no upstreams", { upstreams: {} }],
    ["an empty command", { upstreams: { a: { command: "" } } }],
    ["a zero timeout", { upstreams: { a: { command: "node", timeoutMs: 0 } } }],
    ["invalid JSON", "{"],
  ])("rejects %s", (_name, content) => {
    expect(() => load(content)).toThrow();
  });
});

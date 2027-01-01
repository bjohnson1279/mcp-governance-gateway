/** The real inventory server, run in this process over an in-memory connection. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InventoryStore } from "../src/inventory-server/store.js";

const link = vi.hoisted(() => ({ serverSide: undefined as unknown }));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    constructor() {
      // biome-ignore lint/correctness/noConstructorReturn: swaps stdio for the in-memory connection
      return link.serverSide as object;
    }
  },
}));

const client = new Client({ name: "test", version: "0.0.0" });
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  link.serverSide = serverSide;
  await import("../src/inventory-server/index.js");
  await client.connect(clientSide);
});
afterAll(() => client.close());

const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  return { isError: result.isError ?? false, text, json: () => JSON.parse(text) };
};

describe("inventory tools", () => {
  it.each([
    [{ search: "helmet" }, ["BKE-1001", "BKE-1002"]],
    [{ search: " hke-300 " }, ["HKE-3001", "HKE-3002", "HKE-3003"]],
    [{ search: "camping", limit: 2 }, ["CMP-2001", "CMP-2002"]],
    [{ search: "nothing like this" }, []],
  ])("list_products %j", async (args, skus) => {
    const products: { sku: string }[] = (await call("list_products", args)).json();
    expect(products.map((p) => p.sku)).toEqual(skus);
  });

  it("list_products returns everything by default", async () => {
    expect((await call("list_products", {})).json()).toHaveLength(8);
  });

  it.each([
    ["cmp-2002", 3, true],
    ["CMP-2001", 17, false],
    ["HKE-3002", 0, true],
  ])("get_stock_level %s", async (sku, onHand, needsReorder) => {
    expect((await call("get_stock_level", { sku })).json()).toMatchObject({ sku: sku.toUpperCase(), onHand, needsReorder });
  });

  it("get_stock_level asks for a reorder exactly at the reorder point", async () => {
    const product = { ...new InventoryStore().listProducts()[0], onHand: 5, reorderPoint: 5 };
    vi.spyOn(InventoryStore.prototype, "getProduct").mockReturnValueOnce(product);
    expect((await call("get_stock_level", { sku: product.sku })).json()).toMatchObject({ onHand: 5, needsReorder: true });
  });

  it("adjust_stock only previews the change", async () => {
    const before = (await call("get_stock_level", { sku: "CMP-2002" })).json();
    const preview = (await call("adjust_stock", { sku: "CMP-2002", delta: 7, reason: "delivery" })).json();
    expect(preview).toMatchObject({ currentOnHand: 3, projectedOnHand: 10, belowReorderPoint: false, applied: false });
    expect((await call("get_stock_level", { sku: "CMP-2002" })).json()).toEqual(before);
  });

  it("get_supplier_contact returns the product's supplier", async () => {
    expect((await call("get_supplier_contact", { sku: "HKE-3003" })).json()).toMatchObject({ supplierId: "SUP-04" });
  });

  it.each(["get_stock_level", "get_supplier_contact", "adjust_stock"])("%s reports an unknown SKU", async (name) => {
    const result = await call(name, { sku: "NOPE", ...(name === "adjust_stock" && { delta: 1, reason: "test" }) });
    expect(result).toMatchObject({ isError: true, text: "No product found with SKU NOPE." });
  });

  it.each([
    ["list_products", { limit: 51 }],
    ["get_stock_level", {}],
    ["adjust_stock", { sku: "CMP-2002", delta: 1001, reason: "too many" }],
    ["adjust_stock", { sku: "CMP-2002", delta: 1, reason: "" }],
  ])("%s rejects invalid input %j", async (name, args) => {
    expect((await call(name, args)).isError).toBe(true);
  });
});

describe("InventoryStore", () => {
  it("keeps the limit between 1 and 50", () => {
    const store = new InventoryStore();
    expect(store.listProducts(undefined, 0)).toHaveLength(1);
    expect(store.listProducts(undefined, 1000)).toHaveLength(8);
  });
});

#!/usr/bin/env node
/**
 * Inventory MCP server (the "upstream").
 *
 * A plain MCP server with four tools and NO access control of its own.
 * That is deliberate: it stands in for the many third-party or internal MCP
 * servers a company will connect (Deltek, Egnyte, M365...), most of which
 * cannot enforce your company's policy. The gateway in front of it does that.
 *
 * Transport: stdio. The gateway starts this process and talks to it over
 * stdin/stdout. Anything written to stdout that isn't MCP protocol would
 * corrupt the stream, so diagnostics go to stderr only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { InventoryStore } from "./store.js";

const store = new InventoryStore();
const server = new McpServer({ name: "inventory", version: "0.1.0" });

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const notFound = (sku: string) => ({
  content: [{ type: "text" as const, text: `No product found with SKU ${sku}.` }],
  isError: true,
});

server.registerTool(
  "list_products",
  {
    title: "List products",
    description: "List inventory products, optionally filtered by a search term matching name, SKU or category.",
    inputSchema: {
      search: z.string().max(100).optional().describe("Text to match against name, SKU or category"),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum rows to return (1-50, default 50)"),
    },
  },
  async ({ search, limit }) => json(store.listProducts(search, limit)),
);

server.registerTool(
  "get_stock_level",
  {
    title: "Get stock level",
    description: "Get on-hand quantity, reorder point and location for one product by SKU.",
    inputSchema: { sku: z.string().min(1).max(20).describe("Product SKU, for example CMP-2002") },
  },
  async ({ sku }) => {
    const p = store.getProduct(sku);
    if (!p) return notFound(sku);
    return json({
      sku: p.sku,
      name: p.name,
      location: p.location,
      onHand: p.onHand,
      reorderPoint: p.reorderPoint,
      needsReorder: p.onHand <= p.reorderPoint,
    });
  },
);

server.registerTool(
  "adjust_stock",
  {
    title: "Adjust stock (dry run)",
    description:
      "Preview a stock adjustment for a SKU. This proof of concept never changes data; it returns the projected result.",
    inputSchema: {
      sku: z.string().min(1).max(20),
      delta: z.number().int().min(-1000).max(1000).describe("Units to add (positive) or remove (negative)"),
      reason: z.string().min(3).max(200).describe("Why the adjustment is being made"),
    },
  },
  async ({ sku, delta }) => {
    const preview = store.previewAdjustment(sku, delta);
    return preview ? json(preview) : notFound(sku);
  },
);

server.registerTool(
  "get_supplier_contact",
  {
    title: "Get supplier contact",
    description: "Get the supplier company, contact person, email, phone and payment terms for a product's supplier.",
    inputSchema: { sku: z.string().min(1).max(20) },
  },
  async ({ sku }) => {
    const supplier = store.getSupplierForProduct(sku);
    return supplier ? json(supplier) : notFound(sku);
  },
);

await server.connect(new StdioServerTransport());
console.error("[inventory] MCP server running on stdio");

/**
 * InventoryStore: the data layer behind the inventory MCP server.
 *
 * The proof of concept reads two JSON files so it runs anywhere with no
 * database. To point it at a real database (for example the PHP DDD inventory
 * app's MySQL schema), implement the same four methods with a read-only DB
 * user and parameterized queries. Nothing else in the project changes.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Product {
  sku: string;
  name: string;
  category: string;
  location: string;
  onHand: number;
  reorderPoint: number;
  supplierId: string;
}

export interface Supplier {
  supplierId: string;
  company: string;
  contact: string;
  email: string;
  phone: string;
  paymentTerms: string;
}

export interface StockAdjustmentPreview {
  sku: string;
  name: string;
  currentOnHand: number;
  delta: number;
  projectedOnHand: number;
  belowReorderPoint: boolean;
  applied: false;
  note: string;
}

const here = dirname(fileURLToPath(import.meta.url));
// src/inventory-server -> ../../data, and dist/inventory-server -> ../../data
const defaultDataDir = join(here, "..", "..", "data");

export class InventoryStore {
  private readonly products: Product[];
  private readonly suppliers: Supplier[];

  constructor(dataDir: string = process.env.INVENTORY_DATA_DIR ?? defaultDataDir) {
    this.products = JSON.parse(readFileSync(join(dataDir, "products.json"), "utf8"));
    this.suppliers = JSON.parse(readFileSync(join(dataDir, "suppliers.json"), "utf8"));
  }

  listProducts(search?: string, limit = 50): Product[] {
    const term = search?.trim().toLowerCase();
    const matches = term
      ? this.products.filter(
          (p) =>
            p.name.toLowerCase().includes(term) ||
            p.sku.toLowerCase().includes(term) ||
            p.category.toLowerCase().includes(term),
        )
      : this.products;
    return matches.slice(0, Math.min(Math.max(limit, 1), 50));
  }

  getProduct(sku: string): Product | undefined {
    return this.products.find((p) => p.sku.toUpperCase() === sku.trim().toUpperCase());
  }

  /** Dry run only: reports what an adjustment would do and never changes data. */
  previewAdjustment(sku: string, delta: number): StockAdjustmentPreview | undefined {
    const product = this.getProduct(sku);
    if (!product) return undefined;
    const projected = product.onHand + delta;
    return {
      sku: product.sku,
      name: product.name,
      currentOnHand: product.onHand,
      delta,
      projectedOnHand: projected,
      belowReorderPoint: projected < product.reorderPoint,
      applied: false,
      note: "Dry run: no data was changed.",
    };
  }

  getSupplierForProduct(sku: string): Supplier | undefined {
    const product = this.getProduct(sku);
    if (!product) return undefined;
    return this.suppliers.find((s) => s.supplierId === product.supplierId);
  }
}

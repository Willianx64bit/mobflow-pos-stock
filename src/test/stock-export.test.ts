import { describe, expect, it, vi } from "vitest";
import type { Product, StockCatalogPage } from "@/lib/store";
import { collectStockCatalogSnapshot } from "@/lib/stock-export";

const snapshotAt = "2026-11-30T10:00:00.000Z";
function product(index: number): Product {
  return {
    id: "p" + String(index).padStart(5, "0"),
    code: String(index).padStart(6, "0"),
    name: "Produto " + String(index).padStart(5, "0"),
    price: 1,
    stock: 0,
    minStock: 0,
    category: "Geral",
    unit: "un",
  };
}

describe("stock export snapshot collector", () => {
  it("collects all 30,010 products in 61 pages and verifies the final count", async () => {
    const products = Array.from({ length: 30010 }, (_, index) => product(index));
    const loadPage = vi.fn(async (_query: string, cursor: string | null, _filter: "negative" | null, snapshot: string, cursorName: string | null): Promise<StockCatalogPage> => {
      const start = cursor ? Number(cursor.slice(1)) + 1 : 0;
      if (cursor) expect(cursorName).toBe(products[start - 1]?.name);
      expect(snapshot).toBe(start === 0 ? "begin" : snapshotAt);
      const pageProducts = products.slice(start, start + 500);
      const hasMore = start + pageProducts.length < products.length;
      return {
        products: pageProducts,
        nextCursor: hasMore ? pageProducts[pageProducts.length - 1]!.id : null,
        hasMore,
        snapshotAt,
        ...(start === 0 ? { total: products.length } : {}),
      };
    });
    const onProgress = vi.fn();
    const verify = vi.fn(async (snapshot: string, query: string, filter: "negative" | null) => {
      expect(snapshot).toBe(snapshotAt);
      expect(query).toBe("");
      expect(filter).toBeNull();
      return products.length;
    });

    const result = await collectStockCatalogSnapshot("", null, loadPage, verify, onProgress);

    expect(result).toHaveLength(30010);
    expect(new Set(result.map((item) => item.id)).size).toBe(30010);
    expect(loadPage).toHaveBeenCalledTimes(61);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenLastCalledWith({ loaded: 30010, total: 30010, stage: "verifying" });
  });

  it("stops if a page claims to have more records but is short", async () => {
    const loadPage = vi.fn(async (): Promise<StockCatalogPage> => ({
      products: [product(0)],
      nextCursor: "p00000",
      hasMore: true,
      total: 2,
      snapshotAt,
    }));
    await expect(collectStockCatalogSnapshot("", null, loadPage, vi.fn())).rejects.toThrow(/página incompleta/i);
    expect(loadPage).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate product IDs instead of exporting repeated rows", async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => product(index));
    firstPage[499] = firstPage[0]!;
    const loadPage = vi.fn(async (): Promise<StockCatalogPage> => ({
      products: firstPage,
      nextCursor: firstPage[499]!.id,
      hasMore: true,
      total: 501,
      snapshotAt,
    }));
    await expect(collectStockCatalogSnapshot("", null, loadPage, vi.fn())).rejects.toThrow(/repetido/i);
  });

  it("rejects an export when the collected count differs from the server total", async () => {
    const loadPage = vi.fn(async (): Promise<StockCatalogPage> => ({
      products: [product(0)],
      nextCursor: null,
      hasMore: false,
      total: 2,
      snapshotAt,
    }));
    await expect(collectStockCatalogSnapshot("", null, loadPage, vi.fn())).rejects.toThrow(/1 de 2 produtos/i);
  });

  it("rejects an export if the catalog changed before final verification", async () => {
    const loadPage = vi.fn(async (): Promise<StockCatalogPage> => ({
      products: [product(0)],
      nextCursor: null,
      hasMore: false,
      total: 1,
      snapshotAt,
    }));
    await expect(collectStockCatalogSnapshot("", null, loadPage, async () => 0)).rejects.toThrow(/estoque foi alterado/i);
  });
});

import { describe, expect, it, vi } from "vitest";
import { loadVerifiedStockExport } from "@/lib/stock-export";

const snapshotAt = "2026-11-30T12:00:00.000Z";
const makeProduct = (id: number) => ({
  id: String(id), code: String(id).padStart(6, "0"), name: "Produto " + id,
  ref: "REF-" + id, unit: "un", price: 10, cost: 5, stock: 20,
  minStock: 2, category: "Teste", active: true, version: 1, barcodes: [],
});
function response(body: Record<string, unknown>) {
  return { ok: true, json: async () => body } as Response;
}

describe("loadVerifiedStockExport", () => {
  it("loads 30,010 products in 61 pages and verifies the snapshot", async () => {
    const all = Array.from({ length: 30010 }, (_, index) => makeProduct(index + 1));
    let pageNumber = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://mobflow.test");
      if (url.searchParams.get("verify") === "true") return response({ ok: true, snapshotAt, verifiedTotal: all.length });
      const offset = pageNumber * 500;
      const products = all.slice(offset, offset + 500);
      const hasMore = offset + products.length < all.length;
      const result = response({ ok: true, products, nextCursor: hasMore ? "cursor-" + (pageNumber + 1) : null, hasMore, snapshotAt, ...(pageNumber === 0 ? { total: all.length } : {}) });
      pageNumber += 1;
      return result;
    });
    const progress = vi.fn();
    const products = await loadVerifiedStockExport(progress, fetcher as typeof fetch);
    expect(products).toHaveLength(30010);
    expect(new Set(products.map((item) => item.id)).size).toBe(30010);
    expect(pageNumber).toBe(61);
    expect(fetcher).toHaveBeenCalledTimes(62);
    expect(progress).toHaveBeenCalledWith({ loaded: 30010, total: 30010, stage: "verifying" });
  });

  it("stops when a duplicate product is returned", async () => {
    let call = 0;
    const fetcher = vi.fn(async () => {
      call += 1;
      if (call === 1) return response({ ok: true, products: Array.from({ length: 500 }, (_, i) => makeProduct(i + 1)), nextCursor: "cursor-1", hasMore: true, snapshotAt, total: 501 });
      return response({ ok: true, products: [makeProduct(1)], nextCursor: null, hasMore: false, snapshotAt });
    });
    await expect(loadVerifiedStockExport(undefined, fetcher as typeof fetch)).rejects.toThrow(/duplicado/i);
  });

  it("rejects a catalog whose received count differs from the expected total", async () => {
    const fetcher = vi.fn(async () => response({ ok: true, products: Array.from({ length: 500 }, (_, i) => makeProduct(i + 1)), nextCursor: null, hasMore: false, snapshotAt, total: 501 }));
    await expect(loadVerifiedStockExport(undefined, fetcher as typeof fetch)).rejects.toThrow(/500 de 501/);
  });

  it("stops when the API repeats a pagination cursor", async () => {
    let call = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://mobflow.test");
      if (url.searchParams.get("verify") === "true") return response({ ok: true, verifiedTotal: 1001 });
      call += 1;
      const start = (call - 1) * 500;
      const products = Array.from({ length: Math.min(500, 1001 - start) }, (_, i) => makeProduct(start + i + 1));
      return response({ ok: true, products, nextCursor: call < 3 ? "same" : null, hasMore: call < 3, snapshotAt, ...(call === 1 ? { total: 1001 } : {}) });
    });
    await expect(loadVerifiedStockExport(undefined, fetcher as typeof fetch)).rejects.toThrow(/cursor/i);
  });

  it("cancels if the final snapshot count changed", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://mobflow.test");
      if (url.searchParams.get("verify") === "true") return response({ ok: true, verifiedTotal: 2 });
      return response({ ok: true, products: [makeProduct(1)], nextCursor: null, hasMore: false, total: 1, snapshotAt });
    });
    await expect(loadVerifiedStockExport(undefined, fetcher as typeof fetch)).rejects.toThrow(/alterado durante a exportação/i);
  });

  it("cancels if the snapshot token changes between pages", async () => {
    let call = 0;
    const fetcher = vi.fn(async () => {
      call += 1;
      return response({ ok: true, products: Array.from({ length: 500 }, (_, i) => makeProduct((call - 1) * 500 + i + 1)), nextCursor: "next-" + call, hasMore: true, snapshotAt: call === 1 ? snapshotAt : "2026-12-01T12:00:00.000Z", ...(call === 1 ? { total: 1000 } : {}) });
    });
    await expect(loadVerifiedStockExport(undefined, fetcher as typeof fetch)).rejects.toThrow(/fotografia do catálogo mudou/i);
  });
});

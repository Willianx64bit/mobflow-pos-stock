import { describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/store";
import { collectStockCatalogSnapshot } from "@/lib/stock-export";

const snapshotAt = "2026-11-30T12:00:00.000Z";
const product = (id: number): Product => ({
  id: String(id),
  code: String(id).padStart(6, "0"),
  barcodes: [],
  name: "Produto " + id,
  price: 10,
  cost: 5,
  stock: 20,
  minStock: 2,
  category: "Teste",
  unit: "un",
});

describe("collectStockCatalogSnapshot", () => {
  it("carrega 30.010 produtos em 61 páginas e valida o total final", async () => {
    const all = Array.from({ length: 30010 }, (_, index) => product(index + 1));
    const loadPage = vi.fn(async (cursor: string | null, token: string) => {
      const start = cursor ? Number(cursor) : 0;
      const pageProducts = all.slice(start, start + 500);
      return {
        products: pageProducts,
        nextCursor: pageProducts.length ? pageProducts[pageProducts.length - 1]!.id : null,
        hasMore: start + pageProducts.length < all.length,
        ...(token === "begin" ? { total: all.length } : {}),
        snapshotAt,
      };
    });
    const verify = vi.fn(async () => all.length);
    const progress = vi.fn();

    const result = await collectStockCatalogSnapshot(loadPage, verify, progress);

    expect(result).toHaveLength(30010);
    expect(new Set(result.map((item) => item.id)).size).toBe(30010);
    expect(loadPage).toHaveBeenCalledTimes(61);
    expect(verify).toHaveBeenCalledWith(snapshotAt);
    expect(progress).toHaveBeenCalledWith({ loaded: 30010, total: 30010, stage: "verifying" });
  });

  it("interrompe quando encontra produto duplicado", async () => {
    let call = 0;
    const loadPage = async () => {
      call += 1;
      const products = call === 1
        ? Array.from({ length: 500 }, (_, index) => product(index + 1))
        : [product(1)];
      return {
        products,
        nextCursor: call === 1 ? "500" : null,
        hasMore: call === 1,
        ...(call === 1 ? { total: 501 } : {}),
        snapshotAt,
      };
    };
    await expect(collectStockCatalogSnapshot(loadPage, async () => 501)).rejects.toThrow(/repetido/i);
  });

  it("não libera arquivo quando a quantidade recebida difere do total", async () => {
    const loadPage = async () => ({
      products: Array.from({ length: 499 }, (_, index) => product(index + 1)),
      nextCursor: null,
      hasMore: false,
      total: 500,
      snapshotAt,
    });
    await expect(collectStockCatalogSnapshot(loadPage, async () => 500)).rejects.toThrow(/499 de 500/);
  });

  it("cancela quando a conferência final detecta divergência", async () => {
    const loadPage = async () => ({
      products: [product(1)],
      nextCursor: null,
      hasMore: false,
      total: 1,
      snapshotAt,
    });
    await expect(collectStockCatalogSnapshot(loadPage, async () => 2)).rejects.toThrow(/alterado durante a exportação/i);
  });
});

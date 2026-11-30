import type { Product, StockCatalogPage } from "@/lib/store";

export type StockExportFilter = "negative" | null;
export type StockExportProgress = { loaded: number; total: number; stage: "counting" | "loading" | "verifying" | "generating" };
export type StockExportPageLoader = (
  query: string,
  cursor: string | null,
  stockFilter: StockExportFilter,
  snapshotAt: string,
  cursorName: string | null,
) => Promise<StockCatalogPage>;
export type StockExportSnapshotVerifier = (
  snapshotAt: string,
  query: string,
  stockFilter: StockExportFilter,
) => Promise<number>;

const PAGE_SIZE = 500;

export async function collectStockCatalogSnapshot(
  query: string,
  stockFilter: StockExportFilter,
  loadPage: StockExportPageLoader,
  verifySnapshot: StockExportSnapshotVerifier,
  onProgress?: (progress: StockExportProgress) => void,
): Promise<Product[]> {
  const collected: Product[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let cursorName: string | null = null;
  let snapshotAt = "begin";
  let expectedTotal: number | null = null;

  while (true) {
    const page = await loadPage(query, cursor, stockFilter, snapshotAt, cursorName);
    if (!page.snapshotAt || (snapshotAt !== "begin" && page.snapshotAt !== snapshotAt)) {
      throw new Error("A fotografia do catálogo mudou durante a exportação. Tente novamente.");
    }
    if (snapshotAt === "begin") {
      if (!Number.isSafeInteger(page.total) || (page.total ?? -1) < 0) {
        throw new Error("A Neon não informou uma quantidade válida de produtos.");
      }
      expectedTotal = page.total!;
    }
    snapshotAt = page.snapshotAt;

    if (page.products.length > PAGE_SIZE || page.hasMore && page.products.length !== PAGE_SIZE) {
      throw new Error("A paginação retornou uma página incompleta ou inválida. Nenhum arquivo foi gerado.");
    }
    for (const product of page.products) {
      if (!product.id || seenIds.has(product.id)) {
        throw new Error("A exportação encontrou um produto repetido ou sem identificação. Nenhum arquivo foi gerado.");
      }
      seenIds.add(product.id);
      collected.push(product);
    }
    onProgress?.({ loaded: collected.length, total: expectedTotal ?? 0, stage: "loading" });
    if (expectedTotal !== null && collected.length > expectedTotal) {
      throw new Error("A quantidade recebida ultrapassou o total informado pela Neon. Exportação cancelada.");
    }
    if (!page.hasMore) break;

    const lastProduct = page.products[page.products.length - 1];
    if (!page.nextCursor || !lastProduct || lastProduct.id !== page.nextCursor) {
      throw new Error("A Neon retornou um cursor inválido. Nenhum arquivo foi gerado.");
    }
    const cursorKey = lastProduct.name + "\u0000" + lastProduct.id;
    if (seenCursors.has(cursorKey)) {
      throw new Error("A paginação repetiu um cursor. Exportação interrompida para evitar um loop infinito.");
    }
    seenCursors.add(cursorKey);
    cursor = page.nextCursor;
    cursorName = lastProduct.name;
  }

  if (expectedTotal === null || collected.length !== expectedTotal) {
    throw new Error(
      "A exportação recebeu " + collected.length.toLocaleString("pt-BR") + " de " +
      (expectedTotal ?? 0).toLocaleString("pt-BR") +
      " produtos. O arquivo não foi concluído para evitar dados incompletos.",
    );
  }
  onProgress?.({ loaded: collected.length, total: expectedTotal, stage: "verifying" });
  const verifiedTotal = await verifySnapshot(snapshotAt, query, stockFilter);
  if (verifiedTotal !== expectedTotal) {
    throw new Error("O estoque foi alterado durante a exportação. Por segurança, atualize a consulta e tente novamente.");
  }
  return collected;
}

import type { Product } from "@/lib/store";

export type StockExportFilter = "negative" | null;
export type StockExportProgress = {
  loaded: number;
  total: number;
  stage: "counting" | "loading" | "verifying" | "generating";
};
type StockCatalogPage = {
  products: Product[];
  nextCursor: string | null;
  hasMore: boolean;
  total?: number;
  snapshotAt?: string;
};
type PageLoader = (
  cursor: string | null,
  snapshotAt: string,
  cursorName: string | null,
) => Promise<StockCatalogPage>;

const PAGE_SIZE = 500;

export async function collectStockCatalogSnapshot(
  loadPage: PageLoader,
  verifySnapshot: (snapshotAt: string) => Promise<number>,
  onProgress?: (progress: StockExportProgress) => void,
): Promise<Product[]> {
  const collected: Product[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let cursorName: string | null = null;
  let snapshotAt = "begin";
  let expectedTotal: number | null = null;

  onProgress?.({ loaded: 0, total: 0, stage: "counting" });
  while (true) {
    const page = await loadPage(cursor, snapshotAt, cursorName);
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

    if (page.products.length > PAGE_SIZE || (page.hasMore && page.products.length !== PAGE_SIZE)) {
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
    const cursorKey = lastProduct.name + "\\u0000" + lastProduct.id;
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
  const verifiedTotal = await verifySnapshot(snapshotAt);
  if (verifiedTotal !== expectedTotal) {
    throw new Error("O estoque foi alterado durante a exportação. Por segurança, atualize a consulta e tente novamente.");
  }
  return collected;
}

export async function loadOnlineStockSnapshot(
  onProgress?: (progress: StockExportProgress) => void,
): Promise<Product[]> {
  const loadPage: PageLoader = async (cursor, snapshotAt, cursorName) => {
    const params = new URLSearchParams({ active: "all", limit: String(PAGE_SIZE), snapshot: snapshotAt });
    if (cursor) params.set("cursor", cursor);
    if (cursorName !== null) params.set("cursorName", cursorName);
    const response = await fetch("/api/mobflow/products?" + params.toString(), { credentials: "same-origin" });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || !Array.isArray(body["products"])) {
      throw new Error(String(body["error"] ?? "Não foi possível consultar o catálogo na Neon."));
    }
    const products = (body["products"] as Array<Record<string, unknown>>).map((raw): Product => ({
      id: String(raw["id"] ?? ""),
      version: Number(raw["version"] ?? 1),
      code: String(raw["code"] ?? ""),
      barcodes: Array.isArray(raw["barcodes"]) ? raw["barcodes"].map(String) : [],
      ref: typeof raw["ref"] === "string" ? raw["ref"] : undefined,
      name: String(raw["name"] ?? ""),
      price: Number(raw["price"] ?? 0),
      cost: Number(raw["cost"] ?? 0),
      stock: Number(raw["stock"] ?? 0),
      minStock: Number(raw["minStock"] ?? 0),
      category: String(raw["category"] ?? ""),
      unit: raw["unit"] === "kg" ? "kg" : "un",
      active: raw["active"] !== false,
      photoObjectKey: typeof raw["photoObjectKey"] === "string" ? raw["photoObjectKey"] : undefined,
    }));
    return {
      products,
      nextCursor: typeof body["nextCursor"] === "string" ? body["nextCursor"] : null,
      hasMore: body["hasMore"] === true,
      total: body["total"] === undefined ? undefined : Number(body["total"]),
      snapshotAt: typeof body["snapshotAt"] === "string" ? body["snapshotAt"] : undefined,
    };
  };
  const verifySnapshot = async (snapshotAt: string) => {
    const params = new URLSearchParams({ active: "all", snapshot: snapshotAt, verify: "true" });
    const response = await fetch("/api/mobflow/products?" + params.toString(), { credentials: "same-origin" });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    const total = Number(body["verifiedTotal"]);
    if (!response.ok || !Number.isSafeInteger(total) || total < 0) {
      throw new Error(String(body["error"] ?? "Não foi possível validar a integridade do catálogo."));
    }
    return total;
  };
  return collectStockCatalogSnapshot(loadPage, verifySnapshot, onProgress);
}

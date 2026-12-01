import type { Product } from "@/lib/store";

export type StockExportProgress = {
  loaded: number;
  total: number;
  stage: "counting" | "loading" | "verifying" | "generating";
};

type ExportPage = {
  products: Product[];
  nextCursor: string | null;
  hasMore: boolean;
  total?: number;
  snapshotAt: string;
};

export async function loadVerifiedStockExport(
  onProgress?: (progress: StockExportProgress) => void,
  fetcher: typeof fetch = fetch,
): Promise<Product[]> {
  const pageSize = 500;
  const collected: Product[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let snapshotAt = "begin";
  let expectedTotal: number | null = null;

  onProgress?.({ loaded: 0, total: 0, stage: "counting" });
  while (true) {
    const params = new URLSearchParams({
      export: "snapshot",
      limit: String(pageSize),
      snapshot: snapshotAt,
    });
    if (cursor) params.set("cursor", cursor);
    const response = await fetcher("/api/mobflow/products?" + params.toString(), {
      credentials: "same-origin",
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || !Array.isArray(body["products"])) {
      throw new Error(String(body["error"] ?? "Não foi possível consultar o catálogo na Neon."));
    }
    if (typeof body["snapshotAt"] !== "string" || !body["snapshotAt"]) {
      throw new Error("A Neon não confirmou a fotografia do catálogo.");
    }
    if (snapshotAt === "begin") {
      const total = Number(body["total"]);
      if (!Number.isSafeInteger(total) || total < 0) {
        throw new Error("A Neon não informou uma quantidade válida de produtos.");
      }
      expectedTotal = total;
    } else if (body["snapshotAt"] !== snapshotAt) {
      throw new Error("A fotografia do catálogo mudou durante a exportação. Tente novamente.");
    }
    snapshotAt = body["snapshotAt"];

    const page = body["products"] as Array<Record<string, unknown>>;
    const hasMore = body["hasMore"] === true;
    if (page.length > pageSize || (hasMore && page.length !== pageSize)) {
      throw new Error("A paginação retornou uma página incompleta ou inválida. Exportação cancelada.");
    }
    for (const raw of page) {
      const id = String(raw["id"] ?? "");
      if (!id || ids.has(id)) {
        throw new Error("A exportação encontrou um produto duplicado ou sem identificação. Nenhum arquivo foi gerado.");
      }
      ids.add(id);
      collected.push({
        id,
        version: Number(raw["version"] ?? 1),
        active: raw["active"] !== false,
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
        photoObjectKey: typeof raw["photoObjectKey"] === "string" ? raw["photoObjectKey"] : undefined,
      });
    }
    onProgress?.({ loaded: collected.length, total: expectedTotal ?? 0, stage: "loading" });
    if (expectedTotal !== null && collected.length > expectedTotal) {
      throw new Error("A quantidade recebida ultrapassou o total informado pela Neon. Exportação cancelada.");
    }
    if (!hasMore) break;
    const nextCursor = typeof body["nextCursor"] === "string" ? body["nextCursor"] : "";
    if (!nextCursor || cursors.has(nextCursor)) {
      throw new Error("A paginação repetiu ou retornou um cursor inválido. Exportação interrompida.");
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (expectedTotal === null || collected.length !== expectedTotal) {
    throw new Error(
      "A exportação recebeu " + collected.length.toLocaleString("pt-BR") + " de " +
      (expectedTotal ?? 0).toLocaleString("pt-BR") +
      " produtos. O arquivo não foi concluído para evitar dados incompletos.",
    );
  }

  onProgress?.({ loaded: collected.length, total: expectedTotal, stage: "verifying" });
  const verifyParams = new URLSearchParams({
    export: "snapshot",
    snapshot: snapshotAt,
    verify: "true",
  });
  const verifyResponse = await fetcher("/api/mobflow/products?" + verifyParams.toString(), {
    credentials: "same-origin",
  });
  const verifyBody = await verifyResponse.json().catch(() => ({})) as Record<string, unknown>;
  const verifiedTotal = Number(verifyBody["verifiedTotal"]);
  if (!verifyResponse.ok || !Number.isSafeInteger(verifiedTotal) || verifiedTotal !== expectedTotal) {
    throw new Error(String(
      verifyBody["error"] ??
      "O catálogo foi alterado durante a exportação. Atualize os dados e tente novamente.",
    ));
  }
  return collected;
}

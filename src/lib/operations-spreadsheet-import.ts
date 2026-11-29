import * as XLSX from "xlsx";
import type { Product } from "@/lib/store";

type ImportProduct = Product;
type ImportRow = { productId: string; quantity: number; product: ImportProduct };

async function lookupProductsByCodes(codes: string[]): Promise<ImportProduct[]> {
  if (!codes.length) return [];
  const batches: string[][] = [];
  for (let index = 0; index < codes.length; index += 100) batches.push(codes.slice(index, index + 100));
  const results: ImportProduct[] = [];
  for (let index = 0; index < batches.length; index += 4) {
    const pages = await Promise.all(batches.slice(index, index + 4).map(async (batch) => {
      const params = new URLSearchParams({ limit: "100", codes: JSON.stringify(batch) });
      const response = await fetch("/api/mobflow/products?" + params.toString(), { cache: "no-store", credentials: "include" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body?.ok !== true || !Array.isArray(body?.products)) {
        throw new Error(String(body?.error ?? "Não foi possível localizar os códigos da planilha no Neon."));
      }
      return body.products as ImportProduct[];
    }));
    results.push(...pages.flat());
  }
  return results;
}

export async function ensureOnlineOperationsImport(): Promise<void> {
  try {
    const response = await fetch("/api/mobflow/session-context", {
      method: "GET",
      cache: "no-store",
      credentials: "include",
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.ok !== true || typeof body?.accountId !== "string" || !body.accountId) {
      throw new Error("A conexão com o MobFlow/Neon não foi confirmada. Conecte-se à internet e tente novamente.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("conexão com o MobFlow/Neon")) throw error;
    throw new Error("Importação disponível somente online. Conecte-se à internet e tente novamente.");
  }
}

export async function parseOperationsSpreadsheet(
  file: File,
  products: Product[],
  existingProductIds: string[],
  mode: "somar" | "definir" = "somar",
): Promise<ImportRow[]> {
  const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", raw: false });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error("A planilha está vazia.");
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) throw new Error("A primeira aba da planilha não pôde ser lida.");
  const rows = XLSX.utils.sheet_to_json<unknown[]>(worksheet, { header: 1, defval: "", raw: false });
  if (!rows.length) throw new Error("A planilha está vazia.");

  const safeRows = rows.map((row) => Array.isArray(row) ? row : []);
  const normalize = (value: unknown) => String(value ?? "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase();
  const headerIndex = safeRows.findIndex((row) => {
    const headers = row.map(normalize);
    return headers.includes("codigo") && headers.includes("quantidade");
  });
  if (headerIndex < 0) throw new Error("Cabeçalho não encontrado. Use as colunas CÓDIGO e QUANTIDADE.");
  const headers = safeRows[headerIndex] ?? [];
  const codeColumn = headers.map(normalize).indexOf("codigo");
  const quantityColumn = headers.map(normalize).indexOf("quantidade");
  const dataRows = safeRows.slice(headerIndex + 1);
  const fileCodes = Array.from(new Set(dataRows
    .map((row) => String(row[codeColumn] ?? "").trim())
    .filter(Boolean)));
  if (fileCodes.length > 10000) throw new Error("A planilha ultrapassa o limite de 10.000 códigos por importação.");

  const onlineProducts = await lookupProductsByCodes(fileCodes);
  const byCode = new Map([...products, ...onlineProducts].map((product) => [String(product.code ?? "").trim(), product]));
  const seen = new Set<string>();
  const existing = new Set(existingProductIds);
  const parsed: ImportRow[] = [];
  const issues: string[] = [];

  for (let offset = 0; offset < dataRows.length; offset++) {
    const row = dataRows[offset] ?? [];
    const code = String(row[codeColumn] ?? "").trim();
    const rawQuantity = String(row[quantityColumn] ?? "").trim();
    // Ignore completely blank rows, including preformatted rows in the template.
    if (!code && !rawQuantity) continue;
    const rowNumber = headerIndex + offset + 2;
    if (!code || !rawQuantity) { issues.push(`linha ${rowNumber}: código e quantidade são obrigatórios`); continue; }
    if (seen.has(code)) { issues.push(`linha ${rowNumber}: código repetido (${code})`); continue; }
    seen.add(code);
    const product = byCode.get(code);
    if (!product) { issues.push(`linha ${rowNumber}: código não encontrado (${code})`); continue; }
    if (existing.has(product.id)) { issues.push(`linha ${rowNumber}: produto já está no lote (${code})`); continue; }
    const quantity = Number(rawQuantity.replace(/\s/g, "").replace(",", "."));
    if (!Number.isFinite(quantity) || quantity < 0 || (mode !== "definir" && quantity === 0)) {
      issues.push(`linha ${rowNumber}: quantidade inválida (${rawQuantity})`); continue;
    }
    if (product.unit !== "kg" && !Number.isInteger(quantity)) {
      issues.push(`linha ${rowNumber}: quantidade deve ser inteira para o produto (${code})`); continue;
    }
    parsed.push({ productId: product.id, quantity, product });
  }
  if (issues.length) {
    const preview = issues.slice(0, 8).join("; ");
    throw new Error(`A planilha contém ${issues.length} problema(s): ${preview}${issues.length > 8 ? "; ..." : ""}`);
  }
  if (!parsed.length) throw new Error("Nenhum produto válido foi encontrado na planilha.");
  return parsed;
}

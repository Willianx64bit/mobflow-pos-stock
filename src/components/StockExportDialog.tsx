import { useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { isOfflineMode, type Product } from "@/lib/store";
import { loadOnlineStockSnapshot, type StockExportProgress } from "@/lib/stock-export";

type ExportField = "alternateCode" | "ref" | "barcode" | "description" | "quantity" | "cost" | "price";
type QuantityMode = "any" | "greater" | "less" | "equal" | "negative";
const PAGE_SIZE = 50;

const allFields: ExportField[] = ["alternateCode", "ref", "barcode", "description", "quantity", "cost", "price"];
const fieldLabels: Record<ExportField, string> = {
  alternateCode: "Código alternativo",
  ref: "REF",
  barcode: "Código de barras",
  description: "Descrição",
  quantity: "Quantidade",
  cost: "Preço custo",
  price: "Preço venda",
};

export function buildStockExportRows(products: Product[], selected: ExportField[]) {
  const columns = selected.map((field) => fieldLabels[field]);
  const rows = products.map((product) => selected.map((field) => {
    switch (field) {
      case "alternateCode": return (product.barcodes ?? []).join(", ");
      case "ref": return product.ref ?? "";
      case "barcode": return product.code ?? "";
      case "description": return product.name;
      case "quantity": return product.stock;
      case "cost": return product.cost ?? 0;
      case "price": return product.price;
    }
  }));
  return { columns, rows };
}

async function createAndDownloadStockWorkbook(products: Product[], selected: ExportField[], onProgress: (loaded: number, total: number) => void) {
  if (!selected.length) throw new Error("Selecione ao menos uma coluna para exportar.");
  const columns = selected.map((field) => fieldLabels[field]);
  const sheet = XLSX.utils.aoa_to_sheet([columns]);
  const chunkSize = 1000;
  for (let offset = 0; offset < products.length; offset += chunkSize) {
    const chunk = products.slice(offset, offset + chunkSize);
    const { rows } = buildStockExportRows(chunk, selected);
    XLSX.utils.sheet_add_aoa(sheet, rows, { origin: -1 });
    onProgress(Math.min(offset + chunk.length, products.length), products.length);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  sheet["!cols"] = columns.map((column) => ({ wch: Math.max(16, column.length + 3) }));
  selected.forEach((field, columnIndex) => {
    if (field === "barcode" || field === "alternateCode" || field === "ref") {
      for (let rowIndex = 2; rowIndex <= products.length + 1; rowIndex++) {
        const address = XLSX.utils.encode_cell({ r: rowIndex - 1, c: columnIndex });
        const cell = sheet[address];
        if (cell) { cell.t = "s"; cell.z = "@"; cell.v = String(cell.v ?? ""); }
      }
    }
  });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Estoque");
  XLSX.writeFile(workbook, "mobflow-exportacao-estoque.xlsx");
}

export function StockExportDialog({ products, onClose }: { products: Product[]; onClose: () => void }) {
  const [selectedFields, setSelectedFields] = useState<ExportField[]>(["barcode", "description", "quantity"]);
  const [selectedProducts, setSelectedProducts] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [quantityMode, setQuantityMode] = useState<QuantityMode>("any");
  const [quantityValue, setQuantityValue] = useState("0");
  const [currentPage, setCurrentPage] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<StockExportProgress | null>(null);
  const [exportError, setExportError] = useState("");

  const hasSearch = search.trim().length > 0 || quantityMode !== "any";
  const filteredProducts = useMemo(() => {
    const term = search.trim().toLocaleLowerCase("pt-BR");
    const target = Number(quantityValue);
    if (!term && quantityMode === "any") return [];
    return products.filter((product) => {
      const matchesSearch = !term || [product.name, product.code, product.ref ?? "", ...(product.barcodes ?? [])]
        .some((value) => String(value).toLocaleLowerCase("pt-BR").includes(term));
      if (!matchesSearch) return false;
      switch (quantityMode) {
        case "greater": return Number.isFinite(target) && product.stock > target;
        case "less": return Number.isFinite(target) && product.stock < target;
        case "equal": return Number.isFinite(target) && product.stock === target;
        case "negative": return product.stock < 0;
        default: return true;
      }
    });
  }, [products, search, quantityMode, quantityValue]);

  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const visibleProducts = filteredProducts.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const allFieldsSelected = selectedFields.length === allFields.length;
  const allVisibleProductsSelected = visibleProducts.length > 0 && visibleProducts.every((product) => selectedProducts.includes(product.id));
  const exportProducts = products.filter((product) => selectedProducts.includes(product.id));

  const toggleField = (field: ExportField) => setSelectedFields((current) =>
    current.includes(field) ? current.filter((item) => item !== field) : [...current, field]
  );
  const toggleVisibleProducts = () => setSelectedProducts((current) => {
    if (allVisibleProductsSelected) {
      const visibleIds = new Set(visibleProducts.map((product) => product.id));
      return current.filter((id) => !visibleIds.has(id));
    }
    return Array.from(new Set([...current, ...visibleProducts.map((product) => product.id)]));
  });

  const exportAllProducts = async () => {
    const offline = isOfflineMode();
    if (exporting || (!products.length && offline) || !selectedFields.length) return;
    setExporting(true);
    setExportError("");
    setExportProgress({ loaded: 0, total: 0, stage: offline ? "generating" : "counting" });
    try {
      // Online: exporta a fotografia íntegra da Neon, sem preencher o estado visual.
      // Offline: mantém a cópia local verificada que sustenta o funcionamento do EXE.
      const catalog = offline
        ? products
        : await loadOnlineStockSnapshot((progress) => setExportProgress(progress));
      if (!catalog.length) throw new Error("Nenhum produto encontrado para exportar.");
      setExportProgress({ loaded: 0, total: catalog.length, stage: "generating" });
      await createAndDownloadStockWorkbook(catalog, selectedFields, (loaded, total) => {
        setExportProgress({ loaded, total, stage: "generating" });
      });
      onClose();
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Não foi possível exportar todos os produtos.");
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  };

  const download = async () => {
    if (!selectedFields.length || !exportProducts.length || exporting) return;
    setExporting(true);
    setExportError("");
    setExportProgress({ loaded: 0, total: exportProducts.length, stage: "generating" });
    try {
      await createAndDownloadStockWorkbook(exportProducts, selectedFields, (loaded, total) => {
        setExportProgress({ loaded, total, stage: "generating" });
      });
      onClose();
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Não foi possível gerar a planilha.");
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  };

  const checkClass = "flex min-h-11 items-center gap-3 rounded-lg border border-border/70 bg-background/40 px-3 py-2 text-sm text-foreground hover:bg-accent cursor-pointer";
  const inputClass = "field min-w-0 w-full text-sm text-foreground";

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-background/75 backdrop-blur-sm p-3 md:p-6" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-labelledby="stock-export-title" onClick={(event) => event.stopPropagation()} className="mfb-in flex w-full max-w-6xl max-h-[94vh] flex-col overflow-hidden rounded-2xl bg-popover ring-1 ring-border shadow-2xl">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-border px-5 py-4 md:px-7">
          <div>
            <h2 id="stock-export-title" className="font-display text-xl md:text-2xl tracking-[.1em] text-heading">EXPORTAR ESTOQUE</h2>
            <p className="mt-1 text-sm text-muted-foreground">Configure as colunas e escolha exatamente quais produtos deseja baixar.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent text-xl">✕</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-5 md:p-7">
          <div className="grid gap-7 xl:grid-cols-[minmax(280px,.8fr)_minmax(0,1.5fr)]">
            <section className="space-y-3">
              <h3 className="font-semibold text-foreground">Colunas da planilha</h3>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
                <label className={checkClass}>
                  <input type="checkbox" checked={allFieldsSelected} onChange={() => setSelectedFields(allFieldsSelected ? [] : allFields)} className="h-4 w-4 accent-primary" />
                  <span className="font-bold">Selecionar todos</span>
                </label>
                {allFields.map((field) => (
                  <label key={field} className={checkClass}>
                    <input type="checkbox" checked={selectedFields.includes(field)} onChange={() => toggleField(field)} className="h-4 w-4 accent-primary" />
                    <span>{fieldLabels[field]}</span>
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{selectedFields.length} de {allFields.length} colunas selecionadas. Os três tipos de código ficam disponíveis na mesma lista.</p>
            </section>

            <section className="min-w-0 space-y-4">
              <h3 className="font-semibold text-foreground">Produtos para exportar</h3>

              <div className="grid gap-3 rounded-xl border border-border bg-background/40 p-4 md:grid-cols-[minmax(180px,1fr)_190px_130px]">
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Buscar produto</span>
                  <input value={search} onChange={(event) => { setSearch(event.target.value); setCurrentPage(0); }} placeholder="Nome, código ou REF..." className={inputClass} />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Quantidade</span>
                  <select value={quantityMode} onChange={(event) => { setQuantityMode(event.target.value as QuantityMode); setCurrentPage(0); }} className={inputClass}>
                    <option value="any">Todas as quantidades</option>
                    <option value="greater">Maior que</option>
                    <option value="less">Menor que</option>
                    <option value="equal">Igual a</option>
                    <option value="negative">Negativa (abaixo de zero)</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Número desejado</span>
                  <input type="number" value={quantityValue} onChange={(event) => { setQuantityValue(event.target.value); setCurrentPage(0); }} disabled={quantityMode === "any" || quantityMode === "negative"} className={inputClass} />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void exportAllProducts()} disabled={exporting || (isOfflineMode() && !products.length) || !selectedFields.length} className="rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-50">
                  {exporting ? "Exportando…" : "Exportar todos os produtos"}
                </button>
                <span className="text-xs text-muted-foreground">{products.length.toLocaleString("pt-BR")} produto(s) em cache local · consulta online em lotes de 500</span>
              </div>

              {exporting && exportProgress && (
                <div className="space-y-2 rounded-xl border border-border bg-background/60 px-4 py-3" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">{exportProgress.stage === "counting" ? "Contando produtos na Neon…" : exportProgress.stage === "loading" ? "Carregando catálogo da Neon…" : exportProgress.stage === "verifying" ? "Conferindo integridade do catálogo…" : "Montando a planilha Excel…"}</span>
                    <span className="text-sm font-bold tabular-nums text-foreground">{exportProgress.loaded.toLocaleString("pt-BR")} / {exportProgress.total.toLocaleString("pt-BR")}</span>
                  </div>
                  <div role="progressbar" aria-label="Progresso da exportação do estoque" aria-valuemin={0} aria-valuemax={100} aria-valuenow={exportProgress.total ? Math.floor(exportProgress.loaded / exportProgress.total * 100) : 0} className="h-2.5 overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: (exportProgress.total ? exportProgress.loaded / exportProgress.total * 100 : 0) + "%" }} />
                  </div>
                  <p className="text-xs text-muted-foreground">{exportProgress.stage === "counting" ? "Obtendo o total esperado antes de iniciar a exportação." : exportProgress.stage === "loading" ? "A consulta avança em lotes de até 500 produtos, sem carregar todos na tela." : exportProgress.stage === "verifying" ? "Validando o total e a fotografia do catálogo antes de liberar o arquivo." : "Os produtos são adicionados ao Excel em blocos de 1.000."}</p>
                </div>
              )}
              {exportError && <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">{exportError}</p>}

              {hasSearch && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-sm text-muted-foreground">{filteredProducts.length.toLocaleString("pt-BR")} resultado(s) · página {currentPage + 1} de {pageCount}</span>
                    <label className="flex min-h-10 items-center gap-3 rounded-lg px-2 text-sm font-semibold text-foreground hover:bg-accent cursor-pointer">
                      <input type="checkbox" checked={allVisibleProductsSelected} onChange={toggleVisibleProducts} disabled={!visibleProducts.length || exporting} className="h-4 w-4 accent-primary" />
                      Selecionar página atual
                    </label>
                  </div>
                  <div className="max-h-[360px] overflow-auto rounded-xl border border-border">
                    {filteredProducts.length ? visibleProducts.map((product) => (
                      <label key={product.id} className="flex min-h-14 cursor-pointer items-center gap-3 border-b border-border/60 px-4 py-2 last:border-0 hover:bg-accent/60">
                        <input type="checkbox" checked={selectedProducts.includes(product.id)} onChange={() => setSelectedProducts((current) =>
                          current.includes(product.id) ? current.filter((id) => id !== product.id) : [...current, product.id]
                        )} className="h-4 w-4 shrink-0 accent-primary" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">{product.name}</span>
                          <span className="block truncate font-mono text-xs text-muted-foreground">{product.code || "Sem código"}</span>
                        </span>
                        <span className={`shrink-0 text-sm font-semibold tabular-nums ${product.stock < 0 ? "text-destructive" : "text-foreground"}`}>
                          {product.stock} {product.unit === "kg" ? "kg" : "un"}
                        </span>
                      </label>
                    )) : <p className="px-4 py-10 text-center text-sm text-muted-foreground">Nenhum produto encontrado com esses filtros.</p>}
                  </div>
                  {pageCount > 1 && (
                    <div className="flex items-center justify-between gap-3 text-sm">
                      <span className="text-muted-foreground">Exibindo até 50 produtos por página</span>
                      <div className="flex gap-2">
                        <button type="button" onClick={() => setCurrentPage((page) => Math.max(0, page - 1))} disabled={currentPage === 0 || exporting} className="rounded-lg border border-border px-3 py-2 disabled:opacity-40">Anterior</button>
                        <button type="button" onClick={() => setCurrentPage((page) => Math.min(pageCount - 1, page + 1))} disabled={currentPage >= pageCount - 1 || exporting} className="rounded-lg border border-border px-3 py-2 disabled:opacity-40">Próxima</button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-background/60 px-5 py-4 md:px-7">
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rounded-xl border border-border px-4 py-3 text-sm font-semibold text-foreground hover:bg-accent">Cancelar</button>
            <button type="button" onClick={download} disabled={!selectedFields.length || !exportProducts.length} className="rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/85 disabled:opacity-50">Baixar planilha</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

import { useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { actions, type Product } from "@/lib/store";
import { collectStockCatalogSnapshot, type StockExportProgress } from "@/lib/stock-export";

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

export function StockExportDialog({ onClose }: { onClose: () => void }) {
  const [selectedFields, setSelectedFields] = useState<ExportField[]>(["barcode", "description", "quantity"]);
  const [selectedProducts, setSelectedProducts] = useState<string[]>([]);
  const [selectedProductMap, setSelectedProductMap] = useState<Record<string, Product>>({});
  const [products, setProducts] = useState<Product[]>([]);
  const [search, setSearch] = useState("");
  const [quantityMode, setQuantityMode] = useState<QuantityMode>("any");
  const [quantityValue, setQuantityValue] = useState("0");
  const [loading, setLoading] = useState(false);
  const [loadingMode, setLoadingMode] = useState<"filters" | "all" | null>(null);
  const [progress, setProgress] = useState<StockExportProgress | null>(null);
  const [error, setError] = useState("");
  const [hasApplied, setHasApplied] = useState(false);
  const [allProductsLoaded, setAllProductsLoaded] = useState(false);
  const [currentPage, setCurrentPage] = useState(0);

  const hasFilter = search.trim().length > 0 || quantityMode !== "any";
  const filteredProducts = useMemo(() => {
    const target = Number(quantityValue);
    return products.filter((product) => {
      switch (quantityMode) {
        case "greater": return Number.isFinite(target) && product.stock > target;
        case "less": return Number.isFinite(target) && product.stock < target;
        case "equal": return Number.isFinite(target) && product.stock === target;
        case "negative": return product.stock < 0;
        default: return true;
      }
    });
  }, [products, quantityMode, quantityValue]);

  const pageCount = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const visibleProducts = filteredProducts.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const allFieldsSelected = selectedFields.length === allFields.length;
  const allFilteredProductsSelected = filteredProducts.length > 0 && filteredProducts.every((product) => selectedProducts.includes(product.id));
  const exportProducts = Object.values(selectedProductMap);

  const toggleField = (field: ExportField) => setSelectedFields((current) =>
    current.includes(field) ? current.filter((item) => item !== field) : [...current, field]
  );
  const toggleFilteredProducts = () => {
    const filteredIds = new Set(filteredProducts.map((product) => product.id));
    if (allFilteredProductsSelected) {
      setSelectedProducts((current) => current.filter((id) => !filteredIds.has(id)));
      setSelectedProductMap((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !filteredIds.has(id))));
      return;
    }
    setSelectedProducts((current) => Array.from(new Set([...current, ...filteredProducts.map((product) => product.id)])));
    setSelectedProductMap((current) => ({
      ...current,
      ...Object.fromEntries(filteredProducts.map((product) => [product.id, product])),
    }));
  };

  const toggleProduct = (product: Product) => {
    const isSelected = selectedProducts.includes(product.id);
    setSelectedProducts((current) => isSelected
      ? current.filter((id) => id !== product.id)
      : [...current, product.id]
    );
    setSelectedProductMap((current) => {
      if (isSelected) {
        const next = { ...current };
        delete next[product.id];
        return next;
      }
      return { ...current, [product.id]: product };
    });
  };

  const removeSelectedProduct = (id: string) => {
    setSelectedProducts((current) => current.filter((item) => item !== id));
    setSelectedProductMap((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const loadCatalogSnapshot = (query: string, stockFilter: "negative" | null) =>
    collectStockCatalogSnapshot(
      query,
      stockFilter,
      (term, cursor, filter, snapshotAt, cursorName) =>
        actions.loadStockCatalogPage(term, cursor, false, 500, true, filter, snapshotAt, cursorName),
      (snapshotAt, term, filter) => actions.verifyStockCatalogSnapshot(snapshotAt, term, false, filter),
      setProgress,
    );

  const applyFilters = async () => {
    if (!hasFilter || loading) return;
    const query = search.trim();
    const stockFilter = quantityMode === "negative" ? "negative" : null;
    setLoading(true);
    setLoadingMode("filters");
    setProgress({ loaded: 0, total: 0, stage: "counting" });
    setError("");
    setHasApplied(false);
    setAllProductsLoaded(false);
    try {
      const found = await loadCatalogSnapshot(query, stockFilter);
      setProducts(found);
      setCurrentPage(0);
      setHasApplied(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível buscar os produtos na Neon.");
    } finally {
      setLoading(false);
      setLoadingMode(null);
      setProgress(null);
    }
  };

  const loadAllProducts = async () => {
    if (loading || !window.confirm("Exportar todos os produtos pode demorar dependendo do tamanho do catálogo. Deseja continuar?")) return;
    setLoading(true);
    setLoadingMode("all");
    setProgress({ loaded: 0, total: 0, stage: "counting" });
    setError("");
    setHasApplied(false);
    setAllProductsLoaded(false);
    try {
      const all = await loadCatalogSnapshot("", null);
      if (!all.length) throw new Error("Nenhum produto encontrado para exportar.");
      setProgress({ loaded: 0, total: all.length, stage: "generating" });
      await createAndDownloadStockWorkbook(all, selectedFields, (loaded, total) => {
        setProgress({ loaded, total, stage: "generating" });
      });
      onClose();
      return;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível exportar todos os produtos da Neon.");
    } finally {
      setLoading(false);
      setLoadingMode(null);
      setProgress(null);
    }
  };

  const download = () => {
    if (!selectedFields.length || !exportProducts.length) return;
    const { columns, rows } = buildStockExportRows(exportProducts, selectedFields);
    const sheet = XLSX.utils.aoa_to_sheet([columns, ...rows]);
    sheet["!cols"] = columns.map((column) => ({ wch: Math.max(16, column.length + 3) }));
    selectedFields.forEach((field, columnIndex) => {
      if (field === "barcode" || field === "alternateCode" || field === "ref") {
        for (let rowIndex = 2; rowIndex <= rows.length + 1; rowIndex++) {
          const address = XLSX.utils.encode_cell({ r: rowIndex - 1, c: columnIndex });
          const cell = sheet[address];
          if (cell) { cell.t = "s"; cell.z = "@"; cell.v = String(cell.v ?? ""); }
        }
      }
    });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, "Estoque");
    XLSX.writeFile(workbook, "mobflow-exportacao-estoque.xlsx");
    onClose();
  };

  const checkClass = "flex min-h-11 items-center gap-3 rounded-lg border border-border/70 bg-background/40 px-3 py-2 text-sm text-foreground hover:bg-accent cursor-pointer";
  const inputClass = "field min-w-0 w-full text-sm text-foreground";

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-background/75 backdrop-blur-sm p-3 md:p-6" onClick={onClose}>
      <section role="dialog" aria-modal="true" aria-labelledby="stock-export-title" onClick={(event) => event.stopPropagation()} className="mfb-in flex w-full max-w-7xl max-h-[96vh] flex-col overflow-hidden rounded-2xl bg-popover ring-1 ring-border shadow-2xl">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-border px-5 py-4 md:px-7">
          <div>
            <h2 id="stock-export-title" className="font-display text-xl md:text-2xl tracking-[.1em] text-heading">EXPORTAR ESTOQUE</h2>
            <p className="mt-1 text-sm text-muted-foreground">Configure as colunas e escolha exatamente quais produtos deseja baixar.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent text-xl">✕</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-5 md:p-7">
          <div className="grid gap-7 xl:grid-cols-[minmax(250px,.7fr)_minmax(0,2fr)]">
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
              <p className="text-xs text-muted-foreground">{selectedFields.length} de {allFields.length} colunas selecionadas.</p>
            </section>

            <section className="min-w-0 space-y-4">
              <h3 className="font-semibold text-foreground">Produtos para exportar</h3>
              <div className="grid gap-3 rounded-xl border border-border bg-background/40 p-4 md:grid-cols-[minmax(180px,1fr)_190px_130px]">
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Buscar produto</span>
                  <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nome, código ou REF..." className={inputClass} />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Quantidade</span>
                  <select value={quantityMode} onChange={(event) => setQuantityMode(event.target.value as QuantityMode)} className={inputClass}>
                    <option value="any">Todas as quantidades</option>
                    <option value="greater">Maior que</option>
                    <option value="less">Menor que</option>
                    <option value="equal">Igual a</option>
                    <option value="negative">Negativa (abaixo de zero)</option>
                  </select>
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-semibold text-muted-foreground">Número desejado</span>
                  <input type="number" value={quantityValue} onChange={(event) => setQuantityValue(event.target.value)} disabled={quantityMode === "any" || quantityMode === "negative"} className={inputClass} />
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void applyFilters()} disabled={!hasFilter || loading} className="rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground disabled:opacity-50">
                  {loadingMode === "filters" ? "Buscando…" : "Aplicar filtros"}
                </button>
                <button type="button" onClick={() => void loadAllProducts()} disabled={loading} className="rounded-lg border border-border px-4 py-2.5 text-sm font-semibold text-foreground hover:bg-accent disabled:opacity-50">
                  {loadingMode === "all" ? "Carregando todos…" : "Exportar todos os produtos"}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">A lista exibe até 50 produtos por página. “Exportar todos” consulta o catálogo completo na Neon e gera o Excel diretamente, sem preencher a tela com os 30 mil registros.</p>

              {loading && (
                <div className="space-y-3 rounded-xl border border-border bg-background/60 px-4 py-4" aria-live="polite">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">
                      {progress?.stage === "verifying" ? "Conferindo integridade do catálogo…" : progress?.stage === "counting" ? "Contando produtos do catálogo…" : progress?.stage === "generating" ? "Montando a planilha Excel…" : "Carregando produtos da Neon…"}
                    </span>
                    <span className="text-sm font-bold tabular-nums text-foreground">
                      {!progress || progress.stage === "counting" ? "Aguardando total…" : progress.loaded.toLocaleString("pt-BR") + " / " + progress.total.toLocaleString("pt-BR")}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Progresso da exportação do estoque"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress && progress.total > 0 ? Math.min(100, Math.floor(progress.loaded / progress.total * 100)) : progress?.stage === "verifying" ? 100 : 0}
                    className="h-2.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-200"
                      style={{ width: progress && progress.total > 0 ? Math.min(100, progress.loaded / progress.total * 100) + "%" : progress?.stage === "verifying" ? "100%" : "0%" }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {progress?.stage === "verifying"
                      ? "Todos os registros chegaram. Conferindo se o catálogo permaneceu íntegro antes de liberar a exportação."
                      : progress?.stage === "counting"
                        ? "Consultando a quantidade total no catálogo antes de iniciar os lotes."
                        : "A contagem é atualizada a cada lote de produtos. O arquivo só será liberado após a conferência final."}
                  </p>
                </div>
              )}
              {error && <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">{error}</p>}
              {!loading && hasApplied && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-sm font-semibold text-foreground">{filteredProducts.length.toLocaleString("pt-BR")} produto(s) encontrado(s){allProductsLoaded ? " · catálogo completo" : ""}</span>
                    <label className="flex min-h-10 items-center gap-3 rounded-lg px-2 text-sm font-semibold text-foreground hover:bg-accent cursor-pointer">
                      <input type="checkbox" checked={allFilteredProductsSelected} onChange={toggleFilteredProducts} disabled={!filteredProducts.length} className="h-4 w-4 accent-primary" />
                      Selecionar todos os encontrados
                    </label>
                  </div>
                  <div className="max-h-[360px] overflow-auto rounded-xl border border-border">
                    {filteredProducts.length ? visibleProducts.map((product) => (
                      <label key={product.id} className="flex min-h-14 cursor-pointer items-center gap-3 border-b border-border/60 px-4 py-2 last:border-0 hover:bg-accent/60">
                        <input type="checkbox" checked={selectedProducts.includes(product.id)} onChange={() => toggleProduct(product)} className="h-4 w-4 shrink-0 accent-primary" />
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
                      <span className="text-muted-foreground">Página {currentPage + 1} de {pageCount} · exibindo até 50 produtos</span>
                      <div className="flex gap-2">
                        <button type="button" onClick={() => setCurrentPage((page) => Math.max(0, page - 1))} disabled={currentPage === 0} className="rounded-lg border border-border px-3 py-2 disabled:opacity-40">Anterior</button>
                        <button type="button" onClick={() => setCurrentPage((page) => Math.min(pageCount - 1, page + 1))} disabled={currentPage >= pageCount - 1} className="rounded-lg border border-border px-3 py-2 disabled:opacity-40">Próxima</button>
                      </div>
                    </div>
                  )}
                </>
              )}
              <section className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="font-semibold text-foreground">Produtos selecionados</h4>
                  <span className="rounded-full bg-primary/10 px-3 py-1 text-sm font-bold text-foreground">{exportProducts.length.toLocaleString("pt-BR")} produto(s)</span>
                </div>
                {exportProducts.length ? (
                  <div className="max-h-[240px] overflow-auto rounded-lg border border-border bg-background">
                    {exportProducts.map((product) => (
                      <div key={product.id} className="flex min-h-12 items-center gap-3 border-b border-border/60 px-3 py-2 last:border-0">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">{product.name}</span>
                          <span className="block truncate font-mono text-xs text-muted-foreground">{product.code || "Sem código"}</span>
                        </span>
                        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{product.stock} {product.unit === "kg" ? "kg" : "un"}</span>
                        <button type="button" onClick={() => removeSelectedProduct(product.id)} aria-label={`Remover ${product.name}`} className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive">✕</button>
                      </div>
                    ))}
                  </div>
                ) : <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">Os produtos que você selecionar aparecerão aqui. Eles continuarão na lista mesmo quando fizer uma nova pesquisa.</p>}
              </section>
              {!loading && !hasApplied && !error && <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">Aplique um filtro para buscar produtos ou escolha “Exportar todos os produtos”.</p>}
            </section>
          </div>
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-background/60 px-5 py-4 md:px-7">
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="rounded-xl border border-border px-4 py-3 text-sm font-semibold text-foreground hover:bg-accent">Cancelar</button>
            <button type="button" onClick={download} disabled={!selectedFields.length || !exportProducts.length || loading} className="rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/85 disabled:opacity-50">Baixar planilha ({exportProducts.length})</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

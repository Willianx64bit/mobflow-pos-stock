import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import * as XLSX from "xlsx";
import { ensureOnlineOperationsImport, parseOperationsSpreadsheet } from "@/lib/operations-spreadsheet-import";
import { AppHeader } from "@/components/AppHeader";
import { DraftPagination } from "@/components/DraftPagination";
import { productHasBarcode, cacheImportedProducts, actions, confirmLastDomainCommand, hydrateStore, useStore, type Product } from "@/lib/store";
import { ArrowLeft, CheckCircle2, PackagePlus, Search, Scale, Trash2, X, Pencil, Save, Download, Filter, Loader2, History } from "lucide-react";

type DraftItem = { productId: string; mode: "somar" | "definir"; quantity: string };

export const Route = createFileRoute("/balanco-estoque")({
  head: () => ({ meta: [
    { title: "MobFlow — Balanço de estoque" },
    { name: "description", content: "Ajuste vários produtos e consulte o histórico de balanços." },
  ] }),
  component: BalancoEstoque,
});

function BalancoEstoque() {
  const navigate = useNavigate();
  const products = useStore((s) => s.products);
  const [searchResults, setSearchResults] = useState<Product[]>([]);
  const productsById = useMemo(() => new Map([...products, ...searchResults].map((product) => [product.id, product])), [products, searchResults]);
  const history = useStore((s) => s.stockAdjustments ?? []);
  const [query, setQuery] = useState("");
  const [quickInsert, setQuickInsert] = useState(false);
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [draftPage, setDraftPage] = useState(0);
  const safeDraftPage = Math.min(draftPage, Math.max(0, Math.ceil(drafts.length / 50) - 1));
  const visibleDrafts = useMemo(() => drafts.slice(safeDraftPage * 50, (safeDraftPage + 1) * 50), [drafts, safeDraftPage]);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [transitioningTo, setTransitioningTo] = useState<2 | 3 | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [operation, setOperation] = useState<"somar" | "definir">("somar");
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [importedSpreadsheet, setImportedSpreadsheet] = useState(false);
  const [importingSpreadsheet, setImportingSpreadsheet] = useState(false);

  useEffect(() => {
    let permissions: string[] = [];
    try {
      permissions = JSON.parse(sessionStorage.getItem("mobflow-permissions") || "[]")
        .map((p: string) => p === "Conferência" ? "Operações" : p);
    } catch {}
    // A permissão de Operações autoriza acesso direto, mesmo quando o usuário também possui outras permissões.
    const hasOperationsPermission = permissions.includes("Operações");
    if (sessionStorage.getItem("mobflow-management") !== "1" && !hasOperationsPermission) navigate({ to: "/gerencia" });
  }, [navigate]);

  useEffect(() => {
    const term = query.trim();
    if (!term) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void actions.loadStockCatalogPage(term, null, false, 8)
        .then((page) => {
          if (!cancelled) setSearchResults(page.products.filter((product) => product.active !== false));
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  const results = searchResults;

  const addProduct = (product: Product) => {
    actions.applyCatalogProducts([product]);
    const existing = drafts.find((d) => d.productId === product.id);
    if (quickInsert) {
      const current = existing ? Number(existing.quantity.trim().replace(",", ".")) || 0 : 0;
      const next = operation === "somar" ? current + 1 : current + 1;
      setDrafts((old) => existing
        ? old.map((d) => d.productId === product.id ? { ...d, quantity: String(next), mode: operation } : d)
        : [...old, { productId: product.id, mode: operation, quantity: "1" }]);
      setQuery("");
      setError("");
      setMessage(`Adicionado +1 ${product.name}`);
      return;
    }
    if (existing) {
      setEditingProductId(product.id);
      setQuery("");
      setError("");
      setMessage("");
      return;
    }
    setDrafts((old) => [...old, { productId: product.id, mode: operation, quantity: "" }]);
    setEditingProductId(product.id);
    setQuery("");
    setError("");
    setMessage("");
  };

  const handleScannerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || !quickInsert) return;
    e.preventDefault();
    const code = query.trim().toLocaleLowerCase();
    if (!code) return;
    const product = products.find((p) => productHasBarcode(p, code));
    if (product) addProduct(product);
    else { setError(`Produto não encontrado para o código ${query.trim()}.`); setMessage(""); }
  };

  const updateDraft = (productId: string, patch: Partial<DraftItem>) => {
    setDrafts((old) => old.map((d) => d.productId === productId ? { ...d, ...patch, mode: operation } : d));
    setError("");
    setMessage("");
  };

  const advanceStep = async (next: 2 | 3) => { if (transitioningTo !== null) return; setTransitioningTo(next); setError(""); setMessage(""); await new Promise((resolve) => window.setTimeout(resolve, 2000)); setStep(next); setTransitioningTo(null); };

  const saveBatch = async () => {
    if (saving) return;
    if (importedSpreadsheet) { try { await ensureOnlineOperationsImport(); } catch (onlineError) { setError(onlineError instanceof Error ? onlineError.message : "A confirmação da importação exige conexão com a internet."); return; } }
    if (!reason.trim()) { setError("O motivo do ajuste é obrigatório."); return; }
    if (!drafts.length) { setError("Adicione pelo menos um produto ao balanço."); return; }
    const payload: { productId: string; mode: "somar" | "definir"; quantity: number }[] = [];
    // Validate the imported batch against an indexed catalog instead of
    // searching 30k+ products again for every spreadsheet row.
    for (const draft of drafts) {
      if (!draft.quantity.trim()) { setError("Informe a quantidade ou o novo saldo de todos os produtos."); return; }
      const value = Number(draft.quantity.trim().replace(",", "."));
      const product = productsById.get(draft.productId);
      if (!product || !Number.isFinite(value) || value < 0 || (value === 0 && draft.mode === "somar")) { setError(draft.mode === "somar" && value === 0 ? "Para somar ao estoque, informe uma quantidade maior que zero." : "Confira as quantidades informadas."); return; }
      if (product.unit !== "kg" && !Number.isInteger(value)) { setError(`A quantidade de "${product.name}" precisa ser um número inteiro.`); return; }
      payload.push({ productId: draft.productId, mode: draft.mode, quantity: value });
    }
    setSaving(true);
    setError("");
    setMessage(`Enviando ${payload.length.toLocaleString("pt-BR")} produto(s) para confirmação no Neon...`);
    const result = actions.applyStockAdjustmentBatch({ reason: reason.trim(), items: payload, requireOnline: importedSpreadsheet });
    if (!result) { setSaving(false); setError("Não foi possível registrar o balanço. Confira os produtos e tente novamente."); return; }
    try {
      await confirmLastDomainCommand();
    } catch (confirmationError) {
      await hydrateStore().catch(() => undefined);
      setSaving(false);
      setError(confirmationError instanceof Error ? confirmationError.message : "O Neon não confirmou o ajuste de estoque.");
      return;
    }
    setSaving(false);
    setMessage(`Ajuste de estoque confirmado pelo servidor: ${drafts.length} produto(s) ajustado(s).`);
    setDrafts([]);
    setReason("");
    setQuery("");
    setShowForm(false);
    setStep(1);
    setEditingProductId(null);
    setImportedSpreadsheet(false);
  };


  const downloadImportTemplate = () => {
    const worksheet = XLSX.utils.aoa_to_sheet([["CÓDIGO", "QUANTIDADE"]]);
    worksheet["!cols"] = [{ wch: 20 }, { wch: 18 }];
    worksheet["!ref"] = "A1:B1000";
    for (let row = 2; row <= 1000; row++) {
      worksheet[`A${row}`] = { t: "s", v: "", z: "@" };
      worksheet[`B${row}`] = { t: "n", z: "0.###" };
    }
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Importação");
    XLSX.writeFile(workbook, "modelo-importacao-produtos.xlsx");
  };

  const handleSpreadsheetImport = async (file: File | null) => {
    if (!file || importingSpreadsheet) return;
    setImportingSpreadsheet(true);
    setError(""); setMessage("Lendo planilha e localizando produtos no Neon...");
    try {
      await ensureOnlineOperationsImport();
      const imported = await parseOperationsSpreadsheet(file, products, drafts.map((draft) => draft.productId), operation);
      cacheImportedProducts(imported.map((item) => item.product));
      setDraftPage(0);
      setDrafts((old) => [...old, ...imported.map(({ productId, quantity }) => ({ productId, mode: operation, quantity: String(quantity) }))]);
      setImportedSpreadsheet(true);
      setMessage(`${imported.length} produto(s) importado(s). Confira o lote antes de confirmar.`);
    } catch (importError) {
      setMessage("");
      setError(importError instanceof Error ? importError.message : "Não foi possível importar a planilha.");
    } finally {
      setImportingSpreadsheet(false);
    }
  };

  const fmtDate = (date: string) => {
    const parsed = new Date(date);
    return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleString("pt-BR");
  };
  const [historyMonth, setHistoryMonth] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`; });
  const [dateMode, setDateMode] = useState<"month"|"custom">("month");
  const [historyFrom, setHistoryFrom] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-01`; });
  const [historyTo, setHistoryTo] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(new Date(d.getFullYear(),d.getMonth()+1,0).getDate()).padStart(2,"0")}`; });
  const [historyMode, setHistoryMode] = useState("Todos");
  const monthStart = `${historyMonth}-01`; const [monthYear,monthNumber] = historyMonth.split("-").map(Number); const monthEnd = historyMonth ? `${historyMonth}-${String(new Date(monthYear ?? 0,monthNumber ?? 1,0).getDate()).padStart(2,"0")}` : ""; const dateFrom = dateMode === "month" ? monthStart : historyFrom; const dateTo = dateMode === "month" ? monthEnd : historyTo;
  const filteredHistory = useMemo(() => history.filter((entry) => {
    const parsed = new Date(entry.date);
    if (Number.isNaN(parsed.getTime())) return false;
    const day = `${parsed.getFullYear()}-${String(parsed.getMonth()+1).padStart(2,"0")}-${String(parsed.getDate()).padStart(2,"0")}`;
    const modeMatches = historyMode === "Todos" || (historyMode === "somar" ? entry.items.every((item) => item.mode === "somar") : entry.items.every((item) => item.mode === "definir"));
    return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo) && modeMatches;
  }), [history, dateFrom, dateTo, historyMode]);

  return (
    <div className="mfb-in min-h-screen bg-sky-50/35 p-4 md:p-6 xl:px-8 xl:py-8">
      <AppHeader />
      <main className="mx-auto w-full max-w-screen-2xl space-y-5">
        <button type="button" onClick={() => { if (showForm && step === 2) { setStep(1); setError(""); setMessage(""); } else if (showForm && step === 3) { setStep(2); setError(""); setMessage(""); } else { setShowForm(false); setStep(1); setDrafts([]); setReason(""); setOperation("somar"); setQuickInsert(false); setEditingProductId(null); setError(""); setMessage(""); setQuery(""); navigate({ to: "/operacoes" }); } }} className="inline-flex items-center gap-2 rounded-xl bg-secondary px-3 py-2 text-sm md:text-base font-semibold text-secondary-foreground hover:bg-accent">
          <ArrowLeft className="h-4 w-4" /> {showForm && step === 2 ? "Voltar para operação" : showForm && step === 3 ? "Voltar para produtos" : "Voltar para Operações"}
        </button>
        {showForm ? (
        <section className="glass p-5 md:p-6">
          <div className="mb-4 flex justify-end">
            <button type="button" onClick={() => { setShowForm(false); setStep(1); setDrafts([]); setReason(""); setOperation("somar"); setQuickInsert(false); setEditingProductId(null); setError(""); setMessage(""); setQuery(""); }} aria-label="Fechar formulário de balanço" title="Fechar" className="inline-flex items-center gap-2 rounded-xl bg-secondary px-3 py-2 text-sm md:text-base font-semibold text-secondary-foreground hover:bg-accent">
              <X className="h-4 w-4" /> Fechar
            </button>
          </div>
          <div className="flex items-center gap-3">
            <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary"><Scale className="h-6 w-6" /></div>
            <div>
              <h1 className="font-display text-2xl tracking-wide text-heading md:text-3xl md:text-3xl">BALANÇO DE ESTOQUE</h1>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap justify-center gap-2 text-sm md:text-base font-semibold">
            <span className={`rounded-full px-4 py-2 ${step === 1 ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>1. Motivo e operação</span>
            <span className={`rounded-full px-4 py-2 ${step === 2 ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>2. Produtos</span>
            <span className={`rounded-full px-4 py-2 ${step === 3 ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>3. Confirmação</span>
          </div>

          {step === 1 ? (
            <div className="mt-6 space-y-6">
            <div className="mb-4">
              <label className="mb-2 block text-sm md:text-base font-semibold text-heading">Operação do balanço (vale para todos os produtos)</label>
              <select value={operation} onChange={(e) => { const mode = e.target.value as "somar" | "definir"; setOperation(mode); setDrafts((old) => old.map((d) => ({ ...d, mode }))); }} className="field w-full text-base md:text-lg text-foreground">
                <option value="somar">Somar ao saldo atual</option>
                <option value="definir">Definir novo saldo total</option>
              </select>
            </div>

          {error && <div role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm md:text-base text-destructive">{error}</div>}
          <div className="mt-6">
            <label htmlFor="stock-adjust-reason" className="mb-2 block text-sm md:text-base font-semibold text-heading">Motivo do ajuste <span className="text-destructive">*</span></label>
            <textarea id="stock-adjust-reason" value={reason} onChange={(e) => { setReason(e.target.value); setError(""); }}
              placeholder="Ex.: contagem física, perda, avaria, correção de cadastro..." rows={3} required
              className="field w-full text-base md:text-lg resize-y text-foreground" />
          </div>

              <button type="button" disabled={transitioningTo!==null} onClick={() => { if (!reason.trim()) { setError("Informe o motivo do balanço para continuar."); return; } setError(""); void advanceStep(2); }} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3.5 font-bold text-primary-foreground disabled:cursor-wait disabled:opacity-80">{transitioningTo===2?<><Loader2 className="h-5 w-5 animate-spin"/>Carregando próxima etapa...</>:"Próximo: selecionar produtos"}</button>
            </div>
          ) : step === 2 ? (
            <>
              <div className="mb-4">
                <h2 className="font-semibold text-heading">2. Produtos do balanço</h2>
                <p className="text-sm md:text-base text-muted-foreground">Operação: {operation === "somar" ? "Somar ao saldo atual" : "Definir novo saldo total"}</p>
              </div>
          <div className="mt-6">
            <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-border bg-secondary/40 p-3"><div><div className="flex items-center gap-2"><p className="text-sm md:text-base font-semibold text-heading">Ação rápida</p>{quickInsert && <span className="text-[10px] font-bold tracking-wide text-emerald-600 dark:text-emerald-400">ATIVO</span>}</div></div><button type="button" role="switch" aria-checked={quickInsert} onClick={() => { const enabling = !quickInsert; setQuickInsert(enabling); if (enabling) { setOperation("somar"); setDrafts((old) => old.map((d) => ({ ...d, mode: "somar" }))); } setQuery(""); setError(""); setMessage(""); }} aria-label="Ativar inserção rápida por código de barras" className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${quickInsert ? "bg-emerald-600" : "bg-muted"}`}><span className={`pointer-events-none absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-md ring-1 ring-black/10 transition-all duration-200 ${quickInsert ? "left-[22px]" : "left-0.5"}`} /></button></div><div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-secondary/30 p-3"><div><p className="text-sm md:text-base font-semibold text-heading">Planilha de importação</p><p className="text-xs md:text-sm text-muted-foreground">Modelo vazio com as colunas CÓDIGO e QUANTIDADE.</p></div><button type="button" onClick={downloadImportTemplate} className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-sm md:text-base font-bold text-primary-foreground"><Download className="h-4 w-4"/>Baixar planilha modelo</button><label aria-disabled={importingSpreadsheet} className={`inline-flex items-center gap-2 rounded-xl border border-primary px-4 py-2.5 text-sm md:text-base font-bold text-primary ${importingSpreadsheet?"cursor-wait opacity-70":"cursor-pointer"}`}>{importingSpreadsheet?<><Loader2 className="h-4 w-4 animate-spin"/>Importando...</>:"Importar planilha"}<input type="file" accept=".xlsx,.xls,.csv" disabled={importingSpreadsheet} className="sr-only" onChange={e=>{void handleSpreadsheetImport(e.target.files?.[0]??null);e.currentTarget.value="";}}/></label></div><label htmlFor="stock-product-search" className="mb-2 block text-sm md:text-base font-semibold text-heading">Adicionar produto</label>
            <div className="relative flex gap-2">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input id="stock-product-search" value={query}
                  onChange={(e) => {
                    const value = e.target.value;
                    setQuery(value);
                    setError("");
                    if (quickInsert && value.trim()) {
                      const scannedProduct = products.find((p) => productHasBarcode(p, value.trim()));
                      if (scannedProduct) addProduct(scannedProduct);
                    }
                  }}
                  onKeyDown={handleScannerKeyDown}
                  placeholder={quickInsert ? "Digite ou bipe o código de barras" : "Código de barras, nome ou REF"}
                  autoComplete="off"
                  className="field w-full text-base md:text-lg pl-10 text-foreground" />
              </div>
            </div>
            {results.length > 0 && (
              <div className="mt-2 overflow-hidden rounded-xl border border-border bg-background">
                {results.map((p) => (
                  <button key={p.id} type="button" onClick={() => addProduct(p)} className="flex w-full items-center gap-3 border-b border-border/60 px-3 py-3 text-left last:border-b-0 hover:bg-secondary/70">
                    {p.photo ? <img src={p.photo} alt="" className="h-10 w-10 rounded-lg object-cover" /> : <div className="grid h-10 w-10 place-items-center rounded-lg bg-secondary"><PackagePlus className="h-5 w-5 text-muted-foreground" /></div>}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-semibold text-foreground">{p.name}</span>
                      <span className="block truncate font-mono text-xs md:text-sm text-muted-foreground">Código: {p.code}{p.ref ? ` · REF: ${p.ref}` : ""}</span>
                    </span>
                    <span className="shrink-0 text-sm md:text-base font-semibold text-foreground">Saldo: {p.stock} {p.unit === "kg" ? "kg" : "un."}</span>
                    <span className="text-primary text-sm md:text-base font-bold">+ Adicionar</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-6">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="font-semibold text-heading">Produtos deste balanço</h2>
              <span className="rounded-full bg-secondary px-3 py-1 text-xs md:text-sm font-semibold text-secondary-foreground">{drafts.length} produto(s)</span>
            </div>
            {drafts.length === 0 ? null : (
              <>
              <div className="space-y-3">
                {visibleDrafts.map((draft) => {
                  const product = productsById.get(draft.productId);
                  if (!product) return null;
                  return (
                    <div key={draft.productId} className="flex items-center gap-3 rounded-xl border border-border bg-background px-3 py-3">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm md:text-base font-semibold text-heading"><span className="font-mono text-xs md:text-sm text-muted-foreground">{product.code}</span> — {product.name}</div>
                        <div className="mt-1 text-sm md:text-base text-muted-foreground">Quantidade: <strong className="text-heading">{draft.quantity || "—"} {product.unit === "kg" ? "kg" : "un."}</strong></div>
                      </div>
                      <button type="button" onClick={() => setEditingProductId(product.id)} aria-label={`Editar ${product.name}`} title="Editar produto" className="rounded-lg p-2 text-primary hover:bg-primary/10"><Pencil className="h-4 w-4" /></button>
                      <button type="button" onClick={() => setDrafts((old) => old.filter((d) => d.productId !== product.id))} aria-label={`Remover ${product.name}`} className="rounded-lg p-2 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"><Trash2 className="h-4 w-4" /></button>
                    </div>
                  );
                })}
              </div>
              <DraftPagination total={drafts.length} page={safeDraftPage} onPageChange={setDraftPage} />
              </>
            )}
          </div>


            </>
          ) : null}
          {editingProductId && (() => {
            const draft = drafts.find((d) => d.productId === editingProductId);
            const product = productsById.get(editingProductId);
            if (!draft || !product) return null;
            const raw = draft.quantity.trim();
            const value = raw ? Number(raw.replace(",", ".")) : NaN;
            const next = Number.isFinite(value) && value >= 0 ? (draft.mode === "somar" ? product.stock + value : value) : null;
            return (
              <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" onClick={() => { setEditingProductId(null); setError(""); }}>
                <div role="dialog" aria-modal="true" aria-labelledby="stock-product-title" className="w-full max-w-lg rounded-2xl border border-border bg-background p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
                  <div className="mb-4 flex items-start justify-between gap-3">
                    <div><h3 id="stock-product-title" className="text-lg font-bold text-heading">Editar produto do balanço</h3><p className="mt-1 text-sm md:text-base text-muted-foreground">{product.name} · Código: {product.code}</p></div>
                    <button type="button" onClick={() => { setEditingProductId(null); setError(""); }} aria-label="Fechar formulário" className="rounded-lg px-3 py-1 text-xl text-muted-foreground hover:bg-secondary">×</button>
                  </div>
                  <div className="space-y-4">
                    <div><label className="mb-1 block text-sm md:text-base font-semibold text-heading">{draft.mode === "somar" ? "Quantidade para somar" : "Novo saldo total"}</label><input autoFocus type="number" min="0" step={product.unit === "kg" ? "0.001" : "1"} inputMode="decimal" value={draft.quantity} onChange={(e) => updateDraft(product.id, { quantity: e.target.value })} placeholder={product.unit === "kg" ? "Ex.: 2,500" : "Ex.: 12"} className="field w-full text-base md:text-lg text-foreground" /></div>
                    <div className="grid grid-cols-2 gap-3"><div><label className="mb-1 block text-xs md:text-sm font-semibold text-heading">Custo</label><input value={String(product.cost ?? 0)} readOnly className="field w-full text-base md:text-lg text-foreground opacity-80" /></div><div><label className="mb-1 block text-xs md:text-sm font-semibold text-heading">Venda</label><input value={String(product.price ?? 0)} readOnly className="field w-full text-base md:text-lg text-foreground opacity-80" /></div></div>
                    <p className="text-xs md:text-sm text-muted-foreground">Saldo atual: {product.stock} {product.unit === "kg" ? "kg" : "un."}{next !== null ? " · Saldo após ajuste: " + next + " " + (product.unit === "kg" ? "kg" : "un.") : ""}</p>
                    {error && <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm md:text-base text-destructive">{error}</p>}
                    <div className="flex gap-3 pt-1">
                      <button type="button" onClick={() => { setEditingProductId(null); setError(""); }} className="flex-1 rounded-xl bg-secondary py-3 font-semibold">Cancelar</button>
                      <button type="button" onClick={() => { if (!raw || !Number.isFinite(value) || value < 0 || (product.unit !== "kg" && !Number.isInteger(value))) { setError(product.unit !== "kg" && raw && Number.isFinite(value) ? "Informe um número inteiro para este produto." : "Informe uma quantidade válida antes de salvar."); return; } setError(""); setEditingProductId(null); }} className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary py-3 font-bold text-primary-foreground"><Save className="h-4 w-4" />Salvar</button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}

          {step === 2 && error && <div role="alert" className="mt-4 rounded-xl bg-destructive/10 p-3 text-sm md:text-base text-destructive">{error}</div>}
          {step === 2 && message && <div role="status" className="mt-4 flex items-start gap-2 rounded-xl bg-emerald-500/10 p-3 text-sm md:text-base text-emerald-800"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />{message}</div>}
          {step === 2 && <div className="mt-5 flex gap-3">
            <button type="button" onClick={() => { setStep(1); setError(""); setMessage(""); }} className="inline-flex items-center gap-2 rounded-xl bg-secondary px-4 py-3 font-semibold text-secondary-foreground hover:bg-accent">
              <ArrowLeft className="h-4 w-4" /> Voltar
            </button>
            <button type="button" onClick={() => {
              if (!drafts.length) { setError("Adicione pelo menos um produto ao balanço."); return; }
              for (const draft of drafts) {
                const product = productsById.get(draft.productId);
                const value = Number(draft.quantity.trim().replace(",", "."));
                if (!draft.quantity.trim() || !product || !Number.isFinite(value) || value < 0 || (product.unit !== "kg" && !Number.isInteger(value))) {
                  setError("Confira as quantidades de todos os produtos antes de continuar."); return;
                }
              }
              setError(""); void advanceStep(3);
            }} disabled={saving || drafts.length === 0 || transitioningTo!==null} className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary py-3.5 font-bold text-primary-foreground disabled:cursor-wait disabled:opacity-80">
              {transitioningTo===3?<><Loader2 className="h-5 w-5 animate-spin"/>Carregando próxima etapa...</>:"Continuar para confirmação"}
            </button>
          </div>}
          {step === 3 && <div className="mt-6 space-y-4">
            <div>
              <h2 className="text-xl font-bold text-heading">3. Confirmação do balanço</h2>
              <p className="mt-1 text-sm md:text-base text-muted-foreground">Confira as diferenças de estoque e os valores calculados pelo custo cadastrado antes de confirmar.</p>
              <p className="mt-2 rounded-xl bg-secondary/60 p-3 text-sm md:text-base"><b>Motivo:</b> {reason} · <b>Operação:</b> {operation === "somar" ? "Somar ao saldo atual" : "Definir novo saldo total"}</p>
            </div>
            <div className="overflow-x-auto rounded-xl border border-border">
              <table className="w-full min-w-[680px] border-collapse text-sm md:text-base">
                <thead className="bg-secondary/70 text-xs md:text-sm uppercase tracking-wide text-muted-foreground"><tr>
                  <th className="px-3 py-3 text-left">Produto</th><th className="px-3 py-3 text-center">Saldo atual</th><th className="px-3 py-3 text-center">Qtd. informada</th><th className="px-3 py-3 text-center">Diferença</th><th className="px-3 py-3 text-right">Valor de custo</th>
                </tr></thead>
                <tbody>{visibleDrafts.map((draft) => {
                  const product = productsById.get(draft.productId);
                  if (!product) return null;
                  const value = Number(draft.quantity.trim().replace(",", ".")) || 0;
                  const nextStock = draft.mode === "somar" ? product.stock + value : value;
                  const difference = nextStock - product.stock;
                  const costValue = Math.abs(difference) * (Number(product.cost) || 0);
                  const unit = product.unit === "kg" ? "kg" : "un.";
                  const color = difference > 0 ? "text-emerald-600" : difference < 0 ? "text-red-600" : "text-muted-foreground";
                  return <tr key={draft.productId} className="border-t border-border/70">
                    <td className="px-3 py-3"><b>{product.name}</b><div className="text-xs md:text-sm text-muted-foreground">Código: {product.code}</div></td>
                    <td className="px-3 py-3 text-center">{product.stock} {unit}</td>
                    <td className="px-3 py-3 text-center">{value} {unit}</td>
                    <td className={"px-3 py-3 text-center font-bold " + color}>{difference > 0 ? "+" : ""}{difference} {unit}<div className="text-xs md:text-sm font-medium">{difference > 0 ? "Entrada" : difference < 0 ? "Saída" : "Sem alteração"}</div></td>
                    <td className={"px-3 py-3 text-right font-bold tabular-nums " + color}>{difference < 0 ? "−" : difference > 0 ? "+" : ""}R$ {costValue.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
            <DraftPagination total={drafts.length} page={safeDraftPage} onPageChange={setDraftPage} />
            <div className="flex flex-col-reverse gap-3 sm:flex-row">
              <button type="button" onClick={() => { setStep(2); setError(""); setMessage(""); }} disabled={saving} className="inline-flex items-center justify-center gap-2 rounded-xl bg-secondary px-4 py-3 font-semibold text-secondary-foreground"><ArrowLeft className="h-4 w-4" />Voltar para produtos</button>
              <button type="button" onClick={saveBatch} disabled={saving || drafts.length === 0} className="flex-1 rounded-xl bg-primary py-3.5 font-bold text-primary-foreground disabled:opacity-60">
                {saving ? <span className="inline-flex items-center justify-center gap-2"><span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent" />Processando balanço...</span> : "Confirmar balanço"}
              </button>
            </div>
            {saving && <p role="status" className="text-center text-sm md:text-base text-muted-foreground">Processando informações e atualizando o estoque. Aguarde...</p>}
            {error && <div role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm md:text-base text-destructive">{error}</div>}
          </div>}
        </section>
        ) : (
          <div className="glass flex items-center justify-between gap-4 p-5 md:p-6">
            <div>
              <h1 className="font-display text-xl tracking-wide text-heading md:text-2xl">BALANÇO DE ESTOQUE</h1>
              
            </div>
            <button type="button" onClick={() => { setShowForm(true); setStep(1); setDrafts([]); setImportedSpreadsheet(false); setReason(""); setOperation("somar"); setError(""); setMessage(""); setQuery(""); }} className="shrink-0 rounded-xl bg-primary px-5 py-3 font-bold text-primary-foreground">Novo +</button>
          </div>
        )}

        {!showForm && <section className="glass p-5 md:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"><History className="h-5 w-5" /></div>
              <h2 className="font-display text-xl text-heading">Histórico de ajustes</h2>
            </div>
            <details className="rounded-xl border border-border bg-secondary/30 px-3 py-2">
            <summary className="flex cursor-pointer select-none items-center gap-2 text-sm md:text-base font-semibold text-heading"><Filter className="h-4 w-4" />Filtrar</summary>
            <div className="mt-3 grid gap-3 rounded-xl border border-border bg-background p-3 sm:grid-cols-2 lg:grid-cols-4 sm:items-end">
              <label className="block text-sm md:text-base font-medium"><span className="mb-1 block">Tipo de balanço</span><select value={historyMode} onChange={(e) => setHistoryMode(e.target.value)} className="field w-full text-base md:text-lg"><option value="Todos">Todos os tipos</option><option value="somar">Somar ao saldo atual</option><option value="definir">Definir novo saldo total</option></select></label>
              <label className="block text-sm md:text-base font-medium"><span className="mb-1 block">Período</span><select value={dateMode} onChange={(e) => setDateMode(e.target.value as "month"|"custom")} className="field w-full text-base md:text-lg"><option value="month">Mês</option><option value="custom">Data personalizada</option></select></label>
              {dateMode === "month" ? <label className="block text-sm md:text-base font-medium"><span className="mb-1 block">Mês</span><input type="month" value={historyMonth} onChange={(e) => setHistoryMonth(e.target.value)} className="field w-full text-base md:text-lg" /></label> : <><label className="block text-sm md:text-base font-medium"><span className="mb-1 block">Data inicial</span><input type="date" value={historyFrom} onChange={(e) => setHistoryFrom(e.target.value)} className="field w-full text-base md:text-lg" /></label><label className="block text-sm md:text-base font-medium"><span className="mb-1 block">Data final</span><input type="date" value={historyTo} min={historyFrom || undefined} onChange={(e) => setHistoryTo(e.target.value)} className="field w-full text-base md:text-lg" /></label></>}
              <button type="button" onClick={() => { const d = new Date(); const month = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`; setHistoryMonth(month); setDateMode("month"); setHistoryFrom(`${month}-01`); setHistoryTo(`${month}-${String(new Date(d.getFullYear(),d.getMonth()+1,0).getDate()).padStart(2,"0")}`); setHistoryMode("Todos"); }} className="rounded-xl bg-secondary px-4 py-2.5 text-sm md:text-base font-semibold">Limpar filtro</button>
            </div>
            </details>
            </div>
          {history.length === 0 ? (
            <p className="mt-4 rounded-xl bg-secondary/50 p-4 text-sm md:text-base text-muted-foreground">Nenhum balanço registrado ainda.</p>
          ) : filteredHistory.length === 0 ? (
            <p className="mt-4 rounded-xl bg-secondary/50 p-4 text-sm md:text-base text-muted-foreground">Nenhum balanço encontrado nesse período.</p>
          ) : (
            <div className="mt-4 space-y-3">
              {filteredHistory.map((entry) => (
                <details key={entry.id} className="rounded-xl border border-border bg-background p-4">
                  <summary className="cursor-pointer list-none">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="font-semibold text-heading">{entry.reason}</div>
                        <div className="mt-1 text-xs md:text-sm text-muted-foreground">{fmtDate(entry.date)}{entry.operator ? ` · Operador: ${entry.operator}` : ""}</div>
                      </div>
                      <span className="rounded-full bg-secondary px-3 py-1 text-xs md:text-sm font-semibold text-secondary-foreground">{entry.items.length} produto(s)</span>
                    </div>
                  </summary>
                  <div className="mt-4 border-t border-border pt-3">
                    <div className="overflow-x-auto rounded-xl border border-border">
                      <table className="w-full min-w-[640px] table-fixed border-collapse text-sm md:text-base">
                        <thead className="bg-secondary/70 text-xs md:text-sm uppercase tracking-wide text-muted-foreground">
                          <tr>
                            <th className="w-[19%] px-2 py-3 text-center font-semibold">Código</th>
                            <th className="w-[27%] px-2 py-3 text-left font-semibold">Produto</th>
                            <th className="w-[14%] px-2 py-3 text-center font-semibold">Qtd. anterior</th>
                            <th className="w-[14%] px-2 py-3 text-center font-semibold">Operação ({entry.items.every((item) => item.mode === "somar") ? "Somar" : entry.items.every((item) => item.mode === "definir") ? "Definir" : "Individual"})</th>
                            <th className="w-[13%] px-2 py-3 text-center font-semibold">Variação</th>
                            <th className="w-[13%] px-2 py-3 text-center font-semibold">Saldo final</th>
                          </tr>
                        </thead>
                        <tbody>
                          {entry.items.map((item) => {
                            const difference = item.newStock - item.previousStock;
                            const unitLabel = item.unit === "kg" ? "kg" : "un.";
                            const variation = item.mode === "somar" ? Number(item.quantity) : difference;
                            return (
                              <tr key={item.productId} className="border-t border-border/70 align-top">
                                <td className="break-words px-2 py-3 text-center font-mono text-xs md:text-sm">{item.code}</td>
                                <td className="px-3 py-3">
                                  <div className="font-semibold text-foreground">{item.name}</div>
                                  {item.ref ? <div className="mt-1 text-xs md:text-sm text-muted-foreground">REF: {item.ref}</div> : null}
                                </td>
                                <td className="px-2 py-3 text-center tabular-nums">{item.previousStock} {unitLabel}</td>
                                <td className="px-3 py-3">
                                  <div className="text-muted-foreground">{item.mode === "somar" ? item.quantity : item.quantity} {unitLabel}</div>
                                </td>
                                <td className={`px-2 py-3 text-center font-bold tabular-nums ${variation > 0 ? "text-emerald-600" : variation < 0 ? "text-destructive" : "text-muted-foreground"}`}>
                                  {variation > 0 ? "+" : ""}{variation} {unitLabel}
                                </td>
                                <td className="px-2 py-3 text-center font-bold tabular-nums">{item.newStock} {unitLabel}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </details>
              ))}
            </div>
          )}
        </section>}
      </main>
    </div>
  );
}

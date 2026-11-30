import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { createRealtimeClient, type SealedLiveQuery } from "@neon/realtime/client";
import { AppHeader } from "@/components/AppHeader";
import { useStore, type StockMovement } from "@/lib/store";
import { ArrowLeft, ChevronDown, Filter, History, TrendingDown, TrendingUp, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const Route = createFileRoute("/movimentacoes-estoque")({
  head: () => ({ meta: [{ title: "MobFlow — Movimentações de estoque" }] }),
  component: MovimentacoesEstoque,
});

function localDateStartIso(value: string) {
  return new Date(value + "T00:00:00").toISOString();
}

function localDateEndIso(value: string) {
  const date = new Date(value + "T00:00:00");
  date.setDate(date.getDate() + 1);
  return date.toISOString();
}

function localDateKey(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return year + "-" + month + "-" + day;
}

type LiveMovementRow = {
  id: string; operationId: string; date: Date | string; type: string; productId: string | null;
  productCode: string | null; productName: string; unit: string; quantity: string | number;
  totalValue: string | number; stockBefore: string | number; stockAfter: string | number;
  delta: string | number; operator: string | null; details: string | null;
};
type MovementPage = { ok?: boolean; movements?: LiveMovementRow[]; nextCursor?: string | null; hasMore?: boolean; error?: string };

const operationLabels: Record<string, string> = {
  registration: "Cadastro", sale: "Venda", transfer: "Transferência", writeoff: "Baixa",
  adjustment: "Balanço", manual_adjustment: "Ajuste manual",
  receiving: "Recebimento", receipt: "Recebimento", entry: "Entrada",
};
const operationOptions = [
  ["Todas", "Todas as operações"], ["sale", "Venda"], ["transfer", "Transferência"],
  ["writeoff", "Baixa"], ["adjustment", "Balanço"], ["manual_adjustment", "Ajuste manual"],
  ["receiving", "Recebimento"], ["receipt", "Recebimento"], ["entry", "Entrada"], ["registration", "Cadastro"],
] as const;

function mapLiveMovement(row: LiveMovementRow): StockMovement {
  return {
    id: row.id, operationId: row.operationId, date: new Date(row.date).toISOString(),
    type: operationLabels[row.type] ?? row.type, productId: row.productId ?? "",
    productCode: row.productCode ?? undefined, productName: row.productName,
    unit: row.unit === "kg" ? "kg" : "un", quantity: Number(row.quantity),
    totalValue: Number(row.totalValue), stockBefore: Number(row.stockBefore),
    stockAfter: Number(row.stockAfter), delta: Number(row.delta),
    operator: row.operator ?? undefined, details: row.details ?? undefined,
  };
}

function MovimentacoesEstoque() {
  const navigate = useNavigate();
  const cachedMovements = useStore((s) => s.stockMovements ?? []);
  const [liveMovements, setLiveMovements] = useState<StockMovement[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [realtimeStatus, setRealtimeStatus] = useState<"connecting" | "loaded" | "live" | "error">("connecting");
  const [realtimeError, setRealtimeError] = useState("");
  const [operation, setOperation] = useState("Todas");
  const [direction, setDirection] = useState("Todas");
  const [fromDate, setFromDate] = useState(() => localDateKey(new Date()));
  const [toDate, setToDate] = useState(() => localDateKey(new Date()));
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selected, setSelected] = useState<StockMovement | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let stopped = false;
    let client: ReturnType<typeof createRealtimeClient> | null = null;
    let renewalTimer: ReturnType<typeof setTimeout> | null = null;
    let pollingTimer: ReturnType<typeof setInterval> | null = null;
    let lastSequence: string | null | undefined;
    let starting = false;

    const buildParams = (cursor?: string | null) => {
      const params = new URLSearchParams({ limit: "50" });
      if (operation !== "Todas") params.set("operation", operation);
      if (direction !== "Todas") params.set("direction", direction === "Entradas" ? "in" : direction === "Saídas" ? "out" : "neutral");
      if (debouncedSearch) params.set("q", debouncedSearch);
      if (fromDate) params.set("from", localDateStartIso(fromDate));
      if (toDate) params.set("to", localDateEndIso(toDate));
      if (cursor) params.set("cursor", cursor);
      return params;
    };

    const refreshMovements = async () => {
      const response = await fetch("/api/mobflow/stock-movements/list?" + buildParams().toString(), {
        method: "GET", credentials: "same-origin", cache: "no-store",
      });
      if (!response.ok) throw new Error("Falha ao consultar o histórico de estoque (HTTP " + response.status + ").");
      const body = await response.json() as MovementPage;
      if (!body.ok || !Array.isArray(body.movements)) throw new Error(body.error || "A API não retornou o histórico de estoque.");
      if (!stopped) {
        setLiveMovements(body.movements.map(mapLiveMovement));
        setNextCursor(typeof body.nextCursor === "string" ? body.nextCursor : null);
        setHasMore(body.hasMore === true);
        setRealtimeStatus((current) => current === "connecting" ? "loaded" : current);
        setRealtimeError("");
      }
    };

    const fetchSealedQuery = async (): Promise<SealedLiveQuery<{ last_sequence: string }>> => {
      const response = await fetch("/api/mobflow/stock-movements/live-query", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!response.ok) throw new Error("Falha ao iniciar histórico em tempo real (HTTP " + response.status + ").");
      return await response.json() as SealedLiveQuery<{ last_sequence: string }>;
    };

    const start = async () => {
      if (starting || stopped) return;
      starting = true;
      try {
        await refreshMovements();
        if (stopped) return;
        const url = import.meta.env["VITE_NEON_REALTIME_URL"];
        if (!url) {
          // Never bind the desktop app to a Preview Realtime endpoint.
          // Refresh only this filtered movement page through the authenticated API.
          setRealtimeStatus("loaded");
          setRealtimeError("Realtime não configurado; atualizando por consulta incremental.");
          if (!pollingTimer) {
            pollingTimer = window.setInterval(() => {
              if (!stopped && navigator.onLine) {
                void refreshMovements().catch((error) => {
                  if (!stopped) {
                    setRealtimeStatus("error");
                    setRealtimeError(error instanceof Error ? error.message : "Não foi possível atualizar o histórico.");
                  }
                });
              }
            }, 5000);
          }
          return;
        }
        const sealed = await fetchSealedQuery();
        if (stopped) return;
        client?.close();
        client = createRealtimeClient({ url, logLevel: import.meta.env.DEV ? "warn" : "error" });
        const subscription = client.subscribe(sealed);
        subscription.onChange((snapshot) => {
          const nextSequence = snapshot.data?.[0]?.last_sequence ?? null;
          if (lastSequence === undefined) {
            lastSequence = nextSequence;
            return;
          }
          if (nextSequence && nextSequence !== lastSequence) {
            lastSequence = nextSequence;
            // New events refresh only the current 50-row page. Older pages are
            // intentionally discarded so cursor boundaries cannot skip records.
            void refreshMovements().catch((error) => {
              if (!stopped) {
                setRealtimeStatus("error");
                setRealtimeError(error instanceof Error ? error.message : "Não foi possível atualizar o histórico.");
              }
            });
          }
        });
        subscription.onStateChange((state) => {
          if (state.status === "error") {
            setRealtimeStatus("error");
            setRealtimeError(state.error.message);
          } else if (state.status === "live") {
            setRealtimeStatus("live");
            setRealtimeError("");
          }
        });
        const renew = async () => {
          if (stopped) return;
          try {
            const next = await fetchSealedQuery();
            if (stopped) return;
            await subscription.renew(next);
            renewalTimer = setTimeout(() => { void renew(); }, Math.max(1000, next.expiresAt - Date.now() - 10_000));
          } catch (error) {
            if (!stopped) {
              setRealtimeStatus("error");
              setRealtimeError(error instanceof Error ? error.message : "Não foi possível renovar o histórico em tempo real.");
            }
          }
        };
        renewalTimer = setTimeout(() => { void renew(); }, Math.max(1000, sealed.expiresAt - Date.now() - 10_000));
      } catch (error) {
        if (!stopped) {
          setRealtimeStatus("error");
          setRealtimeError(error instanceof Error ? error.message : "Não foi possível carregar o histórico de estoque.");
        }
      } finally {
        starting = false;
      }
    };

    const onOnline = () => { void start(); };
    const onOffline = () => {
      if (pollingTimer) window.clearInterval(pollingTimer);
      pollingTimer = null;
      client?.close();
      client = null;
      setLiveMovements(null);
      setRealtimeStatus("error");
      setRealtimeError("Sem conexão. Exibindo o histórico local disponível.");
    };
    void start();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      stopped = true;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      if (renewalTimer) clearTimeout(renewalTimer);
      if (pollingTimer) window.clearInterval(pollingTimer);
      client?.close();
    };
  }, [operation, direction, fromDate, toDate, debouncedSearch]);

  const loadMore = async () => {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: "50", cursor: nextCursor });
      if (operation !== "Todas") params.set("operation", operation);
      if (direction !== "Todas") params.set("direction", direction === "Entradas" ? "in" : direction === "Saídas" ? "out" : "neutral");
      if (debouncedSearch) params.set("q", debouncedSearch);
      if (fromDate) params.set("from", localDateStartIso(fromDate));
      if (toDate) params.set("to", localDateEndIso(toDate));
      const response = await fetch("/api/mobflow/stock-movements/list?" + params.toString(), {
        method: "GET", credentials: "same-origin", cache: "no-store",
      });
      if (!response.ok) throw new Error("Não foi possível carregar a próxima página do histórico.");
      const body = await response.json() as MovementPage;
      if (!body.ok || !Array.isArray(body.movements)) throw new Error(body.error || "Resposta inválida do histórico.");
      const page = body.movements.map(mapLiveMovement);
      setLiveMovements((current) => {
        const merged = new Map((current ?? []).map((item) => [item.id, item]));
        for (const item of page) merged.set(item.id, item);
        return [...merged.values()];
      });
      setNextCursor(typeof body.nextCursor === "string" ? body.nextCursor : null);
      setHasMore(body.hasMore === true);
      setRealtimeError("");
    } catch (error) {
      setRealtimeError(error instanceof Error ? error.message : "Não foi possível carregar mais movimentações.");
    } finally {
      setLoadingMore(false);
    }
  };

  const isOffline = typeof navigator !== "undefined" && !navigator.onLine && liveMovements === null;
  const movements = isOffline || liveMovements === null ? cachedMovements : liveMovements;
  const operationTypes = useMemo(() => [...new Set([
    "Venda", "Transferência", "Baixa", "Balanço", "Recebimento", "Entrada",
    "Ajuste manual", "Cadastro", ...movements.map((m) => m.type),
  ])].sort((a, b) => a.localeCompare(b, "pt-BR")), [movements]);
  const filtered = useMemo(() => movements
    .filter((m) => operation === "Todas" || m.type === (operationLabels[operation] ?? operation))
    .filter((m) => direction === "Todas" || (direction === "Entradas" ? m.delta > 0 : direction === "Saídas" ? m.delta < 0 : m.delta === 0))
    .filter((m) => !fromDate || localDateKey(m.date) >= fromDate)
    .filter((m) => !toDate || localDateKey(m.date) <= toDate)
    .filter((m) => !debouncedSearch || `${m.productName} ${m.productCode ?? ""} ${m.operator ?? ""} ${m.details ?? ""}`.toLocaleLowerCase("pt-BR").includes(debouncedSearch.toLocaleLowerCase("pt-BR")))
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
  [movements, operation, direction, fromDate, toDate, debouncedSearch]);

  const clearFilters = () => {
    const today = localDateKey(new Date());
    setOperation("Todas"); setDirection("Todas"); setFromDate(today); setToDate(today); setSearch("");
  };
  const formatMoney = (value: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value || 0);
  const formatQuantity = (value: number, unit: "un" | "kg") => `${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 }).format(value)} ${unit}`;
  const formatDate = (value: string, seconds = false) => `${new Date(value).toLocaleDateString("pt-BR")} ${new Date(value).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) })}`;

  return (
    <div className="mfb-in min-h-screen bg-sky-50/35 p-4 md:p-6 xl:px-8 xl:py-8">
      <AppHeader />
      <main className="mx-auto max-w-screen-2xl space-y-5 pt-16">
        <button type="button" onClick={() => navigate({ to: "/operacoes" })} className="inline-flex items-center gap-2 rounded-xl border bg-white px-4 py-2.5 font-semibold text-heading hover:bg-muted">
          <ArrowLeft className="h-4 w-4" /> Voltar para Operações
        </button>

        <section className="rounded-2xl bg-white p-5 ring-1 ring-border md:p-7">
          <div className="flex items-center gap-3">
            <div className="grid h-12 w-12 place-items-center rounded-xl bg-green-600/10 text-green-700"><History className="h-6 w-6" /></div>
            <div className="min-w-0">
              <h1 className="text-2xl font-extrabold text-heading md:text-3xl">Movimentações de estoque</h1>
              <p className="mt-1 text-sm md:text-base text-muted-foreground">Consulte entradas, saídas e ajustes registrados no estoque.</p>
            </div>
          </div>
        </section>

        <section className="rounded-2xl bg-white p-4 ring-1 ring-border md:p-6">
          <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)} className="mb-4 flex w-full items-center justify-between gap-2 font-bold text-heading"><span className="inline-flex items-center gap-2"><Filter className="h-5 w-5" /> Filtrar movimentações</span><ChevronDown className={`h-5 w-5 transition-transform ${filtersOpen ? "rotate-180" : ""}`} /></button>
          {filtersOpen && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="space-y-1.5 text-sm md:text-base font-medium text-heading">Operação
              <select value={operation} onChange={(e) => setOperation(e.target.value)} className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm md:text-base">
                {operationOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="space-y-1.5 text-sm md:text-base font-medium text-heading">Movimento
              <select value={direction} onChange={(e) => setDirection(e.target.value)} className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm md:text-base">
                <option value="Todas">Entradas e saídas</option><option value="Entradas">Somente entradas</option><option value="Saídas">Somente saídas</option><option value="Sem alteração">Sem alteração de saldo</option>
              </select>
            </label>
            <label className="space-y-1.5 text-sm md:text-base font-medium text-heading">Produto, código ou operador
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Digite para pesquisar" className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm md:text-base" />
            </label>
            <label className="space-y-1.5 text-sm md:text-base font-medium text-heading">Data inicial
              <input type="date" value={fromDate} max={toDate || undefined} onChange={(e) => setFromDate(e.target.value)} className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm md:text-base" />
            </label>
            <label className="space-y-1.5 text-sm md:text-base font-medium text-heading">Data final
              <input type="date" value={toDate} min={fromDate || undefined} onChange={(e) => setToDate(e.target.value)} className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm md:text-base" />
            </label>
            <div className="flex items-end"><button type="button" onClick={clearFilters} className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border px-4 font-semibold hover:bg-muted"><X className="h-4 w-4" /> Limpar filtros</button></div>
          </div>}
        </section>

        <section className="rounded-2xl bg-white p-4 ring-1 ring-border md:p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold text-heading">Histórico</h2>
              <span className={realtimeStatus === "live" ? "rounded-full bg-green-100 px-2 py-1 text-xs font-semibold text-green-800" : realtimeStatus === "error" ? "rounded-full bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800" : "rounded-full bg-secondary px-2 py-1 text-xs font-semibold text-muted-foreground"}>
                {realtimeStatus === "live" ? "Ao vivo" : realtimeStatus === "error" ? "Sem conexão ao vivo" : realtimeStatus === "loaded" ? "Histórico carregado" : "Carregando histórico…"}
              </span>
            </div>
            <span className="rounded-full bg-secondary px-3 py-1 text-sm md:text-base font-semibold text-muted-foreground">{filtered.length} registro(s) carregado(s)</span>
          </div>
          {realtimeError && <p role="status" className="mb-3 text-sm text-amber-700">{realtimeError}. {liveMovements === null ? "Exibindo os dados locais disponíveis." : ""}</p>}
          {filtered.length === 0 ? <div className="rounded-xl border border-dashed p-8 text-center text-sm md:text-base text-muted-foreground">{movements.length === 0 ? "Ainda não há movimentações registradas para esta empresa." : "Nenhum registro corresponde aos filtros selecionados."}</div> : <div className="overflow-x-auto rounded-xl border">
            <Table>
              <TableHeader><TableRow>
                <TableHead className="whitespace-nowrap">Data e hora</TableHead><TableHead>Operação</TableHead><TableHead>Produto</TableHead><TableHead className="whitespace-nowrap text-right">Quantidade</TableHead><TableHead className="whitespace-nowrap text-right">Valor total</TableHead><TableHead className="whitespace-nowrap text-right">Estoque antes</TableHead><TableHead className="whitespace-nowrap text-right">Estoque depois</TableHead><TableHead className="whitespace-nowrap text-right">Variação</TableHead>
              </TableRow></TableHeader>
              <TableBody>{filtered.map((m) => <TableRow key={m.id} className="cursor-pointer hover:bg-muted/50" onClick={() => setSelected(m)}>
                <TableCell className="whitespace-nowrap">{formatDate(m.date)}</TableCell>
                <TableCell className="whitespace-nowrap">{m.type}</TableCell>
                <TableCell className="min-w-40"><div className="font-medium">{m.productName}</div>{m.productCode && <div className="text-xs md:text-sm text-muted-foreground">Cód. {m.productCode}</div>}</TableCell>
                <TableCell className="whitespace-nowrap text-right">{formatQuantity(m.quantity, m.unit)}</TableCell>
                <TableCell className="whitespace-nowrap text-right">{formatMoney(m.totalValue)}</TableCell>
                <TableCell className="whitespace-nowrap text-right">{formatQuantity(m.stockBefore, m.unit)}</TableCell>
                <TableCell className="whitespace-nowrap text-right font-semibold">{formatQuantity(m.stockAfter, m.unit)}</TableCell>
                <TableCell className={`whitespace-nowrap text-right font-bold ${m.delta > 0 ? "text-green-700" : m.delta < 0 ? "text-red-600" : "text-muted-foreground"}`}>{m.delta > 0 ? "+" : ""}{formatQuantity(m.delta, m.unit)} {m.delta > 0 ? <TrendingUp className="ml-1 inline h-4 w-4" /> : m.delta < 0 ? <TrendingDown className="ml-1 inline h-4 w-4" /> : null}</TableCell>
              </TableRow>)}</TableBody>
            </Table>
          </div>}
          {!isOffline && liveMovements !== null && hasMore && <div className="flex flex-col items-center gap-2 pt-4">
            <p className="text-xs text-muted-foreground">Exibindo {liveMovements.length.toLocaleString("pt-BR")} movimentações desta consulta</p>
            <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="rounded-xl bg-secondary px-4 py-2.5 text-sm font-semibold text-secondary-foreground ring-1 ring-border hover:bg-accent disabled:opacity-50">
              {loadingMore ? "Carregando…" : "Carregar mais 50 movimentações"}
            </button>
          </div>}
        </section>

        <Dialog open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null); }}>
          <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
            {selected && <>
              <DialogHeader><DialogTitle>Detalhes da movimentação</DialogTitle><DialogDescription>Registro individual para consulta.</DialogDescription></DialogHeader>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Data e hora</p><p className="mt-1 font-semibold">{formatDate(selected.date, true)}</p></div>
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Tipo de operação</p><p className="mt-1 font-semibold">{selected.type}</p></div>
                <div className="rounded-lg bg-muted/40 p-3 sm:col-span-2"><p className="text-xs md:text-sm text-muted-foreground">Produto</p><p className="mt-1 font-semibold">{selected.productName}</p>{selected.productCode && <p className="text-sm md:text-base text-muted-foreground">Código: {selected.productCode}</p>}</div>
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Quantidade movimentada</p><p className="mt-1 font-semibold">{formatQuantity(selected.quantity, selected.unit)}</p></div>
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Valor total</p><p className="mt-1 font-semibold">{formatMoney(selected.totalValue)}</p></div>
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Estoque antes</p><p className="mt-1 font-semibold">{formatQuantity(selected.stockBefore, selected.unit)}</p></div>
                <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs md:text-sm text-muted-foreground">Estoque depois</p><p className="mt-1 font-semibold">{formatQuantity(selected.stockAfter, selected.unit)}</p></div>
                <div className="rounded-lg border p-3 sm:col-span-2"><p className="text-xs md:text-sm text-muted-foreground">Variação final</p><p className={`mt-1 text-lg font-extrabold ${selected.delta > 0 ? "text-green-700" : selected.delta < 0 ? "text-red-600" : "text-muted-foreground"}`}>{selected.delta > 0 ? "+" : ""}{formatQuantity(selected.delta, selected.unit)}</p></div>
                {selected.operator && <div className="rounded-lg bg-muted/40 p-3 sm:col-span-2"><p className="text-xs md:text-sm text-muted-foreground">Operador</p><p className="mt-1 font-semibold">{selected.operator}</p></div>}
                {selected.details && <div className="rounded-lg bg-muted/40 p-3 sm:col-span-2"><p className="text-xs md:text-sm text-muted-foreground">Referência</p><p className="mt-1 text-sm md:text-base">{selected.details}</p></div>}
                <div className="text-xs md:text-sm text-muted-foreground sm:col-span-2">Identificador: {selected.operationId}</div>
              </div>
            </>}
          </DialogContent>
        </Dialog>
      </main>
    </div>
  );
}

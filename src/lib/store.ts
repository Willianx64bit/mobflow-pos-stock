import { useSyncExternalStore } from "react";
import { BarcodeFormat, QRCodeWriter } from "@zxing/library";
import { subscribeToTenantEvents } from "@/lib/neon-realtime";
import { SyncOutbox, createSyncCommand, flushSyncOutbox, pullSyncEvents, runIncrementalSync } from "@/lib/sync-outbox";
import { applySyncEventsToState, UnsupportedSyncEventError } from "@/lib/sync-event-apply";
import { buildDesktopStockCatalogPage } from "@/lib/desktop-stock-inventory";
import { commitOfflineCatalogSync, getOfflineCatalogStatus, getOfflineCatalogSyncState, readOfflineCatalog, readPendingOfflineCatalog, replaceOfflineCatalog, upsertOfflineCatalogProduct, upsertOfflineCatalogProducts, removeOfflineCatalogProduct, writeOfflineCatalogPage } from "@/lib/product-catalog";
import { refreshOfflineProductSearchIndex, syncOfflineProductSearchDelta } from "@/lib/product-search";

function recordDesktopHydrationStage(stage: string, status: "started" | "success" | "failed", detail?: string) {
  if (!isDesktopRuntime()) return;
  const entry = { at: new Date().toISOString(), stage, status, ...(detail ? { detail: detail.slice(0, 240) } : {}) };
  try {
    const key = "mobflow-desktop-login-diagnostics";
    const previous = JSON.parse(localStorage.getItem(key) || "[]");
    const entries = Array.isArray(previous) ? previous : [];
    entries.push(entry);
    localStorage.setItem(key, JSON.stringify(entries.slice(-40)));
  } catch { /* Diagnostics must never interrupt data hydration. */ }
  console.info("[MobFlow Desktop Hydration]", entry);
}

export type Product = { id: string; version?: number; active?: boolean; code: string; barcodes?: string[]; ref?: string | undefined; name: string; price: number; cost?: number | undefined; stock: number; minStock: number; category: string; unit: "un" | "kg"; photo?: string | undefined; photoObjectKey?: string | undefined };
export type StockCatalogSummary = { total: number; active: number; inactive: number; lowStock: number; inventoryValue: number };
export type StockCatalogPage = { products: Product[]; hasMore: boolean; nextCursor: string | null; summary: StockCatalogSummary | null };
export type StockProductDetails = { cost: number; unitsSold: number; salesCount: number; revenue: number; costTotal: number; grossProfit: number };
// The stock export negative filter is pushed to Neon, matching the official web catalog.
export type StockCatalogFilters = { q?: string; category?: string; active?: "all" | "active" | "inactive"; stock?: "all" | "low" | "zero" | "positive" | "negative"; cursor?: string | null; includeSummary?: boolean; limit?: number; requireNeon?: boolean };

const normalizeProductUnit = (unit: unknown): "kg" | "un" => {
  const value = String(unit ?? "").trim().toLowerCase();
  return ["kg", "quilo", "quilograma", "peso", "weight", "kg/g"].includes(value) ? "kg" : "un";
};

// Keep the EXE's Neon stock-page mapper aligned with the official web catalog projection.
const mapCatalogSearchProduct = (raw: Record<string, unknown>): Product => ({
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
  unit: normalizeProductUnit(raw["unit"]),
  active: raw["active"] !== false,
  photoObjectKey: typeof raw["photoObjectKey"] === "string" ? raw["photoObjectKey"] : undefined,
  photo: typeof raw["photoObjectKey"] === "string" ? `/api/mobflow/product-photo?productId=${encodeURIComponent(String(raw["id"]))}` : undefined,
});
export type Promotion = { id: string; productId: string; productName: string; originalPrice: number; promoPrice: number; startsAt: string; endsAt: string; version?: number; updatedAt?: string; eventId?: string };
export type PromotionEvent = { event_id: string; sequence: string; entity_id: string; payload: { operation?: "create" | "update" | "delete"; promotionId?: string; version?: number; promotion?: Record<string, unknown> }; created_at: string };
export type CartItem = { productId: string; qty: number };
export type Payment = "Dinheiro" | "Cartão" | "Pix" | "Fiado";
export type AppSettings = { companyName: string; companyCnpj?: string | undefined; companyPhone?: string | undefined; companyStreet?: string | undefined; companyNumber?: string | undefined; companyCep?: string | undefined; companyComplement?: string | undefined; companyNeighborhood?: string | undefined; companyCity?: string | undefined; companyState?: string | undefined; companyLogo?: string | undefined; companyLogoObjectKey?: string | undefined; pixKey?: string | undefined; pixKeyType?: "telefone" | "cpf" | "cnpj" | "email" | "aleatoria" | undefined };
export type FiadoPayment = { value: number; date: string; method?: "cash" | "card" | "pix"; idempotencyKey?: string; syncStatus?: "pending" | "synced" };
export type Sale = { id: string; date: string; cashSessionId?: string; items: { productId?: string; name: string; price: number; cost?: number | undefined; qty: number; unit?: "un" | "kg" | undefined }[]; total: number; profit?: number; subtotal?: number; discount?: number; discountType?: "R$" | "%"; payment: Payment; received?: number | undefined; customer?: string | undefined; cpf?: string | undefined; seller?: string | undefined; sellerUsername?: string | undefined; paid?: boolean; paidAt?: string | undefined; payments?: FiadoPayment[] | undefined; hiddenFromFiado?: boolean; syncStatus?: "pending" | "synced" };
export type ReceivingItem = { productId: string; name: string; code?: string | undefined; barcodes?: string[] | undefined; expected: number; received?: number | undefined; expiry?: string | undefined; unit: "un" | "kg" };
export type Supplier = { name: string; cnpj?: string | undefined };
export type BusinessContact = { id: string; type: "Fornecedor" | "Cliente"; name: string; document?: string; phone?: string; cep?: string; street?: string; number?: string; neighborhood?: string; city?: string; state?: string };
export type ReceivingExtra = { productId: string; name: string; received: number; expiry?: string; unit: "un" | "kg" };
export type ReceivingNote = {
  id: string;
  number: string;
  supplier: string;
  supplierCnpj?: string | undefined;
  date: string;
  items: ReceivingItem[];
  extras?: ReceivingExtra[];
  status: "pendente" | "analisando" | "conferido" | "divergente" | "aceito" | "rejeitado";
  decisions?: Record<string, "aceitar" | "devolver">;
  decisionCompleted?: boolean;
  actionCompleted?: boolean;
  stockReleased?: boolean;
  source?: "manual";
};
export type StockAdjustmentItem = { productId: string; code: string; ref?: string; name: string; unit: "un" | "kg"; mode: "somar" | "definir"; quantity: number; previousStock: number; newStock: number };
export type StockAdjustment = { id: string; date: string; reason: string; operator?: string | undefined; items: StockAdjustmentItem[] };
export type StockWriteoffItem = { productId: string; code: string; ref?: string; name: string; unit: "un" | "kg"; quantity: number; previousStock: number; newStock: number; costMode: "compra" | "venda" | "media"; unitCost: number; totalCost: number };
export type StockWriteoff = { id: string; number: string; date: string; reason: "Perda" | "Consumo" | "Doação"; donationDestination?: string | undefined; costMode: "compra" | "venda" | "media"; operator?: string | undefined; items: StockWriteoffItem[]; document?: any; accessKey?: string };
export type StockTransfer = { id: string; number: string; date: string; reason: "Transferência de produtos, Vendas"; destinationName: string; destinationDocument?: string | undefined; destinationPhone?: string | undefined; destinationStreet?: string | undefined; destinationNumber?: string | undefined; destinationCep?: string | undefined; destinationNeighborhood?: string | undefined; destinationCity?: string | undefined; destinationState?: string | undefined; costMode: "compra" | "venda" | "media"; operator?: string | undefined; items: StockWriteoffItem[]; document?: any; accessKey?: string };
type CashSession = { id: string; openedAt: string; openedBy: string; operatorUsername?: string | undefined; openingAmount: number; status: "open" | "closed"; closedAt?: string | undefined; closedBy?: string | undefined; countedCash?: number | undefined; expectedCash?: number | undefined; difference?: number | undefined; note?: string | undefined };
export type CashMovement = { id: string; sessionId: string; type: "sangria" | "reforco"; amount: number; reason: string; operator: string; date: string };
export type Conference = {
  id: string;
  name: string;
  date: string;
  status: "aberta" | "finalizada";
  counts: Record<string, number>;
  unknown: string[];
  adjusted?: boolean;
  receivingId?: string;
  expiries?: Record<string, string>;
  extraCounts?: Record<string, number>;
  extraExpiries?: Record<string, string>;
};

type ManualExpiry = { id: string; productId: string; name: string; quantity: number; expiry: string; unit: "un" | "kg" };
export type StockMovement = { id: string; operationId: string; date: string; type: string; productId: string; productCode?: string | undefined; productName: string; unit: "un" | "kg"; quantity: number; totalValue: number; stockBefore: number; stockAfter: number; delta: number; operator?: string | undefined; details?: string | undefined; legacy?: boolean };
export type State = { contacts: BusinessContact[]; products: Product[]; cart: CartItem[]; sales: Sale[]; stockMovements: StockMovement[]; cashSessions: CashSession[]; cashMovements: CashMovement[]; conferences: Conference[]; receiving: ReceivingNote[]; manualExpiries: ManualExpiry[]; stockAdjustments: StockAdjustment[]; stockWriteoffs: StockWriteoff[]; stockTransfers: StockTransfer[]; promotions: Promotion[]; suppliers: Supplier[]; settings: AppSettings };

const ENVIRONMENT_ID = import.meta.env["VITE_MOBFLOW_ENVIRONMENT_ID"]?.trim() || "";
const STORAGE_NAMESPACE = ENVIRONMENT_ID ? `mobflow:${ENVIRONMENT_ID}` : "mobflow";
const KEY = `${STORAGE_NAMESPACE}:v1`;
const tenantStateKey = (tenantId: string) => `${KEY}:${tenantId}`;
let activeStateKey = KEY;
const OWNER_KEY = `${STORAGE_NAMESPACE}:owner`;
const OUTBOX_BACKUP_KEY = `${STORAGE_NAMESPACE}:sync-outbox-backup`;
const OFFLINE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const offlineCacheTimestampKey = (tenantId: string) => `${STORAGE_NAMESPACE}:last-sync:${tenantId}`;
const uid = () => Math.random().toString(36).slice(2, 10);
const currentOperator = () => typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || undefined : undefined;
const movementEntry = (input: Omit<StockMovement, "id" | "operator"> & { id?: string; operator?: string }): StockMovement => ({ ...input, id: input.id ?? uid(), operator: input.operator ?? currentOperator() });

const emptyState = (): State => ({
  contacts: [],
  products: [],
  cart: [],
  sales: [],
  stockMovements: [],
  cashSessions: [],
  cashMovements: [],
  conferences: [],
  receiving: [],
  manualExpiries: [],
  stockAdjustments: [],
  stockWriteoffs: [],
  stockTransfers: [],
  promotions: [],
  suppliers: [],
  settings: { companyName: "" },
});

let state: State = emptyState();
let receivingDraftPersistTimer: ReturnType<typeof setTimeout> | null = null;
let loaded = false;
let cloudReady = false;
let catalogStorageReady = false;
let catalogReadAuthoritative = false;
let hydrating: Promise<void> | null = null;
let catalogRefreshBarrier: Promise<void> | null = null;
let realtimeOwnerId: string | null = null;
let cloudAccountId: string | null = null;
let lastCloudUpdatedAt: string | null = null;
let lastSyncedState: State | null = null;
let persistQueue: Promise<void> = Promise.resolve();
let persistRequested = false;
let persistWorker: Promise<void> | null = null;
let stopRealtimeSubscription: (() => void) | null = null;
let syncFallbackInFlight = false;
let syncInFlight: Promise<{ sent: number; failed: number; pending: number; applied: number; cursor: string; hasMore: boolean; reconciliationRequired?: boolean; reconciliationReason?: string; lastError?: string }> | null = null;
let syncRefreshPending = false;
let refreshAfterPersist = false;
let syncWakeListenersInstalled = false;
let realtimeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let realtimeCatchupTimer: ReturnType<typeof setInterval> | null = null;
// Incremented whenever a cloud event arrives while a persistence request is in flight.
let realtimeRevision = 0;
const listeners = new Set<() => void>();
const syncOutbox = new SyncOutbox();
let outboxFlushInFlight: Promise<Awaited<ReturnType<typeof flushSyncOutbox>>> | null = null;
let lastDomainCommandPromise: Promise<void> | null = null;

function flushDesktopOutbox(tenantId: string) {
  if (outboxFlushInFlight) return outboxFlushInFlight;
  const running = flushSyncOutbox(syncOutbox, tenantId);
  const shared = running.finally(() => {
    if (outboxFlushInFlight === shared) outboxFlushInFlight = null;
  });
  outboxFlushInFlight = shared;
  return shared;
}
// Keep the command cutover fail-closed until the Neon snapshot bootstrap has relational projections.
const incrementalSyncEnabled = () =>
  import.meta.env["VITE_MOBFLOW_INCREMENTAL_SYNC"] === "true" &&
  import.meta.env["VITE_MOBFLOW_INCREMENTAL_BOOTSTRAP_READY"] === "true";

function isDesktopRuntime() {
  return typeof window !== "undefined" &&
    typeof (window as Window & { mobflowDesktop?: unknown }).mobflowDesktop !== "undefined";
}

function isDesktopOffline() {
  // navigator.onLine is only a network-interface hint; it can be false even
  // while the MobFlow cloud endpoints are reachable from the Electron process.
  return isDesktopRuntime() &&
    typeof sessionStorage !== "undefined" &&
    sessionStorage.getItem("mobflow-desktop-offline") === "1";
}

export function isOfflineMode() {
  if (typeof window === "undefined") return false;
  return sessionStorage.getItem("mobflow-desktop-offline") === "1" ||
    isDesktopOffline() ||
    (isDesktopRuntime() && !cloudReady);
}

const cloneState = (value: State): State => JSON.parse(JSON.stringify(value));
// When Neon owns the relational catalog, never JSON-clone 10k–100k cached
// products just to build an app-state snapshot that will immediately omit them.
function cloneCloudSnapshot(value: State): State {
  const catalogIsRelational = import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon" &&
    Array.isArray(lastSyncedState?.products) && lastSyncedState.products.length === 0;
  return cloneState(catalogIsRelational ? { ...value, products: [] } : value);
}
const isCashSessionForOperator = (session: CashSession, username: string) => {
  const expected = username.trim().toLocaleLowerCase();
  return !!expected && (session.operatorUsername?.trim().toLocaleLowerCase() === expected || session.openedBy.trim().toLocaleLowerCase() === expected);
};

function mergeConcurrentState(base: State | null, local: State, remote: State): State {
  const mergeById = <T extends { id: string }>(left: T[], right: T[]) => {
    const map = new Map(right.map((x) => [x.id, x]));
    for (const item of left) if (!map.has(item.id)) map.set(item.id, item);
    return Array.from(map.values());
  };
  // Three-way merge preserves intentional deletions instead of reintroducing
  // stale records from the remote snapshot after a version conflict.

  const mergeSalesById = (localItems: Sale[] = [], remoteItems: Sale[] = []) => {
    return mergeById(localItems, remoteItems).map((sale) => {
      const localSale = localItems.find((item) => item.id === sale.id);
      const remoteSale = remoteItems.find((item) => item.id === sale.id);
      if (!localSale || !remoteSale) return sale;
      const remotePayments = remoteSale.payments ?? [];
      const paymentsByKey = new Map(remotePayments.filter((payment) => payment.idempotencyKey).map((payment) => [payment.idempotencyKey!, { ...payment, syncStatus: "synced" as const }]));
      const unkeyedPayments = remotePayments.filter((payment) => !payment.idempotencyKey);
      for (const payment of localSale.payments ?? []) {
        if (!payment.idempotencyKey) continue;
        if (!paymentsByKey.has(payment.idempotencyKey) && payment.syncStatus === "pending") paymentsByKey.set(payment.idempotencyKey, payment);
      }
      const payments = [...unkeyedPayments, ...paymentsByKey.values()];
      const paidTotal = payments.reduce((sum, payment) => sum + payment.value, 0);
      return { ...remoteSale, payments, paid: paidTotal >= remoteSale.total - 0.005, paidAt: paidTotal >= remoteSale.total - 0.005 ? (remoteSale.paidAt ?? localSale.paidAt) : undefined };
    });
  };
  const mergeByIdWithDeletions = <T extends { id: string }>(baseItems: T[] = [], localItems: T[] = [], remoteItems: T[] = []) => {
    const baseMap = new Map(baseItems.map((item) => [item.id, item]));
    const localMap = new Map(localItems.map((item) => [item.id, item]));
    const remoteMap = new Map(remoteItems.map((item) => [item.id, item]));
    const ids = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
    const merged: T[] = [];
    for (const id of ids) {
      const baseItem = baseMap.get(id);
      const localItem = localMap.get(id);
      const remoteItem = remoteMap.get(id);
      if (baseItem && !localItem) {
        if (remoteItem && JSON.stringify(remoteItem) !== JSON.stringify(baseItem)) merged.push(remoteItem);
        continue;
      }
      if (baseItem && !remoteItem) {
        if (localItem && JSON.stringify(localItem) !== JSON.stringify(baseItem)) merged.push(localItem);
        continue;
      }
      const item = remoteItem ?? localItem;
      if (item) merged.push(item);
    }
    return merged;
  };
  // Promotions are relational records in Neon. Use a three-way merge so a
  // locally observed deletion is not resurrected by an unchanged stale app_state snapshot.
  const mergePromotions = (baseItems: Promotion[] = [], localItems: Promotion[] = [], remoteItems: Promotion[] = []) => {
    const baseMap = new Map(baseItems.map((item) => [item.id, item]));
    const localMap = new Map(localItems.map((item) => [item.id, item]));
    const remoteMap = new Map(remoteItems.map((item) => [item.id, item]));
    const ids = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
    const merged: Promotion[] = [];
    for (const id of ids) {
      const baseItem = baseMap.get(id);
      const localItem = localMap.get(id);
      const remoteItem = remoteMap.get(id);
      if (baseItem && !localItem) {
        if (remoteItem && (remoteItem.version ?? 0) > (baseItem.version ?? 0)) merged.push(remoteItem);
        continue;
      }
      if (baseItem && !remoteItem) {
        if (localItem && (localItem.version ?? 0) > (baseItem.version ?? 0)) merged.push(localItem);
        continue;
      }
      if (!baseItem) {
        const item = remoteItem ?? localItem;
        if (item) merged.push(item);
        continue;
      }
      if (localItem && remoteItem) {
        merged.push((localItem.version ?? 0) > (remoteItem.version ?? 0) ? localItem : remoteItem);
      } else if (localItem ?? remoteItem) {
        merged.push((localItem ?? remoteItem)!);
      }
    }
    return merged;
  };
  if (!base) return { ...remote, ...local, products: local.products, sales: mergeSalesById(local.sales, remote.sales), stockMovements: mergeById(local.stockMovements ?? [], remote.stockMovements ?? []), conferences: mergeById(local.conferences ?? [], remote.conferences ?? []), receiving: mergeById(local.receiving ?? [], remote.receiving ?? []), manualExpiries: mergeById(local.manualExpiries ?? [], remote.manualExpiries ?? []), stockAdjustments: mergeById(local.stockAdjustments ?? [], remote.stockAdjustments ?? []), stockWriteoffs: mergeById(local.stockWriteoffs ?? [], remote.stockWriteoffs ?? []), stockTransfers: mergeById(local.stockTransfers ?? [], remote.stockTransfers ?? []), promotions: mergePromotions([], local.promotions ?? [], remote.promotions ?? []), cashSessions: mergeById(local.cashSessions ?? [], remote.cashSessions ?? []), cashMovements: mergeById(local.cashMovements ?? [], remote.cashMovements ?? []), suppliers: remote.suppliers ?? local.suppliers };
  const stockMovements = mergeById(local.stockMovements ?? [], remote.stockMovements ?? []);
  const baseMovementIds = new Set((base.stockMovements ?? []).map((movement) => movement.id));
  const newMovementDeltas = new Map<string, number>();
  for (const movement of stockMovements) {
    if (movement.legacy || baseMovementIds.has(movement.id)) continue;
    newMovementDeltas.set(movement.productId, (newMovementDeltas.get(movement.productId) ?? 0) + movement.delta);
  }
  const remoteProducts = import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon"
    ? local.products
    : Array.isArray(remote.products) && remote.products.length ? remote.products : local.products;
  const products = remoteProducts.map((rp) => {
    const bp = base.products.find((p) => p.id === rp.id);
    const lp = local.products.find((p) => p.id === rp.id);
    if (!lp || !bp) return rp;
    const movementDelta = newMovementDeltas.get(rp.id);
    if (movementDelta !== undefined) return { ...rp, stock: Math.round((bp.stock + movementDelta) * 1000) / 1000 };
    const localStockChanged = lp.stock !== bp.stock;
    const remoteStockChanged = rp.stock !== bp.stock;
    if (localStockChanged && remoteStockChanged) {
      // The same stock update can arrive through both local state and Realtime.
      // If both sides already have the same value, use the server value instead
      // of applying the identical delta twice.
      if (lp.stock === rp.stock) return rp;
      return { ...rp, stock: Math.round((bp.stock + (lp.stock - bp.stock) + (rp.stock - bp.stock)) * 1000) / 1000 };
    }
    if (localStockChanged && !remoteStockChanged) return lp;
    return rp;
  });
  // In Neon catalog mode, the relational tenant catalog is authoritative. Never resurrect
  // cached products that are absent from the server response (including products deleted
  // from this company or left in an old full-state snapshot).
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon") {
    for (const lp of local.products) if (!remoteProducts.some((p) => p.id === lp.id)) products.push(lp);
  }
  return {
    ...remote,
    products,
    stockMovements,
    sales: mergeSalesById(local.sales, remote.sales),
    cashSessions: mergeById(local.cashSessions ?? [], remote.cashSessions ?? []),
    cashMovements: mergeById(local.cashMovements ?? [], remote.cashMovements ?? []),
    conferences: mergeById(local.conferences, remote.conferences),
    receiving: mergeById(local.receiving, remote.receiving),
    manualExpiries: mergeByIdWithDeletions(base.manualExpiries ?? [], local.manualExpiries ?? [], remote.manualExpiries ?? []),
    stockAdjustments: mergeById(local.stockAdjustments ?? [], remote.stockAdjustments ?? []),
    stockWriteoffs: mergeById(local.stockWriteoffs ?? [], remote.stockWriteoffs ?? []),
    stockTransfers: mergeById(local.stockTransfers ?? [], remote.stockTransfers ?? []),
    promotions: mergeById(local.promotions ?? [], remote.promotions ?? []),
    contacts: (() => { const map = new Map((remote.contacts ?? []).map((c) => [c.id, c])); for (const c of local.contacts ?? []) if (!map.has(c.id)) map.set(c.id, c); return Array.from(map.values()); })(),
    suppliers: (() => {
      const map = new Map(remote.suppliers.map((s) => [s.name.toLowerCase(), s]));
      for (const s of local.suppliers) if (!map.has(s.name.toLowerCase())) map.set(s.name.toLowerCase(), s);
      return Array.from(map.values());
    })(),
    cart: local.cart,
    settings: local.settings,
  };
}

function limitStockMovementCache(movements: StockMovement[] = []) {
  return [...movements]
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime() || b.id.localeCompare(a.id))
    .slice(0, 50);
}

function persistLocalState() {
  try {
    state.stockMovements = limitStockMovementCache(state.stockMovements ?? []);
    localStorage.setItem(activeStateKey, JSON.stringify(catalogStorageReady ? { ...state, products: [] } : state));
  } catch {}
}

async function persistCatalogDelta(previous: Product[], next: Product[]) {
  const tenantId = cloudAccountId ?? (typeof localStorage !== "undefined" ? localStorage.getItem(OWNER_KEY) : null);
  if (!tenantId || typeof indexedDB === "undefined" || previous === next) return;
  const writes: Promise<void>[] = [];
  // Stock/price deltas preserve catalog order. Fast-path that common case
  // without allocating two 100k-entry Maps on every sale or stock event.
  if (previous.length === next.length) {
    let sameOrder = true;
    const changedProducts: Product[] = [];
    const searchDeltas: Array<{ previous?: Product; next?: Product }> = [];
    for (let index = 0; index < next.length; index += 1) {
      const oldProduct = previous[index];
      const newProduct = next[index];
      if (!oldProduct || !newProduct || oldProduct.id !== newProduct.id) {
        sameOrder = false;
        break;
      }
      if (oldProduct !== newProduct) {
        changedProducts.push(newProduct);
        searchDeltas.push({ previous: oldProduct, next: newProduct });
      }
    }
    if (sameOrder) {
      if (changedProducts.length) {
        await upsertOfflineCatalogProducts(tenantId, changedProducts);
        void syncOfflineProductSearchDelta(tenantId, searchDeltas).catch((error) => console.warn("[MobFlow Offline Search] Delta do índice não foi aplicada:", error));
      }
      return;
    }
  }
  // Insertions, deletions and reordered imports use the full diff fallback.
  const before = new Map(previous.map((product) => [product.id, product]));
  const after = new Map(next.map((product) => [product.id, product]));
  const searchDeltas: Array<{ previous?: Product; next?: Product }> = [];
  for (const [id, product] of after) {
    const oldProduct = before.get(id);
    if (!oldProduct || oldProduct !== product) {
      // Batched below in one IndexedDB transaction.
      searchDeltas.push({ ...(oldProduct ? { previous: oldProduct } : {}), next: product });
    }
  }
  for (const [id, product] of before) {
    if (!after.has(id)) {
      writes.push(removeOfflineCatalogProduct(tenantId, id));
      searchDeltas.push({ previous: product });
    }
  }
  const changedProducts = [...after.values()].filter((product) => {
    const oldProduct = before.get(product.id);
    return !oldProduct || oldProduct !== product;
  });
  if (changedProducts.length) await upsertOfflineCatalogProducts(tenantId, changedProducts);
  const removedIds = [...before.keys()].filter((id) => !after.has(id));
  if (removedIds.length) await Promise.all(removedIds.map((id) => removeOfflineCatalogProduct(tenantId, id)));
  if (searchDeltas.length) void syncOfflineProductSearchDelta(tenantId, searchDeltas).catch((error) => console.warn("[MobFlow Offline Search] Atualização do índice não concluída:", error));
}
function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const raw = localStorage.getItem(activeStateKey);
    if (raw) state = { ...state, ...JSON.parse(raw) };
    // The cache key is tenant-scoped (mobflow:v1:<accountId>), and the
    // authenticated account is resolved before this cache is loaded. Keep the
    // last verified catalog visible while Neon is being reached or offline.
    state.products = state.products.map((p) => ({ ...p, unit: normalizeProductUnit(p.unit) }));
    normalizeState();
    persistLocalState();
  } catch {}
}
function normalizeState() {
  state.contacts = Array.isArray(state.contacts) ? state.contacts : [];
  state.products = Array.isArray(state.products) ? state.products : [];
  state.cart = Array.isArray(state.cart) ? state.cart : [];
  state.sales = Array.isArray(state.sales) ? state.sales : [];
  state.cashSessions = Array.isArray(state.cashSessions) ? state.cashSessions : [];
  state.cashMovements = Array.isArray(state.cashMovements) ? state.cashMovements : [];
  state.conferences = Array.isArray(state.conferences) ? state.conferences : [];
  state.receiving = Array.isArray(state.receiving) ? state.receiving : [];
  state.manualExpiries = Array.isArray(state.manualExpiries) ? state.manualExpiries : [];
  state.stockAdjustments = Array.isArray(state.stockAdjustments) ? state.stockAdjustments : [];
  state.stockWriteoffs = Array.isArray(state.stockWriteoffs) ? state.stockWriteoffs : [];
  state.stockTransfers = Array.isArray(state.stockTransfers) ? state.stockTransfers : [];
  state.promotions = Array.isArray(state.promotions) ? state.promotions : [];
  state.suppliers = Array.isArray(state.suppliers) ? state.suppliers : [];
  state.stockMovements = limitStockMovementCache(Array.isArray(state.stockMovements) ? state.stockMovements : []);
  // A non-empty local cache is the latest ledger page. Do not rebuild older
  // legacy candidates from every sale/adjustment and let them displace real rows.
  const hasCachedMovementHistory = state.stockMovements.length > 0;
  // Build a read-only bridge for historical operations created before the ledger existed.
  // Legacy rows are explicitly marked so they never participate in stock delta reconciliation.
  const knownMovementIds = new Set(state.stockMovements.map((movement) => movement.id));
  const hasRelationalLegacyMovement = (operationId: string, productId: string) =>
    state.stockMovements.some((movement) => movement.operationId === operationId && movement.productId === productId);
  const legacyCandidates: StockMovement[] = [];
  for (const sale of hasCachedMovementHistory ? [] : state.sales) {
    if (state.stockMovements.some((movement) => movement.operationId === sale.id && !movement.legacy)) continue;
    (sale.items ?? []).forEach((item, index) => {
      const product = state.products.find((p) => p.id === item.productId) ?? state.products.find((p) => p.name.trim().toLocaleLowerCase() === item.name.trim().toLocaleLowerCase());
      const productId = product?.id ?? `legacy-product:${item.name.trim().toLocaleLowerCase()}`;
      if (hasRelationalLegacyMovement(sale.id, productId)) return;
      const id = `legacy:sale:${sale.id}:${productId}:${index}`;
      if (knownMovementIds.has(id)) return;
      legacyCandidates.push({ id, operationId: sale.id, date: sale.date, type: "Venda", productId, productCode: product?.code, productName: item.name, unit: item.unit === "kg" ? "kg" : product?.unit ?? "un", quantity: item.qty, totalValue: Math.round(item.price * item.qty * 100) / 100, stockBefore: 0, stockAfter: 0, delta: -item.qty, operator: sale.seller, details: `Venda histórica ${sale.id}`, legacy: true });
    });
  }
  for (const adjustment of hasCachedMovementHistory ? [] : state.stockAdjustments) {
    if (state.stockMovements.some((movement) => movement.operationId === adjustment.id && !movement.legacy)) continue;
    for (const item of adjustment.items) {
      if (hasRelationalLegacyMovement(adjustment.id, item.productId)) continue;
      const id = `legacy:adjustment:${adjustment.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      const delta = item.newStock - item.previousStock;
      legacyCandidates.push({ id, operationId: adjustment.id, date: adjustment.date, type: /balanço/i.test(adjustment.reason) ? "Balanço" : "Ajuste de estoque", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: Math.abs(delta), totalValue: Math.round(Math.abs(delta) * (state.products.find((p) => p.id === item.productId)?.price ?? 0) * 100) / 100, stockBefore: item.previousStock, stockAfter: item.newStock, delta, operator: adjustment.operator, details: adjustment.reason, legacy: true });
    }
  }
  for (const writeoff of hasCachedMovementHistory ? [] : state.stockWriteoffs) {
    if (state.stockMovements.some((movement) => movement.operationId === writeoff.id && !movement.legacy)) continue;
    for (const item of writeoff.items) {
      if (hasRelationalLegacyMovement(writeoff.id, item.productId)) continue;
      const id = `legacy:writeoff:${writeoff.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      legacyCandidates.push({ id, operationId: writeoff.id, date: writeoff.date, type: "Baixa", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, operator: writeoff.operator, details: `${writeoff.number} · ${writeoff.reason}`, legacy: true });
    }
  }
  for (const transfer of hasCachedMovementHistory ? [] : state.stockTransfers) {
    if (state.stockMovements.some((movement) => movement.operationId === transfer.id && !movement.legacy)) continue;
    for (const item of transfer.items) {
      if (hasRelationalLegacyMovement(transfer.id, item.productId)) continue;
      const id = `legacy:transfer:${transfer.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      legacyCandidates.push({ id, operationId: transfer.id, date: transfer.date, type: "Transferência", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, operator: transfer.operator, details: `${transfer.number} · Destino: ${transfer.destinationName}`, legacy: true });
    }
  }
  for (const note of hasCachedMovementHistory ? [] : state.receiving) {
    if (!note.stockReleased || state.stockMovements.some((movement) => movement.operationId === note.id && !movement.legacy)) continue;
    const lines = [...note.items, ...(note.extras ?? [])];
    const totals = new Map<string, { quantity: number; name: string; unit: "un" | "kg" }>();
    for (const line of lines) {
      if (note.decisions && note.decisions[line.productId] === "devolver") continue;
      const quantity = "received" in line ? (line.received ?? ("expected" in line ? line.expected : 0)) : 0;
      if (quantity <= 0) continue;
      const previous = totals.get(line.productId);
      totals.set(line.productId, { quantity: (previous?.quantity ?? 0) + quantity, name: line.name, unit: line.unit });
    }
    for (const [productId, line] of totals) {
      if (hasRelationalLegacyMovement(note.id, productId)) continue;
      const id = `legacy:receiving:${note.id}:${productId}`;
      if (knownMovementIds.has(id)) continue;
      const product = state.products.find((p) => p.id === productId);
      legacyCandidates.push({ id, operationId: note.id, date: note.date, type: "Recebimento", productId, productCode: product?.code, productName: line.name, unit: line.unit, quantity: line.quantity, totalValue: Math.round(line.quantity * (product?.price ?? 0) * 100) / 100, stockBefore: 0, stockAfter: 0, delta: line.quantity, details: `Nota ${note.number} · ${note.supplier}`, legacy: true });
    }
  }
  // Reconstruct missing legacy stock snapshots backwards from the current product balance.
  const legacyByProduct = new Map<string, StockMovement[]>();
  for (const movement of legacyCandidates) legacyByProduct.set(movement.productId, [...(legacyByProduct.get(movement.productId) ?? []), movement]);
  for (const [productId, movements] of legacyByProduct) {
    const product = state.products.find((p) => p.id === productId);
    let runningStock = product?.stock ?? 0;
    for (const movement of movements.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())) {
      if (movement.stockBefore === 0 && movement.stockAfter === 0) {
        movement.stockAfter = runningStock;
        movement.stockBefore = Math.round((runningStock - movement.delta) * 1000) / 1000;
      }
      runningStock = Math.round((runningStock - movement.delta) * 1000) / 1000;
    }
  }
  state.stockMovements = limitStockMovementCache([...legacyCandidates, ...state.stockMovements]);
  state.cashSessions = Array.isArray(state.cashSessions) ? state.cashSessions : [];
  state.cashMovements = Array.isArray(state.cashMovements) ? state.cashMovements : [];
  state.conferences = Array.isArray(state.conferences) ? state.conferences : [];
  state.receiving = Array.isArray(state.receiving) ? state.receiving : [];
  state.manualExpiries = Array.isArray(state.manualExpiries) ? state.manualExpiries : [];
  state.stockAdjustments = Array.isArray(state.stockAdjustments) ? state.stockAdjustments : [];
  state.stockWriteoffs = Array.isArray(state.stockWriteoffs) ? state.stockWriteoffs : [];
  state.stockTransfers = Array.isArray(state.stockTransfers) ? state.stockTransfers : [];
  state.promotions = Array.isArray(state.promotions) ? state.promotions : [];
  const legacyManual = state.receiving.filter((n) => n.source === "manual");
  if (legacyManual.length) {
    const knownIds = new Set(state.manualExpiries.map((e) => e.id));
    state.manualExpiries = [...state.manualExpiries, ...legacyManual.filter((n) => !knownIds.has(n.id)).flatMap((n) => n.items.filter((i) => !!i.expiry).map((i) => ({ id: n.id, productId: i.productId, name: i.name, quantity: i.received ?? i.expected, expiry: i.expiry!, unit: i.unit })))];
    state.receiving = state.receiving.filter((n) => n.source !== "manual");
  }
  state.suppliers = Array.isArray(state.suppliers) ? state.suppliers : [];
  state.settings = state.settings && typeof state.settings === "object"
    ? state.settings
    : { companyName: "" };
  // Keep the company name as the visible caption, but do not store an embedded
  // image in the shared state. A multi-megabyte base64 logo made every cloud
  // write time out and blocked stock movement synchronization.
  delete state.settings.companyLogo;
}

type MobFlowApiBody = {
  ok?: boolean;
  accountId?: string;
  state?: unknown;
  updatedAt?: string | null;
  syncCursor?: string;
  privateContactIds?: string[];
  record?: unknown;
  promotions?: unknown;
  events?: unknown;
  promotion?: unknown;
  ids?: unknown[];
  status?: string;
  remoteState?: unknown;
  remoteUpdatedAt?: string | null;
  error?: string;
  movements?: unknown;
  products?: unknown;
  product?: unknown;
  hasMore?: unknown;
  nextCursor?: unknown;
  summary?: unknown;
  details?: unknown;
  cost?: unknown;
  session?: unknown;
  data?: unknown;
};

async function callMobFlowApi(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const body = await response.json().catch(() => ({})) as MobFlowApiBody;
  return { response, body };

}
async function refreshDesktopStockMovementCache() {
  if (!isDesktopRuntime()) return;
  const result = await callMobFlowApi("/api/mobflow/stock-movements/list?limit=50", { cache: "no-store" });
  if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.movements)) return;
  const labels: Record<string, string> = {
    registration: "Cadastro", sale: "Venda", transfer: "Transferência", writeoff: "Baixa",
    adjustment: "Balanço", manual_adjustment: "Ajuste manual",
    receiving: "Recebimento", receipt: "Recebimento", entry: "Entrada",
  };
  const movements = (result.body.movements as Record<string, unknown>[]).map((row): StockMovement => {
    const id = String(row["id"] ?? "");
    const type = String(row["type"] ?? "");
    return {
      id,
      operationId: String(row["operationId"] ?? ""),
      date: String(row["date"] ?? ""),
      type: labels[type] ?? type,
      productId: String(row["productId"] ?? `legacy-product:${id}`),
      productCode: typeof row["productCode"] === "string" ? row["productCode"] : undefined,
      productName: String(row["productName"] ?? ""),
      unit: row["unit"] === "kg" ? "kg" : "un",
      quantity: Number(row["quantity"] ?? 0),
      totalValue: Number(row["totalValue"] ?? 0),
      stockBefore: Number(row["stockBefore"] ?? 0),
      stockAfter: Number(row["stockAfter"] ?? 0),
      delta: Number(row["delta"] ?? 0),
      operator: typeof row["operator"] === "string" ? row["operator"] : undefined,
      details: typeof row["details"] === "string" ? row["details"] : undefined,
    };
  }).filter((movement) => movement.id && movement.productName);
  if (!movements.length) return;
  state = { ...state, stockMovements: limitStockMovementCache(movements) };
  // These are already-confirmed ledger rows, not newly queued local operations.
  // Advance the reconciliation baseline so their deltas are never replayed.
  if (lastSyncedState) {
    lastSyncedState = { ...lastSyncedState, stockMovements: state.stockMovements };
  }
  persistLocalState();
  listeners.forEach((listener) => listener());
}

async function loadPrivateData(contactIds: string[] = []) {
  const settingsResult = await callMobFlowApi("/api/mobflow/private-data?kind=settings");
  if (!settingsResult.response.ok || settingsResult.body.ok !== true) throw new Error("Não foi possível recuperar as configurações privadas.");
  const contacts = await Promise.all(contactIds.map(async (id) => {
    const result = await callMobFlowApi("/api/mobflow/private-data?kind=contact&id=" + encodeURIComponent(id));
    if (!result.response.ok || result.body.ok !== true || !result.body.record) throw new Error("Não foi possível recuperar um contato da empresa.");
    return result.body.record as BusinessContact;
  }));
  return { contacts, settings: settingsResult.body.record as AppSettings };
}
async function savePrivateRecord(kind: "contact" | "settings", id: string | undefined, value: Record<string, unknown>) {
  const result = await callMobFlowApi("/api/mobflow/private-data?kind=" + kind, { method: "PATCH", body: JSON.stringify({ id, value }) });
  if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao salvar dados privados."));
  return result.body.record;
}
async function removePrivateContact(id: string) {
  const result = await callMobFlowApi("/api/mobflow/private-data?kind=contact&id=" + encodeURIComponent(id), { method: "DELETE" });
  if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao excluir contato."));
}
async function persistReceivingRecord(note: ReceivingNote) {
  const result = await callMobFlowApi("/api/mobflow/receiving", { method: "POST", body: JSON.stringify({ action: "save", note }) });
  if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao salvar recebimento."));
}
async function deleteReceivingRecord(id: string) {
  const result = await callMobFlowApi("/api/mobflow/receiving", { method: "POST", body: JSON.stringify({ action: "delete", receivingId: id }) });
  if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao excluir recebimento."));
}
async function persistReceivingConference(conference: Conference) {
  const result = await callMobFlowApi("/api/mobflow/receiving", { method: "POST", body: JSON.stringify({ action: "save_conference", conference }) });
  if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao salvar conferência do recebimento."));
}

function readOutboxBackup(): import("@/lib/sync-outbox").SyncCommand[] {
  try {
    const value = JSON.parse(localStorage.getItem(OUTBOX_BACKUP_KEY) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function writeOutboxBackup(commands: import("@/lib/sync-outbox").SyncCommand[]) {
  try {
    if (commands.length) localStorage.setItem(OUTBOX_BACKUP_KEY, JSON.stringify(commands));
    else localStorage.removeItem(OUTBOX_BACKUP_KEY);
    return true;
  } catch { return false; }
}

async function restoreOutboxBackup(tenantId: string) {
  const commands = readOutboxBackup();
  const remaining: import("@/lib/sync-outbox").SyncCommand[] = [];
  for (const command of commands) {
    if (command.tenantId !== tenantId) { remaining.push(command); continue; }
    try { await syncOutbox.enqueue(command); }
    catch { remaining.push(command); }
  }
  writeOutboxBackup(remaining);
}

function isDesktopTransportUnavailable(response?: Response): boolean {
  if (!response) return true;
  return response.headers.get("x-mobflow-local-proxy-error") === "1";
}

function enqueueDomainCommand(domain: "sales" | "cash" | "stock" | "receivables", payload: Record<string, unknown>, options?: { requireOnline?: boolean | undefined }): boolean {
  if (typeof window === "undefined") return false;

  // Importações e operações marcadas como online-only must never enter the
  // desktop outbox. Validate the authenticated tenant and commit remotely first.
  if (options?.requireOnline) {
    const tenantId = cloudAccountId ?? localStorage.getItem(OWNER_KEY);
    if (!tenantId) return false;
    try {
      const idempotencyKey = typeof payload["idempotencyKey"] === "string"
        ? String(payload["idempotencyKey"])
        : crypto.randomUUID();
      const stablePayload = { ...payload, idempotencyKey };
      const command = createSyncCommand({ tenantId, domain, payload: stablePayload, idempotencyKey });
      lastDomainCommandPromise = (async () => {
        const session = await callMobFlowApi("/api/mobflow/session-context", { cache: "no-store" });
        if (!session.response.ok || session.body.ok !== true || session.body.accountId !== tenantId) {
          throw new Error("A importação exige uma conexão ativa e uma sessão válida no Neon. Nenhuma operação foi colocada na fila offline.");
        }
        if (isDesktopRuntime()) {
          cloudReady = true;
          cloudAccountId = tenantId;
          sessionStorage.removeItem("mobflow-desktop-offline");
          window.dispatchEvent(new Event("mobflow-offline-state-changed"));
        }
        const result = await callMobFlowApi(command.endpoint, {
          method: "POST",
          body: JSON.stringify(stablePayload),
          cache: "no-store",
        });
        if (!result.response.ok || result.body.ok !== true) {
          throw new Error(String(result.body.error ?? "O Neon não confirmou a operação importada."));
        }
        if (incrementalSyncEnabled()) {
          void syncNow().catch((error) => console.warn("[MobFlow Sync] Atualização após lote importado adiada:", error));
        } else {
          await hydrateStore().catch(() => undefined);
        }
      })();
      void lastDomainCommandPromise.catch((error) => console.error("[MobFlow Online-only] Operação importada não confirmada:", error));
      return true;
    } catch (error) {
      console.error("[MobFlow Online-only] Não foi possível preparar a operação:", error);
      return false;
    }
  }

  if (isDesktopRuntime()) {
    const tenantId = localStorage.getItem(OWNER_KEY);
    if (!tenantId) return false;
    try {
      const idempotencyKey = typeof payload["idempotencyKey"] === "string"
        ? String(payload["idempotencyKey"])
        : crypto.randomUUID();
      const stablePayload = { ...payload, idempotencyKey };
      const command = createSyncCommand({ tenantId, domain, payload: stablePayload, idempotencyKey });
      const endpoint = command.endpoint;

      // Decide using an authenticated Neon API request, never navigator.onLine.
      // Try the transaction directly first. If the connection drops after commit,
      // the same idempotency key makes the local retry safe against duplicates.
      lastDomainCommandPromise = (async () => {
        let sessionResponse: Response | undefined;
        try {
          const session = await callMobFlowApi("/api/mobflow/session-context", { cache: "no-store" });
          sessionResponse = session.response;
          if (isDesktopTransportUnavailable(session.response)) throw new TypeError("Neon indisponível");
          if (!session.response.ok || session.body.ok !== true ||
              typeof session.body.accountId !== "string" || session.body.accountId !== tenantId) {
            throw new Error(String(session.body.error ?? "A sessão autenticada da empresa não foi confirmada pelo Neon."));
          }
          cloudReady = true;
          cloudAccountId = tenantId;
          sessionStorage.removeItem("mobflow-desktop-offline");
          window.dispatchEvent(new Event("mobflow-offline-state-changed"));

          const result = await callMobFlowApi(endpoint, {
            method: "POST",
            body: JSON.stringify(stablePayload),
            cache: "no-store",
          });
          if (isDesktopTransportUnavailable(result.response)) throw new TypeError("Conexão com Neon interrompida");
          if (!result.response.ok || result.body.ok !== true) {
            throw new Error(String(result.body.error ?? result.body.message ?? `Neon rejeitou a operação (HTTP ${result.response.status}).`));
          }
          // The transaction and its sync event are committed atomically in Neon.
          // Pull by the durable cursor instead of re-downloading the full company snapshot
          // after every sale, cash or stock command.
          void syncNow().catch((error) => console.warn("[MobFlow Sync] Cursor pull deferred after committed command:", error));
          if (domain === "sales") {
            const saleId = String(stablePayload["saleId"] ?? "");
            if (saleId) set({ sales: state.sales.map((sale) => sale.id === saleId ? { ...sale, syncStatus: "synced" } : sale) }, { persist: false });
          }
          if (domain === "receivables") {
            const saleId = String(stablePayload["saleId"] ?? "");
            if (saleId) set({ sales: state.sales.map((sale) => sale.id === saleId
              ? { ...sale, payments: (sale.payments ?? []).map((payment) => payment.idempotencyKey === idempotencyKey ? { ...payment, syncStatus: "synced" } : payment) }
              : sale) }, { persist: false });
          }
          return;
        } catch (error) {
          // Only transport failures fall back to local storage. Auth and business
          // validation errors are real server responses and must reach the operator.
          const transportFailure = error instanceof TypeError ||
            (sessionResponse ? isDesktopTransportUnavailable(sessionResponse) : true);
          if (!transportFailure) throw error;
        }

        const backup = readOutboxBackup().filter((item) => item.id !== command.id);
        if (!writeOutboxBackup([...backup, command])) throw new Error("Não foi possível guardar a operação localmente.");
        await syncOutbox.enqueue(command);
        writeOutboxBackup(readOutboxBackup().filter((item) => item.id !== command.id));
        sessionStorage.setItem("mobflow-desktop-offline", "1");
        window.dispatchEvent(new Event("mobflow-offline-state-changed"));
        // A later authenticated connectivity probe will resume this command.
      })();
      void lastDomainCommandPromise.catch((error) => console.error("[MobFlow Transaction] Operação não confirmada:", error));
      return true;
    } catch (error) {
      console.error("[MobFlow Transaction] Não foi possível preparar a operação:", error);
      return false;
    }
  }


  // Until incremental events are approved, online critical operations go straight
  // to their transactional Neon endpoints.
  if (!incrementalSyncEnabled()) {
    const idempotencyKey = typeof payload["idempotencyKey"] === "string"
      ? String(payload["idempotencyKey"])
      : crypto.randomUUID();
    const body = { ...payload, idempotencyKey };
    const endpoint = domain === "cash" ? "/api/mobflow/cash" : domain === "sales" ? "/api/mobflow/sales" : domain === "stock" ? "/api/mobflow/stock" : "/api/mobflow/receivables";
    lastDomainCommandPromise = (async () => {
      const result = await callMobFlowApi(endpoint, { method: "POST", body: JSON.stringify(body) });
      if (!result.response.ok || result.body.ok !== true) {
        throw new Error(String(result.body.error ?? "O Neon não confirmou a operação."));
      }
      // The relational transaction is the source of truth. Refresh the
      // snapshot after commit so the UI uses the server-generated values.
      await hydrateStore().catch(() => undefined);
    })();
    void lastDomainCommandPromise.catch((error) => console.warn("[MobFlow Neon] Operation was not confirmed:", error));
    return true;
  }
  const tenantId = cloudAccountId ?? localStorage.getItem(OWNER_KEY);
  if (!tenantId) return false;
  try {
    const command = createSyncCommand({ tenantId, domain, payload });
    // Persist synchronously before exposing the optimistic UI state.
    const backup = readOutboxBackup().filter((item) => item.id !== command.id);
    if (!writeOutboxBackup([...backup, command])) return false;
    lastDomainCommandPromise = syncOutbox.enqueue(command).then(async () => {
      writeOutboxBackup(readOutboxBackup().filter((item) => item.id !== command.id));
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        throw new Error("Sem conexão. A operação ficou pendente e ainda não foi confirmada pelo servidor.");
      }
      const result = await syncNow();
      if (result.failed > 0 || result.pending > 0) {
        throw new Error("O servidor ainda não confirmou a operação. Ela permanece na fila para nova tentativa.");
      }
    });
    void lastDomainCommandPromise.catch((error) => {
      console.warn("[MobFlow Sync] Server confirmation pending; command retained in outbox.", error);
    });
    return true;
  } catch (error) {
    console.error("[MobFlow Sync] Could not create command; operation was not sent.", error);
    return false;
  }
}

/** Waits for the most recently queued domain operation to be committed by Neon. */
export async function confirmLastDomainCommand(): Promise<void> {
  const pending = lastDomainCommandPromise;
  lastDomainCommandPromise = null;
  if (!pending) throw new Error("A operação não entrou na fila de sincronização e não foi enviada ao servidor.");
  await pending;
}

let desktopCatalogRefreshInFlight: Promise<Product[]> | null = null;
let desktopCatalogRefreshTenantId: string | null = null;
let desktopCatalogRefreshAt = 0;

async function fetchDesktopAuthoritativeCatalog(tenantId: string): Promise<Product[]> {
  const productsById = new Map<string, Product>();
  const fetchStatus = async (active: "true" | "false") => {
    let cursor: string | null = null;
    for (let page = 0; page < 2000; page += 1) {
      const params = new URLSearchParams({ limit: "500", active });
      if (cursor) params.set("cursor", cursor);
      const { response, body } = await callMobFlowApi("/api/mobflow/products?" + params.toString());
      if (!response.ok || body.ok !== true || !Array.isArray(body.products) || typeof body.hasMore !== "boolean") {
        throw new Error(String(body.error ?? "Não foi possível confirmar todas as páginas do catálogo no Neon."));
      }
      for (const raw of body.products as any[]) {
        const id = typeof raw?.id === "string" ? raw.id : "";
        if (!id || productsById.has(id)) {
          throw new Error("O Neon retornou um produto sem ID ou repetido; o cache anterior foi preservado.");
        }
        const product: Product = {
          id,
          version: Number(raw.version ?? 1),
          code: String(raw.code ?? ""),
          barcodes: Array.isArray(raw.barcodes) ? raw.barcodes.map(String) : [],
          ref: typeof raw.ref === "string" ? raw.ref : undefined,
          name: String(raw.name ?? ""),
          price: Number(raw.price ?? 0),
          cost: Number(raw.cost ?? 0),
          stock: Number(raw.stock ?? 0),
          minStock: Number(raw.minStock ?? 0),
          category: String(raw.category ?? ""),
          unit: normalizeProductUnit(raw.unit),
          active: raw.active !== false,
          photoObjectKey: typeof raw.photoObjectKey === "string" ? raw.photoObjectKey : undefined,
          photo: typeof raw.photoObjectKey === "string" ? `/api/mobflow/product-photo?productId=${encodeURIComponent(id)}` : undefined,
        };
        if (!product.code || !product.name || ![product.price, product.cost, product.stock, product.minStock, product.version].every(Number.isFinite)) {
          throw new Error("O Neon retornou dados incompletos no catálogo; o cache anterior foi preservado.");
        }
        productsById.set(id, product);
      }
      if (body.hasMore !== true) return;
      if (typeof body.nextCursor !== "string" || !body.nextCursor || body.nextCursor === cursor || body.products.length === 0) {
        throw new Error("A paginação do catálogo não avançou corretamente; o cache anterior foi preservado.");
      }
      cursor = body.nextCursor;
    }
    throw new Error("O catálogo ultrapassou o limite seguro de páginas; o cache anterior foi preservado.");
  };

  await Promise.all([fetchStatus("true"), fetchStatus("false")]);
  const products = [...productsById.values()];
  if (!products.length) throw new Error("O Neon retornou um catálogo vazio; o cache anterior foi preservado.");

  // Publish the new IndexedDB generation only after both active and inactive
  // pages have been fetched and validated. A failed/incomplete download never
  // replaces the last complete offline catalog.
  await replaceOfflineCatalog(tenantId, (async function* () {
    for (let index = 0; index < products.length; index += 500) {
      yield products.slice(index, index + 500);
    }
  })());
  void refreshOfflineProductSearchIndex(tenantId).catch((error) =>
    console.warn("[MobFlow Offline Search] Full index rebuild after catalog refresh was not completed:", error),
  );
  catalogStorageReady = true;
  desktopCatalogRefreshTenantId = tenantId;
  desktopCatalogRefreshAt = Date.now();
  return products;
}

async function loadDesktopInventoryProducts(): Promise<Product[]> {
  const tenantId = cloudAccountId ?? (typeof localStorage !== "undefined" ? localStorage.getItem(OWNER_KEY) : null);
  let cachedProducts: Product[] = [];
  if (tenantId) {
    try {
      const cached = await readOfflineCatalog(tenantId);
      if (cached.hasCatalog && cached.products.length) {
        cachedProducts = cached.products.map((product) => ({
          ...product,
          unit: normalizeProductUnit(product.unit),
          photo: product.photoObjectKey ? `/api/mobflow/product-photo?productId=${encodeURIComponent(product.id)}` : undefined,
        }));
      }
    } catch (error) {
      console.warn("[MobFlow Desktop Inventory] Local catalog read failed; trying the authenticated catalog endpoint.", error);
    }
  }

  // Online inventory reads must not trust an old IndexedDB generation as the
  // source of truth. Refresh from every Neon page, then atomically replace the
  // tenant-scoped cache; offline reads continue using the last committed copy.
  if (!isDesktopOffline() && cloudReady && tenantId) {
    if (desktopCatalogRefreshInFlight && desktopCatalogRefreshTenantId === tenantId) {
      return desktopCatalogRefreshInFlight;
    }
    if (cachedProducts.length && desktopCatalogRefreshTenantId === tenantId &&
        Date.now() - desktopCatalogRefreshAt < 120_000) {
      return cachedProducts;
    }
    const refresh = fetchDesktopAuthoritativeCatalog(tenantId);
    desktopCatalogRefreshInFlight = refresh;
    desktopCatalogRefreshTenantId = tenantId;
    try {
      return await refresh;
    } catch (error) {
      console.error("[MobFlow Desktop Inventory] Full Neon catalog refresh failed; preserving the last verified local catalog.", error);
      if (cachedProducts.length) return cachedProducts;
      throw error;
    } finally {
      if (desktopCatalogRefreshInFlight === refresh) desktopCatalogRefreshInFlight = null;
    }
  }

  if (cachedProducts.length) return cachedProducts;
  if (!isDesktopOffline() && cloudReady) {
    const products = await readPreviewNeonCatalog(state.products ?? [], "full", true);
    if (products.length) return products;
  }
  if (state.products.length) return state.products;
  throw new Error("O catálogo local ainda não está disponível. Conecte-se à internet para sincronizar os produtos antes de abrir o inventário.");
}

async function readPreviewNeonCatalog(fallbackProducts: Product[], mode: "full" | "realtime" = "full", includeInactive = false, activeFilter?: "true" | "false"): Promise<Product[]> {
  if (mode === "full" && !activeFilter) catalogReadAuthoritative = false;
  if (includeInactive) {
    const [activeProducts, inactiveProducts] = await Promise.all([
      readPreviewNeonCatalog(fallbackProducts, "full", false, "true"),
      readPreviewNeonCatalog(fallbackProducts, "full", false, "false"),
    ]);
    return [...activeProducts, ...inactiveProducts];
  }
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon") {
    if (mode === "full" && !activeFilter) catalogReadAuthoritative = fallbackProducts.length > 0;
    return activeFilter === "false" ? [] : fallbackProducts;
  }
  try {
    // A complete catalog sync is checkpointed after every API page. If the app
    // closes or the network drops, the next run resumes from the saved cursor.
    const shouldStage = mode === "full" && !activeFilter && typeof localStorage !== "undefined";
    const tenantId = shouldStage ? (cloudAccountId ?? localStorage.getItem(OWNER_KEY)) : null;
    const resumeState = tenantId
      ? await getOfflineCatalogSyncState(tenantId)
      : { pending: false, cursor: null, count: 0, complete: false };
    const products: Product[] = [];
    if (tenantId && resumeState.pending) {
      const pending = await readPendingOfflineCatalog(tenantId);
      products.push(...pending.map((product) => ({
        ...product,
        unit: normalizeProductUnit(product.unit),
        photo: product.photoObjectKey ? `/api/mobflow/product-photo?productId=${encodeURIComponent(product.id)}` : undefined,
      })));
    }
    const existing = new Map(fallbackProducts.map((product) => [product.id, product]));
    let cursor: string | null = resumeState.pending ? resumeState.cursor : null;

    // The last page may have been saved immediately before the app closed.
    // Commit that complete generation without downloading it again.
    if (tenantId && resumeState.complete) {
      const committedCount = await commitOfflineCatalogSync(tenantId);
      catalogStorageReady = committedCount > 0;
      catalogReadAuthoritative = committedCount > 0;
      persistLocalState();
      return products;
    }

    for (let page = 0; page < 2000; page += 1) {
      const query = new URLSearchParams({ limit: "500" });
      if (activeFilter) query.set("active", activeFilter);
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await callMobFlowApi("/api/mobflow/products?" + query.toString());
      if (!response.ok || !Array.isArray(body.products)) {
        // A transient API/network failure is not an authoritative empty catalog.
        // Keep the last committed tenant catalog and the durable staging checkpoint.
        console.error("[MobFlow Catalog] Neon catalog request failed; keeping the last verified tenant catalog.");
        return activeFilter === "false" ? [] : fallbackProducts;
      }

      const pageProducts: Product[] = [];
      for (const raw of body.products as any[]) {
        const previous = existing.get(String(raw.id));
        pageProducts.push({
          id: String(raw.id), version: Number(raw.version ?? 1), code: String(raw.code ?? ""),
          barcodes: Array.isArray(raw.barcodes) ? raw.barcodes.map(String) : [],
          ref: typeof raw.ref === "string" ? raw.ref : undefined, name: String(raw.name ?? ""),
          price: Number(raw.price ?? 0), cost: Number(raw.cost ?? 0), stock: Number(raw.stock ?? 0),
          minStock: Number(raw.minStock ?? 0), category: String(raw.category ?? ""),
          unit: normalizeProductUnit(raw.unit), active: raw.active !== false,
          photoObjectKey: typeof raw.photoObjectKey === "string" ? raw.photoObjectKey : undefined,
          photo: typeof raw.photoObjectKey === "string" ? `/api/mobflow/product-photo?productId=${encodeURIComponent(String(raw.id))}` : previous?.photo,
        });
      }

      if (body.hasMore === true && (typeof body.nextCursor !== "string" || !body.nextCursor)) {
        console.error("[MobFlow Catalog] Neon catalog pagination returned an invalid cursor; keeping the last verified tenant catalog.");
        return activeFilter === "false" ? [] : fallbackProducts;
      }

      if (tenantId) {
        await writeOfflineCatalogPage(tenantId, pageProducts, body.hasMore === true ? body.nextCursor as string : null);
      }
      products.push(...pageProducts);

      if (body.hasMore !== true) {
        if (mode === "full") {
          if (tenantId) {
            const committedCount = await commitOfflineCatalogSync(tenantId);
            catalogStorageReady = committedCount > 0;
            catalogReadAuthoritative = committedCount > 0;
            persistLocalState();
          }
          return products;
        }
        // Realtime may refresh only high-priority fields. Catalog identity and
        // metadata remain frozen until the user runs the manual synchronization.
        const latestById = new Map(products.map((product) => [product.id, product]));
        return fallbackProducts.map((current) => {
          const latest = latestById.get(current.id);
          return latest ? { ...current, stock: latest.stock, price: latest.price } : current;
        });
      }
      cursor = body.nextCursor as string;
    }
    console.error("[MobFlow Catalog] Neon catalog exceeded the safe pagination limit; keeping the last verified tenant catalog.");
    return activeFilter === "false" ? [] : fallbackProducts;
  } catch (error) {
    console.error("[MobFlow Catalog] Could not load the authoritative Neon catalog; keeping the last verified tenant catalog:", error);
    return activeFilter === "false" ? [] : fallbackProducts;
  }
}

async function refreshFromCloud(accountId: string, forceLatest = false) {
  if (catalogRefreshBarrier) await catalogRefreshBarrier;
  if (persistWorker && cloudReady && cloudAccountId === accountId) {
    refreshAfterPersist = true;
    return;
  }
  if (
    typeof window === "undefined" ||
    !cloudReady ||
    cloudAccountId !== accountId ||
    syncFallbackInFlight
  ) return;

  syncFallbackInFlight = true;
  try {
    const { response, body } = await callMobFlowApi("/api/mobflow/state");
    if (!response.ok || !body.state || typeof body.state !== "object") return;

    if (!cloudReady || cloudAccountId !== accountId || persistWorker) {
      if (persistWorker && cloudReady && cloudAccountId === accountId) refreshAfterPersist = true;
      return;
    }

    const remoteUpdatedAt = typeof body.updatedAt === "string" ? body.updatedAt : null;
    if (!remoteUpdatedAt) return;
    const remoteTime = Date.parse(remoteUpdatedAt);
    const currentTime = lastCloudUpdatedAt ? Date.parse(lastCloudUpdatedAt) : Number.NaN;
    if (Number.isFinite(currentTime) && Number.isFinite(remoteTime) && (forceLatest ? remoteTime < currentTime : remoteTime <= currentTime)) return;

    const remote = body.state as State;
    // The relational catalog remains the local product source; app_state refreshes
    // non-catalog domains only. Product deltas arrive through the durable event cursor.
    state = mergeConcurrentState(lastSyncedState, state, remote);
    // Product prices and stock balances arrive through the durable incremental event cursor.
    // Never scan the complete relational catalog during an app-state refresh.
    state.cart = (state.cart ?? []).filter((item) => state.products.some((product) => product.id === item.productId));
    lastSyncedState = cloneCloudSnapshot(remote);
    lastCloudUpdatedAt = remoteUpdatedAt;
    if (typeof body.syncCursor === "string") await syncOutbox.setCursor(accountId, body.syncCursor);
    realtimeRevision += 1;
    try {
      persistLocalState();
      if (catalogStorageReady) localStorage.setItem(offlineCacheTimestampKey(accountId), new Date().toISOString());
    } catch {}
    listeners.forEach((listener) => listener());
  } catch {
    // A próxima reconexão, foco da janela ou retorno da conexão recupera a sincronização.
  } finally {
    syncFallbackInFlight = false;
    if (syncRefreshPending) {
      syncRefreshPending = false;
      void refreshFromCloud(accountId, true);
    }
  }
}

function reconnect() {
  const accountId = cloudAccountId;
  if (!accountId || realtimeReconnectTimer) return;
  realtimeReconnectTimer = setTimeout(() => {
    realtimeReconnectTimer = null;
    if (cloudAccountId === accountId && !stopRealtimeSubscription) {
      realtimeOwnerId = null;
      startRealtime(accountId);
    }
  }, 30_000);
}

let receivingConferencePull: Promise<unknown> | null = null;
let receivingConferencePullPending = false;

function pullReceivingConferenceEvents(accountId: string) {
  if (typeof window === "undefined" || !cloudReady || cloudAccountId !== accountId) return Promise.resolve();
  if (receivingConferencePull) {
    // If another signal arrives during a pull, run one more pass after the current high-water mark.
    receivingConferencePullPending = true;
    return receivingConferencePull;
  }
  const pull = (async () => {
    do {
      receivingConferencePullPending = false;
      await pullSyncEvents(
        syncOutbox,
        accountId,
        applyIncrementalEvents,
        fetch,
        10,
        "receiving-conference",
        ["receiving", "conference"],
      );
    } while (receivingConferencePullPending && cloudReady && cloudAccountId === accountId);
  })().catch((error) => {
    console.warn("[MobFlow Receiving/Conference] Realtime pull deferred:", error);
    throw error;
  }).finally(() => {
    if (receivingConferencePull === pull) receivingConferencePull = null;
  });
  receivingConferencePull = pull;
  return pull;
}

function startRealtime(accountId: string) {
  if (typeof window === "undefined") return;
  if (realtimeOwnerId !== accountId) {
    stopRealtimeSubscription?.();
    stopRealtimeSubscription = null;
    realtimeOwnerId = accountId;
  } else if (stopRealtimeSubscription) {
    return;
  }

  if (!syncWakeListenersInstalled) {
    const refreshWhenVisible = () => {
      if (document.visibilityState !== "visible" || !cloudAccountId) return;
      if (incrementalSyncEnabled()) void syncNow().catch(() => undefined);
      else void pullReceivingConferenceEvents(cloudAccountId).catch(() => undefined);
      if (!stopRealtimeSubscription) {
        realtimeOwnerId = null;
        startRealtime(cloudAccountId);
      }
    };
    const refreshWhenOnline = () => {
      if (!cloudAccountId) return;
      if (incrementalSyncEnabled()) void syncNow().catch(() => undefined);
      else void pullReceivingConferenceEvents(cloudAccountId).catch(() => undefined);
      if (!stopRealtimeSubscription) {
        realtimeOwnerId = null;
        startRealtime(cloudAccountId);
      }
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("online", refreshWhenOnline);
    syncWakeListenersInstalled = true;
  }

  // If the Realtime subscription is unavailable (for example, an unapproved
  // Preview origin), poll only the durable event cursor every 15 seconds.
  // This never downloads the full company snapshot.
  if (!realtimeCatchupTimer) {
    realtimeCatchupTimer = setInterval(() => {
      const activeAccountId = cloudAccountId;
      if (!activeAccountId || !cloudReady || document.visibilityState !== "visible" || stopRealtimeSubscription) return;
      if (incrementalSyncEnabled()) {
        void syncNow().catch((error) => console.warn("[MobFlow Sync] Periodic cursor catch-up deferred:", error));
      } else {
        void pullReceivingConferenceEvents(activeAccountId).catch(() => undefined);
      }
    }, 15_000);
  }

  // Realtime is only a wake-up signal; the client drains the durable outbox and pulls events by cursor.
  void subscribeToTenantEvents(
    () => {
      if (incrementalSyncEnabled()) {
        void syncNow().catch((error) => console.warn("[MobFlow Sync] Realtime pull deferred:", error));
      } else {
        // Receiving and Conference have their own cursor and never trigger a full tenant snapshot.
        void pullReceivingConferenceEvents(accountId).catch(() => undefined);
      }
    },
    (message) => {
      console.warn("[MobFlow Realtime] Subscription stopped:", message);
      stopRealtimeSubscription?.();
      stopRealtimeSubscription = null;
      realtimeOwnerId = null;
      reconnect();
    },
  ).then((stop) => {
    if (realtimeOwnerId !== accountId || cloudAccountId !== accountId) {
      stop();
      return;
    }
    stopRealtimeSubscription = stop;
    // The initial Realtime snapshot is a baseline, not a change notification.
    // Catch up the durable cursor after every (re)subscription so events created
    // while this desktop was offline or disconnected cannot be missed.
    void syncNow().catch((error) => console.warn("[MobFlow Sync] Realtime reconnect catch-up deferred:", error));
  }).catch((error) => {
    console.warn("[MobFlow Realtime] Could not start subscription:", error instanceof Error ? error.message : "unknown");
    realtimeOwnerId = null;
    reconnect();
    console.warn("[MobFlow Realtime] Reconnect scheduled; cursor catch-up remains active.");
  });
}


export async function hydrateStoreOffline(accountId: string) {
  if (!isDesktopRuntime() || !accountId || localStorage.getItem(OWNER_KEY) !== accountId) {
    throw new Error("Não existe uma cópia local autorizada para esta empresa neste computador.");
  }
  catalogStorageReady = false;
  const raw = localStorage.getItem(tenantStateKey(accountId));
  if (!raw) throw new Error("Esta empresa ainda não possui dados salvos para uso offline.");
  const lastSync = Date.parse(localStorage.getItem(offlineCacheTimestampKey(accountId)) ?? "");
  if (!Number.isFinite(lastSync) || lastSync > Date.now() + 60_000 || Date.now() - lastSync > OFFLINE_CACHE_TTL_MS) {
    throw new Error("A cópia local está desatualizada há mais de 7 dias. Conecte-se para atualizar os dados antes de usar o PDV offline.");
  }
  // A cold offline startup must enforce the same complete-cache contract as
  // first-time preparation. Never hydrate a partial or legacy snapshot.
  await verifyDesktopOfflinePreparation(accountId);
  let cached: unknown;
  try { cached = JSON.parse(raw); } catch { throw new Error("A cópia local da empresa está inválida."); }
  if (!cached || typeof cached !== "object" || !Array.isArray((cached as State).sales)) {
    throw new Error("A cópia local ainda não contém os dados necessários para abrir o PDV offline.");
  }

  stopRealtimeSubscription?.();
  stopRealtimeSubscription = null;
  realtimeOwnerId = null;
  cloudReady = false;
  cloudAccountId = null;
  activeStateKey = tenantStateKey(accountId);
  loaded = true;
  state = { ...emptyState(), ...(cached as State) };
  try {
    const catalog = await readOfflineCatalog(accountId);
    if (catalog.hasCatalog) {
      catalogStorageReady = true;
      state.products = catalog.products.map((product) => ({ ...product, unit: normalizeProductUnit(product.unit), photo: product.photoObjectKey ? "/api/mobflow/product-photo?productId=" + encodeURIComponent(product.id) : undefined })) as Product[];
    } else if (state.products.length) {
      await replaceOfflineCatalog(accountId, (async function* () { yield state.products; })());
      catalogStorageReady = true;
    }
  } catch (error) {
    if (!state.products.length) throw new Error("Não foi possível recuperar o catálogo offline desta empresa.");
    console.warn("[MobFlow Catalog] Using legacy localStorage catalog:", error);
  }
  if (!state.products.length) {
    throw new Error("O catálogo local ainda não foi confirmado neste computador. Conecte-se e prepare os dados offline novamente.");
  }
  state.products = state.products.map((product) => ({ ...product, unit: normalizeProductUnit(product.unit) }));
  normalizeState();
  persistLocalState();
  listeners.forEach((listener) => listener());
  return {
    products: state.products.length,
    sales: state.sales.length,
    pending: await syncOutbox.pendingCount(accountId),
    failed: await syncOutbox.failedCount(accountId),
  };
}

/** Confirma que o EXE terminou de gravar um snapshot utilizável e vinculado à empresa autenticada. */
export async function verifyDesktopOfflinePreparation(accountId: string) {
  if (!isDesktopRuntime() || !accountId || localStorage.getItem(OWNER_KEY) !== accountId) {
    throw new Error("Não foi possível validar a empresa autorizada para o modo offline.");
  }
  const raw = localStorage.getItem(tenantStateKey(accountId));
  if (!raw) throw new Error("Os dados da empresa ainda não foram armazenados neste computador.");
  let snapshot: unknown;
  try { snapshot = JSON.parse(raw); } catch { throw new Error("O arquivo local da empresa está inválido. Tente preparar novamente."); }
  if (!snapshot || typeof snapshot !== "object") throw new Error("A preparação local não foi concluída.");
  const cached = snapshot as Partial<State>;
  const legacyProducts = Array.isArray(cached.products) ? cached.products : [];
  const catalogStatus = await getOfflineCatalogStatus(accountId).catch(() => ({ count: 0, syncedAt: null, hasCatalog: false }));
  const hasIndexedCatalog = catalogStatus.hasCatalog && catalogStatus.count > 0;
  if ((!hasIndexedCatalog && legacyProducts.length === 0) ||
      !Array.isArray(cached.sales) || !Array.isArray(cached.cashSessions) ||
      !Array.isArray(cached.cashMovements) || !Array.isArray(cached.stockMovements) ||
      !Array.isArray(cached.stockAdjustments) || !Array.isArray(cached.stockWriteoffs) ||
      !Array.isArray(cached.stockTransfers) || !Array.isArray(cached.contacts) ||
      !Array.isArray(cached.conferences) || !Array.isArray(cached.receiving) ||
      !Array.isArray(cached.manualExpiries) || !Array.isArray(cached.promotions) ||
      !Array.isArray(cached.suppliers) || !cached.settings ||
      typeof cached.settings !== "object" || typeof cached.settings.companyName !== "string" ||
      !cached.settings.companyName.trim() || typeof cached.settings.pixKey !== "string" ||
      !cached.settings.pixKey.trim()) {
    throw new Error("Ainda faltam dados essenciais da empresa, do catálogo, do caixa, da chave Pix ou das Operações para liberar o modo offline.");
  }
  const hasInvalidProduct = !hasIndexedCatalog && legacyProducts.some((product) =>
    !product || typeof product.id !== "string" || !product.id ||
    typeof product.name !== "string" || !product.name.trim() ||
    !Number.isFinite(Number(product.price)) || !Number.isFinite(Number(product.stock))
  );
  if (hasInvalidProduct) throw new Error("O catálogo local contém produtos incompletos. Conecte-se e tente preparar novamente.");
  const syncedAt = Date.parse(localStorage.getItem(offlineCacheTimestampKey(accountId)) ?? "");
  if (!Number.isFinite(syncedAt) || syncedAt > Date.now() + 60_000 || Date.now() - syncedAt > OFFLINE_CACHE_TTL_MS) {
    throw new Error("Não foi possível confirmar uma preparação local recente. Conecte-se e tente novamente.");
  }
  return { products: hasIndexedCatalog ? catalogStatus.count : legacyProducts.length, syncedAt };
}
/** Confirma que o shell e os módulos de rota foram realmente persistidos pelo Service Worker. */
export async function verifyDesktopOfflineAssets() {
  if (!isDesktopRuntime() || typeof navigator === "undefined" ||
      !("serviceWorker" in navigator) || !navigator.serviceWorker.controller) {
    throw new Error("O cache offline do aplicativo ainda não está ativo neste computador. Mantenha a internet conectada e tente novamente.");
  }
  if (typeof caches === "undefined") {
    throw new Error("Este computador não disponibilizou o armazenamento local das telas do MobFlow.");
  }
  const cacheNames = await caches.keys();
  const cacheName = cacheNames.find((name) => name.startsWith("mobflow-desktop-shell-"));
  if (!cacheName) {
    throw new Error("A tela inicial do MobFlow ainda não foi armazenada para uso offline.");
  }
  const cache = await caches.open(cacheName);
  const shell = await cache.match(new URL("/", window.location.origin).href);
  const requests = await cache.keys();
  const cachedScripts = requests.filter((request) => {
    const url = new URL(request.url);
    return url.origin === window.location.origin && /\.(?:m?js)$/i.test(url.pathname);
  });
  if (!shell || cachedScripts.length < 2) {
    throw new Error("Nem todas as telas do PDV e de Operações foram armazenadas. Reconecte-se e tente preparar novamente.");
  }
  return { cachedScripts: cachedScripts.length };
}

/** Restore the authenticated cloud session. Queue health is reported separately from connectivity. */
export async function resumeOnlineSync() {
  return probeDesktopCloudConnectivity();
}

/** Verify an authenticated Neon-backed endpoint; queued business errors do not mean the network is offline. */
export async function probeDesktopCloudConnectivity(): Promise<boolean> {
  if (!isDesktopRuntime()) return false;
  const wasOffline = sessionStorage.getItem("mobflow-desktop-offline") === "1" || !cloudReady;
  try {
    const context = await callMobFlowApi("/api/mobflow/session-context", { cache: "no-store" });
    if (!context.response.ok || context.body.ok !== true || typeof context.body.accountId !== "string") {
      throw new Error(String(context.body.error ?? "A sessão online da empresa não foi confirmada."));
    }
    const accountId = context.body.accountId;
    await restoreOutboxBackup(accountId);
    if (!cloudReady || cloudAccountId !== accountId) await hydrateStore();
    if (!cloudReady || cloudAccountId !== accountId) {
      throw new Error("A sessão foi validada, mas os dados da empresa ainda não foram carregados.");
    }

    // Online means the authenticated Neon API is reachable. A rejected queued
    // transaction is a synchronization error, not a loss of internet access.
    sessionStorage.removeItem("mobflow-desktop-offline");
    window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    if (wasOffline) {
      // A connectivity transition is the safe point to retry commands previously
      // marked failed by a transient server/network condition. Permanent business
      // validation errors remain visible and blocked after this single retry.
      void syncNow({ retryFailed: true }).catch((error) => console.warn("[MobFlow Desktop] Fila local aguardando sincronização:", error));
    }
    return true;
  } catch (error) {
    sessionStorage.setItem("mobflow-desktop-offline", "1");
    window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    console.warn("[MobFlow Desktop] Verificação de conexão com Neon falhou:", error);
    return false;
  }
}

export async function hydrateStore() {
  if (hydrating) return hydrating;
  hydrating = (async () => {
    let stage = "validate_session";
    try {
      recordDesktopHydrationStage(stage, "started");
      const contextResult = await callMobFlowApi("/api/mobflow/session-context");
      if (!contextResult.response.ok || !contextResult.body.ok || typeof contextResult.body.accountId !== "string") {
        throw new Error("Não foi possível validar a sessão no servidor MobFlow.");
      }
      recordDesktopHydrationStage(stage, "success");
      const accountId = contextResult.body.accountId;
      activeStateKey = tenantStateKey(accountId);
      catalogStorageReady = false;
      loaded = false;
      state = emptyState();
      load();
      const legacyLocalProducts = [...(state.products ?? [])];
      try {
        const cachedCatalog = await readOfflineCatalog(accountId);
        if (cachedCatalog.hasCatalog) {
          catalogStorageReady = true;
          state.products = cachedCatalog.products.map((product) => ({ ...product, unit: normalizeProductUnit(product.unit), photo: product.photoObjectKey ? "/api/mobflow/product-photo?productId=" + encodeURIComponent(product.id) : undefined })) as Product[];
        } else if (legacyLocalProducts.length) {
          await replaceOfflineCatalog(accountId, (async function* () { yield legacyLocalProducts; })());
          catalogStorageReady = true;
        }
      } catch (catalogError) {
        console.warn("[MobFlow Catalog] IndexedDB cache unavailable; using the previous local snapshot:", catalogError);
        if (isDesktopRuntime() && legacyLocalProducts.length === 0) throw new Error("Não foi possível abrir o catálogo offline deste computador.");
      }
      const localContacts = [...(state.contacts ?? [])];
      const localProducts = [...(state.products ?? [])];
      const localCart = [...(state.cart ?? [])];
      // Keep locally queued immutable transaction records visible until the
      // server acknowledges them. The outbox is flushed after this snapshot load.
      const localSales = [...(state.sales ?? [])];
      const localCashSessions = [...(state.cashSessions ?? [])];
      const localCashMovements = [...(state.cashMovements ?? [])];
      const localStockMovements = limitStockMovementCache(state.stockMovements ?? []);
      const localStockAdjustments = [...(state.stockAdjustments ?? [])];
      const localStockWriteoffs = [...(state.stockWriteoffs ?? [])];
      const localStockTransfers = [...(state.stockTransfers ?? [])];
      const sameOwner = true;

      stage = "download_neon_state";
      recordDesktopHydrationStage(stage, "started");
      const stateResult = await callMobFlowApi("/api/mobflow/state");
      if (!stateResult.response.ok || !stateResult.body.ok) {
        throw new Error("Não foi possível carregar os dados da empresa pelo Neon.");
      }

      recordDesktopHydrationStage(stage, "success");
      const remoteState = stateResult.body.state;
      if (typeof stateResult.body.syncCursor === "string") {
        await syncOutbox.setCursor(accountId, stateResult.body.syncCursor);
        for (const scope of ["receiving-conference", "catalog", "promotions", "contacts"] as const) {
          const currentCursor = await syncOutbox.getCursor(accountId, scope);
          if (currentCursor === "0") {
            await syncOutbox.setCursor(accountId, stateResult.body.syncCursor, scope);
          }
        }
      }
      if (remoteState && typeof remoteState === "object") {
        const remote = remoteState as State;
        const remoteContacts = Array.isArray(remote.contacts) ? remote.contacts : [];
        const mergedContacts = sameOwner
          ? [...remoteContacts, ...localContacts.filter(local => !remoteContacts.some(remoteContact => remoteContact.id === local.id))]
          : remoteContacts;
        const mergeLocalRecords = <T extends { id: string }>(localItems: T[], remoteItems: unknown): T[] => {
          const merged = new Map(localItems.map((item) => [item.id, item]));
          if (Array.isArray(remoteItems)) {
            for (const item of remoteItems as T[]) merged.set(item.id, item);
          }
          return Array.from(merged.values());
        };
        state = {
          ...emptyState(),
          ...remote,
          contacts: mergedContacts,
          sales: mergeLocalRecords(localSales, remote.sales),
          cashSessions: mergeLocalRecords(localCashSessions, remote.cashSessions),
          cashMovements: mergeLocalRecords(localCashMovements, remote.cashMovements),
          stockMovements: localStockMovements,
          stockAdjustments: mergeLocalRecords(localStockAdjustments, remote.stockAdjustments),
          stockWriteoffs: mergeLocalRecords(localStockWriteoffs, remote.stockWriteoffs),
          stockTransfers: mergeLocalRecords(localStockTransfers, remote.stockTransfers),
        };
        state.settings = { ...emptyState().settings, ...(remote.settings ?? {}) };
        // Keep the tenant-scoped local catalog as fallback if Neon is temporarily
        // unreachable. A successful Neon response still replaces it with the
        // authoritative active catalog.
        state.products = localProducts;
        // The cart is a tenant-scoped local draft, not a Neon sale. Preserve it across
        // refreshes, but keep only products confirmed by the authoritative tenant catalog.
        state.cart = localCart.filter((item) => state.products.some((product) => product.id === item.productId));
        lastCloudUpdatedAt = stateResult.body.updatedAt ?? null;
        lastSyncedState = { ...cloneCloudSnapshot(remote), stockMovements: localStockMovements };
      } else {
        state = emptyState();
        lastCloudUpdatedAt = null;
        lastSyncedState = null;
      }

      // Resolve the authenticated operator identity separately from the display name.
      // The snapshot keeps the display label; operatorUsername is the stable login key
      // used by cash actions on every device, including compatibility mode.
      try {
        const cashStatus = await callMobFlowApi("/api/mobflow/cash");
        if (cashStatus.response.ok && cashStatus.body.ok === true) {
          const remote = cashStatus.body.session as null | { id: string; status: "open"; openingAmount: number; openedAt: string; note?: string; operatorUsername: string };
          const username = sessionStorage.getItem("mobflow-username")?.trim() || "";
          if (username) {
            const retained = state.cashSessions.filter((item) => item.id !== remote?.id && !(item.status === "open" && isCashSessionForOperator(item, username)));
            const canonical: CashSession[] = remote ? [{
              id: remote.id, status: "open", openingAmount: Number(remote.openingAmount), openedAt: remote.openedAt,
              openedBy: remote.operatorUsername, operatorUsername: remote.operatorUsername,
              ...(remote.note ? { note: remote.note } : {}),
            }] : [];
            state = { ...state, cashSessions: [...canonical, ...retained] };
          }
        }
      } catch (error) {
        console.warn("[MobFlow Cash] Could not reconcile the current operator session:", error);
        if (isDesktopRuntime()) {
          throw new Error("Não foi possível baixar os dados do caixa deste operador. Verifique a conexão e tente novamente.");
        }
      }

      // Store the snapshot first, but mark it as prepared only after private company
      // settings and contacts have also been downloaded successfully.
      normalizeState();
      stage = "write_local_snapshot";
      recordDesktopHydrationStage(stage, "started");
      try {
        localStorage.setItem(OWNER_KEY, accountId);
        persistLocalState();
        recordDesktopHydrationStage(stage, "success");
      } catch (error) {
        if (isDesktopRuntime()) throw new Error("Não foi possível armazenar os dados da empresa neste computador.");
      }
      listeners.forEach((listener) => listener());

      stage = "download_private_company_data";
      recordDesktopHydrationStage(stage, "started");
      try {
        const privateData = await loadPrivateData(Array.isArray(stateResult.body.privateContactIds) ? stateResult.body.privateContactIds : []);
        recordDesktopHydrationStage(stage, "success");
        state = { ...state, contacts: privateData.contacts, settings: { ...state.settings, ...privateData.settings } };
        normalizeState();
        stage = "write_private_company_data";
        recordDesktopHydrationStage(stage, "started");
        try {
          persistLocalState();
          recordDesktopHydrationStage(stage, "success");
        } catch (error) {
          if (isDesktopRuntime()) throw new Error("Não foi possível concluir o armazenamento local dos dados da empresa.");
        }
        listeners.forEach((listener) => listener());
      } catch (error) {
        console.error("[MobFlow Hydration] Private company data could not be loaded:", error);
        if (isDesktopRuntime()) {
          throw new Error("Não foi possível baixar as configurações e os dados privados da empresa. A preparação offline não foi concluída.");
        }
      }

      cloudAccountId = accountId;
      cloudReady = true;
      if (isDesktopRuntime() && !incrementalSyncEnabled()) {
        // The first offline snapshot is not considered complete until the initial
        // receiving/conference event cursor has been applied to the local database.
        await pullReceivingConferenceEvents(accountId);
      }
      if (isDesktopRuntime() && catalogStorageReady) {
        try { localStorage.setItem(offlineCacheTimestampKey(accountId), new Date().toISOString()); }
        catch { throw new Error("Não foi possível registrar a data da preparação offline."); }
      }
      // Keep the offline marker until the outbox has been acknowledged by Neon.
      // Hydration proves that a snapshot is reachable, not that queued sales were committed.
      startRealtime(accountId);
      if (isDesktopRuntime()) {
        void refreshDesktopStockMovementCache().catch((error) =>
          console.warn("[MobFlow Desktop] Histórico offline de estoque não atualizado:", error)
        );
      }
      // A committed tenant catalog is already the offline source of truth.
      // Do not download tens of thousands of rows again on every desktop login;
      // incremental sync/realtime applies subsequent catalog changes.
      void (async () => {
        const catalogStatus = await getOfflineCatalogStatus(accountId).catch(() => null);
        const catalogSync = await getOfflineCatalogSyncState(accountId).catch(() => null);
        if (catalogStatus?.hasCatalog && catalogStatus.count > 0 && !catalogSync?.pending) {
          catalogStorageReady = true;
          recordDesktopHydrationStage("catalog_cache", "success", `reused_local_catalog:${catalogStatus.count}`);
          return;
        }
        recordDesktopHydrationStage("catalog_cache", "started", "catalog_missing_or_incomplete");
        await actions.refreshCatalog();
        if (isDesktopRuntime() && catalogReadAuthoritative) {
          try { localStorage.setItem(offlineCacheTimestampKey(accountId), new Date().toISOString()); }
          catch (error) { console.warn("[MobFlow Catalog] Could not update offline preparation timestamp:", error); }
        }
        recordDesktopHydrationStage("catalog_cache", "success");
      })().catch((error) => {
        recordDesktopHydrationStage("catalog_cache", "failed", error instanceof Error ? error.message : "unknown_error");
        console.warn("[MobFlow Catalog] Background catalog preparation deferred:", error);
      });
      // Initial synchronization uses the same incremental outbox and event-pull path as Realtime.
      void syncNow().catch((error) => console.warn("[MobFlow Sync] Initial incremental sync deferred:", error));
    } catch (error) {
      recordDesktopHydrationStage(stage, "failed", error instanceof Error ? error.message : "unknown_error");
      console.error("[MobFlow Hydration] Could not load the authoritative Neon state:", error);
      cloudReady = false;
      if (isDesktopRuntime()) {
        sessionStorage.setItem("mobflow-desktop-offline", "1");
        // A session-context request can succeed while the snapshot request fails.
        // In either case, recover only the same tenant from the encrypted desktop
        // authorization record and the tenant-scoped local snapshot.
        const cachedSession = await (window as Window & {
          mobflowDesktop?: {
            getCachedAuthorizedSession?: () => Promise<{ accountId: string } | null>;
          };
        }).mobflowDesktop?.getCachedAuthorizedSession?.().catch(() => null);
        if (cachedSession?.accountId) {
          try {
            await hydrateStoreOffline(cachedSession.accountId);
            return;
          } catch (offlineError) {
            console.error("[MobFlow Desktop] Local snapshot recovery failed:", offlineError);
          }
        }
        // Do not let the shell show an empty PDV as if it were ready for sales.
        throw new Error("Não foi possível restaurar a sessão e os dados locais do PDV. Conecte-se à internet e tente novamente.");
      }
      // Notify the UI so it does not silently keep presenting an empty/stale view.
      listeners.forEach((listener) => listener());
    }
  })().finally(() => { hydrating = null; });
  return hydrating;
}

function scheduleStatePersist() {
  if (!cloudReady || !cloudAccountId || typeof window === "undefined") return;
  persistRequested = true;
  if (persistWorker) return;
  const worker = (async () => {
    while (persistRequested) {
      persistRequested = false;
      const accountId = cloudAccountId;
      if (!accountId || !cloudReady) break;
      // Private contacts/settings have their own authenticated endpoint.
      // Keep only the public company caption in the shared snapshot.
      const snapshot = cloneCloudSnapshot(state);
      snapshot.contacts = [];
      snapshot.settings = { companyName: snapshot.settings?.companyName ?? "" };
      let attempts = 0;
      let saved = false;
      while (!saved && attempts < 4) {
        attempts += 1;
        const result = await callMobFlowApi("/api/mobflow/state", {
          method: "PUT",
          body: JSON.stringify({ state: snapshot, expectedUpdatedAt: lastCloudUpdatedAt }),
        });
        if (result.response.ok && result.body.ok === true && typeof result.body.updatedAt === "string") {
          lastCloudUpdatedAt = result.body.updatedAt;
          lastSyncedState = cloneState(snapshot);
          saved = true;
          continue;
        }
        if (result.response.status === 409 && result.body.status === "conflict" &&
            result.body.remoteState && typeof result.body.remoteState === "object") {
          const remote = result.body.remoteState as State;
          lastCloudUpdatedAt = typeof result.body.remoteUpdatedAt === "string" ? result.body.remoteUpdatedAt : null;
          state = mergeConcurrentState(lastSyncedState, state, remote);
          const retrySnapshot = cloneCloudSnapshot(state);
          retrySnapshot.contacts = [];
          retrySnapshot.settings = { companyName: retrySnapshot.settings?.companyName ?? "" };
          Object.assign(snapshot, retrySnapshot);
          lastSyncedState = cloneCloudSnapshot(remote);
          listeners.forEach((listener) => listener());
          continue;
        }
        throw new Error(String(result.body.error ?? "Não foi possível salvar o estado completo no Neon."));
      }
      if (!saved) throw new Error("O estado mudou em outro dispositivo várias vezes. A gravação foi interrompida para evitar sobrescrita.");
      persistLocalState();
      if (refreshAfterPersist) {
        refreshAfterPersist = false;
        void refreshFromCloud(accountId, true);
      }
    }
  })();
  persistWorker = worker;
  persistQueue = worker;
  void worker.catch((error) => {
    console.error("[MobFlow State] Persistência no Neon não concluída:", error);
  }).finally(() => {
    if (persistWorker === worker) persistWorker = null;
    if (persistRequested) scheduleStatePersist();
  });
}

function set(next: Partial<State>, options: { persist?: boolean; catalog?: boolean } = {}) {
  const previousProducts = state.products;
  state = { ...state, ...next };
  state.stockMovements = limitStockMovementCache(state.stockMovements ?? []);
  if (options.catalog !== false && next.products && next.products !== previousProducts) void persistCatalogDelta(previousProducts, state.products).catch((error) => console.warn("[MobFlow Catalog] Local product changes could not be stored:", error));
  persistLocalState();
  listeners.forEach((l) => l());
  if (options.persist !== false) scheduleStatePersist();
}


export async function clearLocalPendingOperations(): Promise<{ pending: number; failed: number }> {
  const tenantId = cloudAccountId;
  if (!tenantId) throw new Error("Não foi possível identificar a empresa autenticada. Entre novamente online antes de limpar a fila.");
  await persistQueue.catch(() => undefined);
  if (outboxFlushInFlight) await outboxFlushInFlight.catch(() => undefined);
  await restoreOutboxBackup(tenantId);
  const [pending, failed] = await Promise.all([
    syncOutbox.pendingCount(tenantId),
    syncOutbox.failedCount(tenantId),
  ]);
  await syncOutbox.clearCommands(tenantId);
  writeOutboxBackup(readOutboxBackup().filter((command) => command.tenantId !== tenantId));
  return { pending, failed };
}

export async function applyIncrementalEvents(events: import("@/lib/sync-outbox").SyncEvent[]) {
  if (catalogRefreshBarrier) await catalogRefreshBarrier;
  const changedContacts = events.filter((event) =>
    event.category === "master_data" && event.entity_type === "business_contact" &&
    event.payload?.["privateDetailsAvailable"] === true && event.payload?.["operation"] !== "delete"
  );
  const contactIds = [...new Set(changedContacts.map((event) => event.entity_id))];
  const refreshedContacts = (await Promise.all(contactIds.map(async (id) => {
    const result = await callMobFlowApi("/api/mobflow/private-data?kind=contact&id=" + encodeURIComponent(id));
    // A contact may have been deleted after an upsert earlier in the same page.
    if (result.response.status === 404) return null;
    if (!result.response.ok || result.body.ok !== true || !result.body.record) {
      throw new Error("Não foi possível atualizar um cliente ou fornecedor no dispositivo.");
    }
    const contact = result.body.record as BusinessContact;
    if (contact.id !== id || (contact.type !== "Cliente" && contact.type !== "Fornecedor") || !contact.name?.trim()) {
      throw new Error("O Neon retornou um cadastro inválido; o cursor de contatos não será avançado.");
    }
    return contact;
  }))).filter((contact): contact is BusinessContact => contact !== null);
  const previousProducts = state.products;
  const next = applySyncEventsToState(state, events);
  if (refreshedContacts.length) {
    const contacts = [...(next.contacts ?? [])];
    for (const contact of refreshedContacts) {
      const index = contacts.findIndex((item) => item.id === contact.id);
      if (index < 0) contacts.unshift(contact);
      else contacts[index] = contact;
    }
    next.contacts = contacts;
  }
  state = next;
  const includesProductChanges = events.some((event) =>
    event.entity_type === "product" && ["catalog", "price", "stock"].includes(event.category)
  );
  if (includesProductChanges && state.products !== previousProducts) {
    await persistCatalogDelta(previousProducts, state.products).catch((error) => console.warn("[MobFlow Catalog] Incremental product event could not be stored:", error));
  }
  if (events.some((event) => event.category === "settings" && event.entity_type === "company_settings")) {
    const privateData = await loadPrivateData([]);
    state = { ...state, settings: { ...state.settings, ...privateData.settings } };
  }
  persistLocalState();
  listeners.forEach((listener) => listener());
}

/**
 * Manual-only contact pull. The server returns IDs as a lightweight index; this
 * device downloads details only for IDs it does not already have locally.
 * Existing customer/supplier records are never re-downloaded or overwritten.
 */
export async function syncNewContacts(): Promise<number> {
  if (!cloudReady || !cloudAccountId) await hydrateStore();
  if (!cloudReady || !cloudAccountId) throw new Error("Não foi possível validar a empresa para sincronizar clientes e fornecedores.");
  const list = await callMobFlowApi("/api/mobflow/private-data?kind=contacts");
  if (!list.response.ok || list.body.ok !== true || !Array.isArray(list.body.ids)) {
    throw new Error("Não foi possível consultar os novos clientes e fornecedores.");
  }
  const knownIds = new Set((state.contacts ?? []).map((contact) => contact.id));
  const newIds = [...new Set(list.body.ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
    .filter((id) => !knownIds.has(id));
  if (!newIds.length) return 0;

  const downloaded = await Promise.all(newIds.map(async (id) => {
    const result = await callMobFlowApi("/api/mobflow/private-data?kind=contact&id=" + encodeURIComponent(id));
    if (!result.response.ok || result.body.ok !== true || !result.body.record) {
      throw new Error("Não foi possível baixar um novo cliente ou fornecedor. A sincronização pode ser tentada novamente.");
    }
    const contact = result.body.record as BusinessContact;
    if (contact.id !== id || (contact.type !== "Cliente" && contact.type !== "Fornecedor") || !contact.name?.trim()) {
      throw new Error("O servidor retornou um cadastro inválido; nenhum contato novo foi aplicado.");
    }
    return contact;
  }));

  const currentIds = new Set((state.contacts ?? []).map((contact) => contact.id));
  const additions = downloaded.filter((contact) => !currentIds.has(contact.id));
  if (additions.length) {
    state = { ...state, contacts: [...additions, ...(state.contacts ?? [])] };
    persistLocalState();
    listeners.forEach((listener) => listener());
  }
  return additions.length;
}

/**
 * Online-only incremental synchronization for manually managed master data.
 * Each stream starts at the tenant snapshot cursor and receives only later
 * manual events; no full catalog, promotion, or contact list is downloaded.
 */
export async function syncManualDomains(): Promise<{ products: number; promotions: number; contacts: number }> {
  if (!cloudReady || !cloudAccountId) await hydrateStore();
  const tenantId = cloudAccountId;
  if (!tenantId || !cloudReady) throw new Error("Não foi possível validar a empresa para sincronizar cadastros.");

  const catalogPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "catalog", ["catalog"], {
    deliveryMode: "manual", entityTypes: ["product"],
  });
  const promotionPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "promotions", ["promotions"], {
    deliveryMode: "manual", entityTypes: ["promotion"],
  });
  const contactPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "contacts", ["master_data"], {
    deliveryMode: "manual", entityTypes: ["business_contact"],
  });
  return { products: catalogPull.applied, promotions: promotionPull.applied, contacts: contactPull.applied };
}

async function performSyncNow(options: { retryFailed?: boolean } = {}) {
  // Keep both the manual button and automatic wake-ups inert until the Preview flag is approved.
  if (!incrementalSyncEnabled()) {
    let tenantId = cloudAccountId;
    if (!tenantId && typeof window !== "undefined") {
      try { tenantId = localStorage.getItem(OWNER_KEY); } catch {}
    }
    if (!tenantId) return { sent: 0, failed: 0, pending: 0, applied: 0, cursor: "0", hasMore: false };
    // A stale cloudReady=false flag previously made the Sync button only count
    // pending commands. Re-authenticate and hydrate before attempting delivery.
    if (isDesktopRuntime() && (!cloudReady || cloudAccountId !== tenantId)) {
      await hydrateStore();
    }
    if (isDesktopRuntime() && (!cloudReady || cloudAccountId !== tenantId)) {
      throw new Error("A sessão online da empresa ainda não foi restabelecida. Os comandos continuam guardados localmente.");
    }
    await restoreOutboxBackup(tenantId);
    // Finish any command-triggered flush before resetting failed entries; otherwise
    // the manual retry could join an older flush that never saw the reset statuses.
    if (options.retryFailed && outboxFlushInFlight) await outboxFlushInFlight.catch(() => undefined);
    if (options.retryFailed) await syncOutbox.retryFailed(tenantId);
    let sent = 0;
    let lastError: string | undefined;
    if (isDesktopRuntime() && cloudReady && cloudAccountId === tenantId) {
      const pushed = await flushDesktopOutbox(tenantId);
      sent = pushed.sent;
      lastError = pushed.lastError;
      if (sent > 0) await refreshFromCloud(tenantId, true);
    }
    const [failed, pending, cursor] = await Promise.all([
      syncOutbox.failedCount(tenantId),
      syncOutbox.pendingCount(tenantId),
      syncOutbox.getCursor(tenantId),
    ]);
    if (isDesktopRuntime() && typeof navigator !== "undefined") {
      if (cloudReady && cloudAccountId === tenantId) {
        sessionStorage.removeItem("mobflow-desktop-offline");
      } else {
        sessionStorage.setItem("mobflow-desktop-offline", "1");
      }
      window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    }
    return { sent, failed, pending, applied: 0, cursor, hasMore: false, ...(lastError ? { lastError } : {}) };
  }

  // O botão manual também pode ser acionado antes da hidratação inicial do app.
  // Revalida a sessão no servidor e carrega o tenant antes de acessar a fila.
  if (!cloudReady || !cloudAccountId) {
    await hydrateStore();
  }
  const tenantId = cloudAccountId;
  if (!tenantId || !cloudReady) {
    throw new Error("Não foi possível validar a sessão da empresa. Entre novamente e tente sincronizar.");
  }
  if (persistWorker) await persistQueue;
  await restoreOutboxBackup(tenantId);
  if (options.retryFailed && outboxFlushInFlight) await outboxFlushInFlight.catch(() => undefined);
  if (options.retryFailed) await syncOutbox.retryFailed(tenantId);
  try {
    const result = await runIncrementalSync({
      outbox: syncOutbox,
      tenantId,
      applyEvents: (events) => applyIncrementalEvents(events),
    });
    // Reconcile this operator's open cash session against Neon, including devices
    // that missed the original event notification.
    const cashStatus = await callMobFlowApi("/api/mobflow/cash");
    if (cashStatus.response.ok && cashStatus.body.ok === true) {
      const remote = cashStatus.body.session as null | { id:string; status:"open"; openingAmount:number; openedAt:string; note?:string; operatorUsername:string };
      const username = sessionStorage.getItem("mobflow-username")?.trim() || "";
      if (username) {
        const retained = (state.cashSessions ?? []).filter((item) => item.id !== remote?.id && !(item.status === "open" && isCashSessionForOperator(item, username)));
        const canonical: CashSession[] = remote ? [{ id:remote.id, status:"open", openingAmount:Number(remote.openingAmount), openedAt:remote.openedAt, openedBy:remote.operatorUsername, operatorUsername:remote.operatorUsername, ...(remote.note ? {note:remote.note} : {}) }] : [];
        set({ cashSessions: [...canonical, ...retained] }, { persist: false });
      }
    }
    const failed = await syncOutbox.failedCount(tenantId);
    if (isDesktopRuntime() && typeof navigator !== "undefined") {
      const pending = await syncOutbox.pendingCount(tenantId);
      if (cloudReady && cloudAccountId === tenantId) {
        sessionStorage.removeItem("mobflow-desktop-offline");
      } else {
        sessionStorage.setItem("mobflow-desktop-offline", "1");
      }
      window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    }
    return { ...result, failed };
  } catch (error) {
    if (error instanceof UnsupportedSyncEventError) {
      // Do not silently download the full company state during automatic sync.
      // The cursor remains unchanged so a manual full reconciliation can recover it.
      return {
        sent: 0, failed: await syncOutbox.failedCount(tenantId),
        pending: await syncOutbox.pendingCount(tenantId), applied: 0,
        cursor: await syncOutbox.getCursor(tenantId), hasMore: false, reconciliationRequired: true,
        reconciliationReason: error.message,
      };
    }
    throw error;
  }
}


/**
 * Coalesce Realtime, focus, online and command-triggered sync requests.
 * Only one cursor read/apply cycle may run for this app instance at a time.
 */
export function syncNow(options: { retryFailed?: boolean } = {}) {
  if (syncInFlight) {
    const current = syncInFlight;
    // A manual retry must not inherit an automatic sync that started without
    // retryFailed. Wait for that cycle to finish, then execute a fresh cycle.
    if (options.retryFailed) {
      return current.catch(() => undefined).then(() => syncNow(options));
    }
    return current;
  }
  const running = performSyncNow(options);
  const shared = running.finally(() => {
    if (syncInFlight === shared) syncInFlight = null;
  });
  syncInFlight = shared;
  return shared;
}

const serverState = state;
export function getStoreState(): State {
  load();
  return state;
}

export function cacheImportedProducts(importedProducts: Product[]): void {
  load();
  if (!importedProducts.length) return;
  const byId = new Map(state.products.map((product) => [product.id, product]));
  for (const imported of importedProducts) {
    const previous = byId.get(imported.id);
    byId.set(imported.id, { ...previous, ...imported, photo: imported.photo ?? previous?.photo });
  }
  set({ products: Array.from(byId.values()) }, { persist: false });
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => { load(); listeners.add(l); l(); return () => listeners.delete(l); },
    () => { load(); return sel(state); },
    () => sel(serverState),
  );
}

export function effectivePrice(product: Product, at = new Date()): number {
  const promotion = (state.promotions ?? [])
    .filter((promo) => promo.productId === product.id && new Date(promo.startsAt).getTime() <= at.getTime() && new Date(promo.endsAt).getTime() >= at.getTime())
    .sort((a, b) => new Date(b.startsAt).getTime() - new Date(a.startsAt).getTime())[0];
  return promotion ? promotion.promoPrice : product.price;
}

export const actions = {
  openCashSession(openingAmount: number, note = "") {
    const operator = typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || "" : "";
    if (!operator || !Number.isFinite(openingAmount) || openingAmount < 0) return false;
    if ((state.cashSessions ?? []).some((session) => session.status === "open" && isCashSessionForOperator(session, operator))) return false;
    const session: CashSession = { id: crypto.randomUUID(), openedAt: new Date().toISOString(), openedBy: operator, operatorUsername: operator, openingAmount: Math.round(openingAmount * 100) / 100, status: "open", note: note.trim() || undefined };
    const queued = enqueueDomainCommand("cash", { action: "open", sessionId: session.id, openingAmount: session.openingAmount, note: session.note ?? "", idempotencyKey: crypto.randomUUID() });
    if (isDesktopOffline() && !queued) return false;
    set({ cashSessions: [session, ...(state.cashSessions ?? [])] }, { persist: !queued });
    return session.id;
  },
  addCashMovement(type: "sangria" | "reforco", amount: number, reason: string) {
    const operator = typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || "" : "";
    const session = (state.cashSessions ?? []).find((item) => item.status === "open" && isCashSessionForOperator(item, operator));
    if (!session || !Number.isFinite(amount) || amount <= 0 || !reason.trim()) return false;
    const movement: CashMovement = { id: crypto.randomUUID(), sessionId: session.id, type, amount: Math.round(amount * 100) / 100, reason: reason.trim(), operator, date: new Date().toISOString() };
    const queued = enqueueDomainCommand("cash", { action: "movement", sessionId: session.id, amount: movement.amount, movementType: type === "reforco" ? "addition" : "withdrawal", reason: movement.reason, idempotencyKey: movement.id });
    if (isDesktopOffline() && !queued) return false;
    set({ cashMovements: [movement, ...(state.cashMovements ?? [])] }, { persist: !queued });
    return movement.id;
  },
  closeCashSession(countedCash: number, note = "") {
    const operator = typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || "" : "";
    const session = (state.cashSessions ?? []).find((item) => item.status === "open" && isCashSessionForOperator(item, operator));
    if (!session || !Number.isFinite(countedCash) || countedCash < 0) return false;
    const sessionSales = (state.sales ?? []).filter((sale) => sale.cashSessionId === session.id);
    const cashSales = sessionSales.filter((sale) => sale.payment === "Dinheiro" && sale.paid !== false).reduce((sum, sale) => sum + sale.total, 0);
    const movements = (state.cashMovements ?? []).filter((item) => item.sessionId === session.id);
    const withdrawals = movements.filter((item) => item.type === "sangria").reduce((sum, item) => sum + item.amount, 0);
    const additions = movements.filter((item) => item.type === "reforco").reduce((sum, item) => sum + item.amount, 0);
    const expectedCash = Math.round((session.openingAmount + cashSales - withdrawals + additions) * 100) / 100;
    const counted = Math.round(countedCash * 100) / 100;
    const queued = enqueueDomainCommand("cash", { action: "close", sessionId: session.id, countedAmount: counted, note: note.trim(), idempotencyKey: crypto.randomUUID() });
    if (isDesktopOffline() && !queued) return false;
    set({ cashSessions: (state.cashSessions ?? []).map((item) => item.id === session.id ? { ...item, status: "closed", closedAt: new Date().toISOString(), closedBy: operator, countedCash: counted, expectedCash, difference: Math.round((counted - expectedCash) * 100) / 100, note: [item.note, note.trim()].filter(Boolean).join(" · ") || undefined } : item) }, { persist: !queued });
    return { expectedCash, countedCash: counted, difference: Math.round((counted - expectedCash) * 100) / 100 };
  },
  async saveContact(contact: Omit<BusinessContact, "id"> & { id?: string }) {
    const id = contact.id || uid();
    const value: BusinessContact = { ...contact, id, name: contact.name.trim() };
    await savePrivateRecord("contact", id, value as unknown as Record<string, unknown>);
    const existing = (state.contacts ?? []).some((c) => c.id === id);
    set({ contacts: existing ? state.contacts.map((c) => c.id === id ? value : c) : [value, ...(state.contacts ?? [])] });
    return id;
  },
  async deleteContact(id: string) {
    await removePrivateContact(id);
    set({ contacts: (state.contacts ?? []).filter((c) => c.id !== id) });
  },
  addToCart(productId: string, qty = 1) {
    const p = state.products.find((x) => x.id === productId);
    if (!p) return;
    const cur = state.cart.find((c) => c.productId === productId);
    const nextQty = Math.max(0, (cur?.qty ?? 0) + qty);
    const cart = nextQty === 0
      ? state.cart.filter((c) => c.productId !== productId)
      : cur ? state.cart.map((c) => (c.productId === productId ? { ...c, qty: nextQty } : c)) : [...state.cart, { productId, qty: nextQty }];
    // Cart contents are a device-local draft. Persist synchronously to the
    // tenant-scoped localStorage cache, but never PUT the full company snapshot
    // to Neon for an individual product tap. That snapshot can race catalog
    // refreshes and replace the visible catalog/cart with an older projection.
    set({ cart }, { persist: false });
  },
  setCartQty(productId: string, qty: number) {
    const p = state.products.find((x) => x.id === productId);
    if (!p || !Number.isFinite(qty)) return;
    const normalized = p.unit === "kg" ? Math.round(Math.max(0, qty) * 1000) / 1000 : Math.floor(Math.max(0, qty));
    const nextQty = normalized;
    const cart = nextQty <= 0
      ? state.cart.filter((c) => c.productId !== productId)
      : state.cart.map((c) => c.productId === productId ? { ...c, qty: nextQty } : c);
    set({ cart }, { persist: false });
  },
  removeFromCart(productId: string) { set({ cart: state.cart.filter((c) => c.productId !== productId) }, { persist: false }); },
  clearCart() { set({ cart: [] }, { persist: false }); },
  checkout(payment: Payment, received?: number, customer?: string, cpf?: string, discount = 0, discountType: "R$" | "%" = "R$"): Sale | null {
    if (!state.cart.length) return null;
    // Regra de segurança: nenhuma venda pode ser registrada sem caixa aberto para o operador atual.
    const operator = typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || "" : "";
    const activeCash = (state.cashSessions ?? []).find((session) => session.status === "open" && isCashSessionForOperator(session, operator));
    if (!operator || !activeCash) return null;
    const items = state.cart.map((c) => {
      const p = state.products.find((x) => x.id === c.productId)!;
      return { productId: p.id, name: p.name, price: effectivePrice(p), cost: p.cost, qty: c.qty, unit: p.unit };
    });
    const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
    const discountValue = discountType === "%" ? subtotal * Math.min(100, Math.max(0, discount)) / 100 : Math.min(subtotal, Math.max(0, discount));
    const total = Math.max(0, subtotal - discountValue);
    const costTotal = items.reduce((sum, i) => sum + (i.cost ?? 0) * i.qty, 0);
    const profit = total - costTotal;
    const seller = operator;
    const sale: Sale = { id: crypto.randomUUID(), date: new Date().toISOString() , cashSessionId: activeCash.id, items, total, profit, subtotal, discount: discountValue, discountType, payment, received, customer: customer || undefined, cpf: cpf || undefined, seller, paid: payment !== "Fiado", paidAt: payment === "Fiado" ? undefined : new Date().toISOString(), payments: payment === "Fiado" ? [] : undefined, ...(isDesktopRuntime() ? { syncStatus: "pending" as const } : {}) };
    const products = state.products.map((p) => {
      const c = state.cart.find((x) => x.productId === p.id);
      return c ? { ...p, stock: Math.round((p.stock - c.qty) * 1000) / 1000 } : p;
    });
    const stockMovements = state.cart.flatMap((c) => {
      const p = state.products.find((x) => x.id === c.productId);
      if (!p) return [];
      const stockAfter = Math.round((p.stock - c.qty) * 1000) / 1000;
      return [movementEntry({ id: `${sale.id}:${p.id}`, operationId: sale.id, date: sale.date, type: "Venda", productId: p.id, productCode: p.code, productName: p.name, unit: p.unit, quantity: c.qty, totalValue: Math.round(effectivePrice(p) * c.qty * 100) / 100, stockBefore: p.stock, stockAfter, delta: stockAfter - p.stock, details: `Venda ${sale.id}` })];
    });
    const checkoutCart = state.cart.map((item) => ({ productId: item.productId, qty: item.qty }));
    const queued = enqueueDomainCommand("sales", {
      saleId: sale.id, idempotencyKey: crypto.randomUUID(), cashSessionId: activeCash.id,
      paymentMethod: payment === "Dinheiro" ? "cash" : payment === "Pix" ? "pix" : payment === "Cartão" ? "card" : "fiado",
      receivedAmount: payment === "Fiado" ? 0 : payment === "Dinheiro" ? received ?? total : total,
      discountAmount: discount, discountType: discountType === "%" ? "percentage" : "fixed",
      customerName: customer || undefined, customerDocument: cpf || undefined,
      items: checkoutCart.map((item) => ({ productId: item.productId, quantity: item.qty })),
    });

    if (isDesktopRuntime() && !queued) return null;
    if (queued && lastDomainCommandPromise && isDesktopRuntime()) {
      // Desktop stock is not reduced optimistically while the server is still
      // deciding the transaction. Commit the local projection only after Neon
      // confirms it, or after the offline command is durably stored in IndexedDB.
      // This keeps a rejected/failed checkout from looking like a completed sale.
      lastDomainCommandPromise = lastDomainCommandPromise.then(() => {
        const cartIsUnchanged = state.cart.length === checkoutCart.length &&
          checkoutCart.every((item) => state.cart.some((current) => current.productId === item.productId && current.qty === item.qty));
        if (!cartIsUnchanged) return;
        // The command promise resolves only after Neon confirms the online
        // transaction or the offline command is durably stored. The sale object
        // was created as pending before that decision, so derive its final status
        // now; otherwise this stale object overwrites the synced status and the
        // UI incorrectly displays "VENDA SALVA OFFLINE" for online sales.
        const finalizedSale: Sale = isDesktopRuntime()
          ? { ...sale, syncStatus: isDesktopOffline() ? "pending" : "synced" }
          : sale;
        set({
          products,
          cart: [],
          sales: [finalizedSale, ...state.sales.filter((item) => item.id !== sale.id)],
          stockMovements: [...stockMovements, ...(state.stockMovements ?? [])],
        }, { persist: false });
      });
    } else if (queued && lastDomainCommandPromise) {
      // Keep the checkout visible until Neon confirms the transaction.
      lastDomainCommandPromise = lastDomainCommandPromise.then(() => {
        const cartIsUnchanged = state.cart.length === checkoutCart.length &&
          checkoutCart.every((item) => state.cart.some((current) => current.productId === item.productId && current.qty === item.qty));
        if (cartIsUnchanged) set({ cart: [] }, { persist: false });
      });
    } else {
      // Non-browser/local fallback: retain the existing local-only behavior.
      set({ products, cart: [], sales: [sale, ...state.sales], stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] }, { persist: true });
    }
    return sale;
  },
  async addFiadoPayment(id: string, value: number, method: "cash" | "pix" | "card" = "cash") {
    const sale = state.sales.find((s) => s.id === id && s.payment === "Fiado");
    if (!sale || sale.paid || !Number.isFinite(value) || value <= 0) return false;
    const amount = Math.min(Math.max(0, sale.total - (sale.payments ?? []).reduce((sum, p) => sum + p.value, 0)), Math.round(value * 100) / 100);
    if (amount <= 0) return false;
    const paidBefore = (sale.payments ?? []).reduce((sum, payment) => sum + payment.value, 0);
    const idempotencyKey = crypto.randomUUID();
    if (isDesktopRuntime()) {
      const queued = enqueueDomainCommand("receivables", { saleId: id, amount, paymentMethod: method, idempotencyKey });
      if (!queued) throw new Error("Não foi possível guardar o recebimento na fila local. Nenhuma alteração foi aplicada.");
      const date = new Date().toISOString();
      const payments = [...(sale.payments ?? []), { value: amount, date, method, idempotencyKey, syncStatus: "pending" as const }];
      const paidAfter = payments.reduce((sum, payment) => sum + payment.value, 0);
      set({ sales: state.sales.map((item) => item.id === id ? { ...item, payments, paid: paidAfter >= item.total - 0.005, paidAt: paidAfter >= item.total - 0.005 ? date : undefined } : item) });
      return true;
    }
    try {
      const result = await callMobFlowApi("/api/mobflow/receivables", {
        method: "POST",
        body: JSON.stringify({ saleId: id, amount, paymentMethod: method, idempotencyKey }),
      });
      if (!result.response.ok || result.body.ok !== true) {
        throw new Error(String(result.body.error ?? "O recebimento não foi confirmado pelo Neon."));
      }
      await hydrateStore();
      return true;
    } catch (error) {
      // If the connection drops after Neon commits, reconcile before allowing a retry.
      await hydrateStore().catch(() => undefined);
      const refreshed = state.sales.find((item) => item.id === id && item.payment === "Fiado");
      const paidAfter = (refreshed?.payments ?? []).reduce((sum, payment) => sum + payment.value, 0);
      if (paidAfter >= paidBefore + amount - 0.005) return true;
      throw error;
    }
  },
  hideFiadoCustomer(customer: string) {
    const normalized = customer.trim().toLocaleLowerCase();
    if (!normalized) return false;
    const matching = state.sales.filter((s) => s.payment === "Fiado" && (s.customer || "Cliente não informado").trim().toLocaleLowerCase() === normalized);
    if (!matching.length) return false;
    set({ sales: state.sales.map((s) => matching.some((item) => item.id === s.id) ? { ...s, hiddenFromFiado: true } : s) });
    return true;
  },
  async markFiadoPaid(id: string) {
    const sale = state.sales.find((s) => s.id === id && s.payment === "Fiado");
    if (!sale || sale.paid) return;
    await actions.addFiadoPayment(id, sale.total);
  },
  async updateSettings(settings: AppSettings) {
    // Company settings are stored through the private-data endpoint. Do not enqueue
    // a whole-state PUT here: that snapshot intentionally contains only companyName
    // and would otherwise overwrite the private settings we just saved.
    const saved = await savePrivateRecord("settings", undefined, settings as unknown as Record<string, unknown>);
    set({ settings: { ...settings, ...(saved && typeof saved === "object" ? saved as AppSettings : {}) } }, { persist: false });
  },
  async loadPromotions() {
    const result = await callMobFlowApi("/api/mobflow/promotions");
    if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao carregar promoções do Neon."));
    // A manual refresh of the promotions projection must not enqueue a full
    // app_state snapshot PUT. The relational catalog is authoritative and the
    // snapshot intentionally omits products; persisting it here can wake a
    // reconciliation cycle with an incomplete catalog snapshot.
    set({ promotions: Array.isArray(result.body.promotions) ? result.body.promotions as Promotion[] : [] }, { persist: false });
    return Array.isArray(result.body.events) ? result.body.events as PromotionEvent[] : [];
  },
  async savePromotion(promotion: Omit<Promotion, "id" | "originalPrice" | "productName"> & { id?: string }) {
    const product = state.products.find((p) => p.id === promotion.productId);
    if (!product || !Number.isFinite(promotion.promoPrice) || promotion.promoPrice < 0 || !promotion.startsAt || !promotion.endsAt || new Date(promotion.endsAt) <= new Date(promotion.startsAt)) return false;
    const existing = promotion.id ? state.promotions.find((p) => p.id === promotion.id) : undefined;
    const method = promotion.id ? "PATCH" : "POST";
    const payload = { id: promotion.id, productId: promotion.productId, promoPrice: promotion.promoPrice, startsAt: promotion.startsAt, endsAt: promotion.endsAt, ...(existing ? { expectedVersion: existing.version ?? 1 } : {}) };
    const result = await callMobFlowApi("/api/mobflow/promotions", { method, body: JSON.stringify(payload) });
    if (!result.response.ok || result.body.ok !== true || !result.body.promotion) throw new Error(String(result.body.error ?? "Falha ao salvar promoção no Neon."));
    const item = result.body.promotion as Promotion;
    set({ promotions: item.id === existing?.id ? state.promotions.map((p) => p.id === item.id ? item : p) : [item, ...state.promotions] }, { persist: false });
    return true;
  },
  async deletePromotion(id: string) {
    const existing = state.promotions.find((p) => p.id === id);
    if (!existing) throw new Error("Promoção não encontrada na lista atual.");
    const result = await callMobFlowApi("/api/mobflow/promotions", { method: "DELETE", body: JSON.stringify({ id, expectedVersion: existing.version ?? 1 }) });
    if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Falha ao excluir promoção no Neon."));
    set({ promotions: state.promotions.filter((p) => p.id !== id) }, { persist: false });
  },
  async resetAppData() {
    // Descarta também comandos offline antigos para que vendas/movimentos não reapareçam após a limpeza.
    if (cloudAccountId) {
      await persistQueue.catch(() => undefined);
      await syncOutbox.clearTenant(cloudAccountId);
      writeOutboxBackup(readOutboxBackup().filter((command) => command.tenantId !== cloudAccountId));
    }
    set({
      contacts: [],
      products: [],
      cart: [],
      sales: [],
      stockMovements: [],
      cashSessions: [],
      cashMovements: [],
      conferences: [],
      receiving: [],
      manualExpiries: [],
      stockAdjustments: [],
      stockWriteoffs: [],
      stockTransfers: [],
      promotions: [],
      suppliers: [],
      settings: { companyName: "" },
    });
  },
  async refreshCatalog() {
    if (catalogRefreshBarrier) await catalogRefreshBarrier;
    let releaseBarrier!: () => void;
    catalogRefreshBarrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    try {
      const previous = state.products ?? [];
      const products = await readPreviewNeonCatalog(previous, "full");
      set({ products, cart: (state.cart ?? []).filter((item) => products.some((product) => product.id === item.productId)) }, { persist: false, catalog: false });
      const tenantId = cloudAccountId ?? (typeof localStorage !== "undefined" ? localStorage.getItem(OWNER_KEY) : null);
      if (tenantId) void refreshOfflineProductSearchIndex(tenantId).catch((error) => console.warn("[MobFlow Offline Search] Atualização completa do índice não concluída:", error));
      return products.length;
    } finally {
      releaseBarrier();
      catalogRefreshBarrier = null;
    }
  },
  async loadStockCatalog() {
    if (isDesktopRuntime()) return loadDesktopInventoryProducts();
    return readPreviewNeonCatalog(state.products ?? [], "full", true);
  },
  async lookupCatalogBarcode(barcode: string): Promise<Product | null> {
    const value = barcode.trim();
    if (!value) return null;
    const params = new URLSearchParams({ limit: "1", barcode: value });
    const result = await callMobFlowApi("/api/mobflow/products?" + params.toString());
    if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.products)) {
      throw new Error(String(result.body.error ?? "Falha ao consultar o código no Neon."));
    }
    return (result.body.products[0] as Product | undefined) ?? null;
  },
  async searchCatalogProducts(query: string, limit = 100): Promise<Product[]> {
    const term = query.trim();
    if (!term) return [];
    const params = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, limit))), q: term });
    const result = await callMobFlowApi("/api/mobflow/products?" + params.toString());
    if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.products)) {
      throw new Error(String(result.body.error ?? "Falha ao complementar a busca no Neon."));
    }
    return result.body.products as Product[];
  },
  async loadStockCatalogPage(filters: StockCatalogFilters = {}): Promise<StockCatalogPage> {
    if (isDesktopRuntime()) {
      // Online EXE inventory uses the same authoritative Neon pagination and
      // summary endpoints as the official web inventory screen. Offline mode
      // reads the last completely committed IndexedDB catalog.
      if (filters.requireNeon && (isDesktopOffline() || !cloudReady)) {
        throw new Error("A exportação do estoque exige conexão com a Neon. Conecte-se à internet e tente novamente.");
      }
      if (!isDesktopOffline() && cloudReady) {
        const pageLimit = Math.min(500, Math.max(1, Math.floor(filters.limit ?? 50)));
        const params = new URLSearchParams({
          limit: String(pageLimit),
          active: filters.active === "inactive" ? "false" : filters.active === "active" ? "true" : "all",
        });
        if (filters.q?.trim()) params.set("q", filters.q.trim());
        if (filters.cursor) params.set("cursor", filters.cursor);
        if (filters.stock === "low") params.set("low", "true");
        if (filters.stock === "negative") params.set("stock", "negative");
        const result = await callMobFlowApi("/api/mobflow/products?" + params.toString());
        if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.products)) {
          throw new Error(String(result.body.error ?? "Falha ao consultar a página do estoque no Neon."));
        }
        let summary: StockCatalogSummary | null = null;
        if (filters.includeSummary !== false && !filters.cursor) {
          const summaryResult = await callMobFlowApi("/api/mobflow/products?projection=summary");
          const raw = summaryResult.body.summary as Record<string, unknown> | undefined;
          if (summaryResult.response.ok && summaryResult.body.ok === true && raw) {
            summary = {
              total: Number(raw.total ?? 0),
              active: Number(raw.active ?? 0),
              inactive: Number(raw.inactive ?? 0),
              lowStock: Number(raw.low ?? 0),
              inventoryValue: Number(raw.value ?? 0),
            };
          }
        }
        return {
          products: (result.body.products as Array<Record<string, unknown>>).map(mapCatalogSearchProduct).filter((product) => product.id),
          hasMore: result.body.hasMore === true,
          nextCursor: typeof result.body.nextCursor === "string" ? result.body.nextCursor : null,
          summary,
        };
      }
      const products = await loadDesktopInventoryProducts();
      return buildDesktopStockCatalogPage(products, filters);
    }
    const params = new URLSearchParams({
      limit: "100",
      active: filters.active ?? "all",
      stock: filters.stock ?? "all",
    });
    if (filters.q?.trim()) params.set("q", filters.q.trim());
    if (filters.category?.trim()) params.set("category", filters.category.trim());
    if (filters.cursor) params.set("cursor", filters.cursor);
    if (filters.includeSummary === false) params.set("summary", "0");
    const result = await callMobFlowApi("/api/mobflow/products/inventory?" + params.toString());
    if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.products)) {
      throw new Error(String(result.body.error ?? "Falha ao consultar a página do inventário no Neon."));
    }
    return {
      products: result.body.products as Product[],
      hasMore: result.body.hasMore === true,
      nextCursor: typeof result.body.nextCursor === "string" ? result.body.nextCursor : null,
      summary: result.body.summary ? result.body.summary as StockCatalogSummary : null,
    };
  },
  async loadStockProductCost(productId: string): Promise<number> {
    if (isDesktopRuntime()) {
      const products = await loadDesktopInventoryProducts();
      const product = products.find((item) => item.id === productId);
      if (!product) throw new Error("Produto não encontrado no catálogo local deste computador.");
      return Number(product.cost ?? 0);
    }
    const result = await callMobFlowApi("/api/mobflow/products/details?productId=" + encodeURIComponent(productId) + "&includeSales=0");
    if (!result.response.ok || result.body.ok !== true || typeof result.body.cost !== "number") {
      throw new Error(String(result.body.error ?? "Falha ao consultar o custo do produto no Neon."));
    }
    return result.body.cost;
  },
  async loadStockProductDetails(productId: string): Promise<StockProductDetails> {
    if (isDesktopRuntime()) {
      const products = await loadDesktopInventoryProducts();
      const product = products.find((item) => item.id === productId);
      if (!product) throw new Error("Produto não encontrado no catálogo local deste computador.");
      const matchingSales = state.sales.filter((sale) => sale.items.some((item) => item.productId === productId));
      const soldItems = matchingSales.flatMap((sale) => sale.items.filter((item) => item.productId === productId));
      const unitsSold = soldItems.reduce((sum, item) => sum + item.qty, 0);
      const revenue = soldItems.reduce((sum, item) => sum + item.qty * item.price, 0);
      const costTotal = soldItems.reduce((sum, item) => sum + item.qty * Number(item.cost ?? product.cost ?? 0), 0);
      return { cost: Number(product.cost ?? 0), unitsSold, salesCount: matchingSales.length, revenue, costTotal, grossProfit: revenue - costTotal };
    }
    const result = await callMobFlowApi("/api/mobflow/products/details?productId=" + encodeURIComponent(productId));
    if (!result.response.ok || result.body.ok !== true || !result.body.details) {
      throw new Error(String(result.body.error ?? "Falha ao consultar os detalhes do produto no Neon."));
    }
    return result.body.details as StockProductDetails;
  },
  async setProductActive(product: Product, active: boolean): Promise<Product> {
    if (!Number.isSafeInteger(Number(product.version))) throw new Error("Não foi possível confirmar a versão deste produto. Atualize a lista e tente novamente.");
    const result = await callMobFlowApi("/api/mobflow/products", { method: "PATCH", body: JSON.stringify({ id: product.id, expectedVersion: Number(product.version), active }) });
    const saved = result.body.product as Product | undefined;
    if (!result.response.ok || result.body.ok !== true || !saved || saved.id !== product.id || saved.active !== active || !Number.isSafeInteger(Number(saved.version))) throw new Error(String(result.body.error ?? "O servidor não confirmou a alteração de situação do produto."));
    const updated = { ...product, ...saved, active };
    const products = active
      ? (state.products.some((item) => item.id === updated.id) ? state.products.map((item) => item.id === updated.id ? updated : item) : [updated, ...state.products])
      : state.products.filter((item) => item.id !== updated.id);
    set({ products }, { persist: false });
    return updated;
  },
  applyCatalogProduct(product: Product) {
    const existing = state.products.some((item) => item.id === product.id);
    // The relational catalog API already committed this product and its sync event.
    // Do not race that transaction with a stale whole-app-state PUT.
    set({ products: product.active === false
      ? state.products.filter((item) => item.id !== product.id)
      : existing
        ? state.products.map((item) => item.id === product.id ? { ...item, ...product, active: true } : item)
        : [{ ...product, active: true }, ...state.products] }, { persist: false });
  },
  applyCatalogProducts(products: Product[]) {
    if (!products.length) return;
    const byId = new Map(state.products.map((product) => [product.id, product]));
    for (const product of products) byId.set(product.id, { ...byId.get(product.id), ...product, active: true } as Product);
    const incoming = new Set(products.map((product) => product.id));
    const merged = [...state.products.filter((product) => !incoming.has(product.id)), ...products.map((product) => byId.get(product.id)!)];
    set({ products: merged }, { persist: false });
  },
  saveProduct(p: Omit<Product, "id"> & { id?: string | undefined }) {
    if (p.id && state.products.some((x) => x.id === p.id)) {
      const old = state.products.find((x) => x.id === p.id);
      const updated = { ...old, ...p, id: p.id } as Product;
      const movements = old && old.stock !== updated.stock ? [movementEntry({ operationId: `manual:${uid()}`, date: new Date().toISOString(), type: "Ajuste manual", productId: old.id, productCode: old.code, productName: old.name, unit: old.unit, quantity: Math.abs(updated.stock - old.stock), totalValue: Math.round(Math.abs(updated.stock - old.stock) * updated.price * 100) / 100, stockBefore: old.stock, stockAfter: updated.stock, delta: updated.stock - old.stock, details: "Alteração manual do cadastro" })] : [];
      set({ products: state.products.map((x) => (x.id === p.id ? updated : x)), stockMovements: [...movements, ...(state.stockMovements ?? [])] });
    } else if (p.id) {
      const product = { ...p, id: p.id } as Product;
      set({ products: [product, ...state.products] });
    } else {
      const id = uid();
      const product = { ...p, id } as Product;
      const movements = product.stock > 0 ? [movementEntry({ id: `cadastro:${id}`, operationId: id, date: new Date().toISOString(), type: "Cadastro", productId: id, productCode: product.code, productName: product.name, unit: product.unit, quantity: product.stock, totalValue: Math.round(product.stock * product.price * 100) / 100, stockBefore: 0, stockAfter: product.stock, delta: product.stock, details: "Estoque inicial do cadastro" })] : [];
      set({ products: [product, ...state.products], stockMovements: [...movements, ...(state.stockMovements ?? [])] });
    }
  },
  importProducts(rows: { code: string; name: string; qty: number; price?: number | undefined }[], mode: "replace" | "add") {
    const products = [...state.products];
    let created = 0, updated = 0;
    for (const r of rows) {
      const i = products.findIndex((p) => p.code === r.code);
      if (i >= 0) {
        const p = products[i]!;
        products[i] = { ...p, name: r.name || p.name, stock: mode === "add" ? p.stock + r.qty : r.qty, price: r.price ?? p.price };
        updated++;
      } else {
        products.unshift({ id: uid(), code: r.code, name: r.name || r.code, price: r.price ?? 0, stock: r.qty, minStock: 5, category: "Geral", unit: "un", ref: undefined, cost: undefined });
        created++;
      }
    }
    const stockMovements: StockMovement[] = [];
    for (const product of products) {
      const previous = state.products.find((p) => p.id === product.id);
      if (!previous) {
        if (product.stock > 0) stockMovements.push(movementEntry({ id: `import:${product.id}:${uid()}`, operationId: `import:${product.id}`, date: new Date().toISOString(), type: "Importação", productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, quantity: product.stock, totalValue: Math.round(product.stock * product.price * 100) / 100, stockBefore: 0, stockAfter: product.stock, delta: product.stock, details: "Produto incluído pela importação" }));
      } else if (previous.stock !== product.stock) {
        stockMovements.push(movementEntry({ operationId: `import:${uid()}`, date: new Date().toISOString(), type: "Importação", productId: product.id, productCode: product.code, productName: product.name, unit: product.unit, quantity: Math.abs(product.stock - previous.stock), totalValue: Math.round(Math.abs(product.stock - previous.stock) * product.price * 100) / 100, stockBefore: previous.stock, stockAfter: product.stock, delta: product.stock - previous.stock, details: `Importação em modo ${mode}` }));
      }
    }
    set({ products, stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] });
    return { created, updated };
  },
  updateField(id: string, field: "price" | "stock", value: number) {
    const product = state.products.find((x) => x.id === id);
    if (!product) return;
    const movements = field === "stock" && product.stock !== value ? [movementEntry({ operationId: `field:${uid()}`, date: new Date().toISOString(), type: "Ajuste manual", productId: id, productCode: product.code, productName: product.name, unit: product.unit, quantity: Math.abs(value - product.stock), totalValue: Math.round(Math.abs(value - product.stock) * product.price * 100) / 100, stockBefore: product.stock, stockAfter: value, delta: value - product.stock, details: "Alteração direta do estoque" })] : [];
    set({ products: state.products.map((x) => (x.id === id ? { ...x, [field]: value } : x)), stockMovements: [...movements, ...(state.stockMovements ?? [])] });
  },
  applyStockAdjustmentBatch(input: { reason: string; items: { productId: string; mode: "somar" | "definir"; quantity: number }[]; requireOnline?: boolean }) {
    const reason = input.reason.trim();
    if (!reason || !input.items.length) return false;
    // Index the catalog once so large spreadsheet counts do not repeatedly scan it.
    const productsById = new Map(state.products.map((product) => [product.id, product]));
    const prepared = input.items.map((item) => {
      const product = productsById.get(item.productId);
      if (!product || !Number.isFinite(item.quantity) || item.quantity < 0) return null;
      if (product.unit !== "kg" && !Number.isInteger(item.quantity)) return null;
      const quantity = product.unit === "kg" ? Math.round(item.quantity * 1000) / 1000 : item.quantity;
      const newStock = item.mode === "somar" ? product.stock + quantity : quantity;
      return {
        productId: product.id, code: product.code, ref: product.ref, name: product.name, unit: product.unit,
        mode: item.mode, quantity, previousStock: product.stock, newStock,
      };
    });
    if (prepared.some((item) => item === null)) return false;
    const items = prepared as StockAdjustment["items"];
    const id = uid();
    const adjustment: StockAdjustment = {
      id, date: new Date().toISOString(), reason,
      operator: typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || undefined : undefined,
      items,
    };
    const changedById = new Map(items.map((item) => [item.productId, item]));
    const updatedProducts = state.products.map((product) => {
      const changed = changedById.get(product.id);
      return changed ? { ...product, stock: changed.newStock } : product;
    });
    const stockMovements = items.map((item) => movementEntry({ id: `${id}:${item.productId}`, operationId: id, date: adjustment.date, type: "Balanço", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: Math.abs(item.newStock - item.previousStock), totalValue: Math.round(Math.abs(item.newStock - item.previousStock) * (productsById.get(item.productId)?.price ?? 0) * 100) / 100, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, details: reason }));
    const queued = enqueueDomainCommand("stock", {
      operationId: id, operationType: "adjustment", reason,
      items: items.map((item) => ({ productId: item.productId, mode: item.mode === "definir" ? "set" : "add", quantity: item.quantity })),
    }, { requireOnline: input.requireOnline });
    if (isDesktopRuntime() && !queued) return false;
    if (!queued || incrementalSyncEnabled() || isDesktopRuntime()) {
      set({ products: updatedProducts, stockAdjustments: [adjustment, ...(state.stockAdjustments ?? [])], stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] }, { persist: !queued });
    }
    // With incremental sync disabled, enqueueDomainCommand commits through Neon and
    // hydrateStore refreshes the authoritative state before confirmLastDomainCommand resolves.
    return id;
  },
  async applyStockWriteoff(input: { reason: "Perda" | "Consumo" | "Doação"; donationDestination?: string | undefined; costMode: "compra" | "venda" | "media"; items: { productId: string; quantity: number }[]; requireOnline?: boolean }) {
    const reason = input.reason;
    if (!input.items.length || (reason === "Doação" && !input.donationDestination?.trim())) return false;
    const prepared = input.items.map((item) => {
      const p = state.products.find((x) => x.id === item.productId);
      if (!p || !Number.isFinite(item.quantity) || item.quantity <= 0 || (p.unit !== "kg" && !Number.isInteger(item.quantity))) return null;
      const quantity = p.unit === "kg" ? Math.round(item.quantity * 1000) / 1000 : item.quantity;
      const purchase = Math.max(0, p.cost ?? 0);
      const sale = Math.max(0, p.price ?? 0);
      const unitCost = input.costMode === "compra" ? purchase : input.costMode === "venda" ? sale : (purchase + sale) / 2;
      return { productId: p.id, code: p.code, ref: p.ref, name: p.name, unit: p.unit, quantity, previousStock: p.stock, newStock: Math.round((p.stock - quantity) * 1000) / 1000, costMode: input.costMode, unitCost, totalCost: Math.round(unitCost * quantity * 100) / 100 };
    });
    if (prepared.some((x) => x === null)) return false;
    const items = prepared as StockWriteoff["items"];
    const existing = state.stockWriteoffs ?? [];
    const sequence = existing.length + 10;
    const now = new Date();
    const entry: StockWriteoff = {
      id: uid(), number: `NF: ${String(sequence).padStart(5, "0")}`,
      date: now.toISOString(), reason, donationDestination: reason === "Doação" ? input.donationDestination?.trim() : undefined,
      costMode: input.costMode,
      operator: typeof window !== "undefined" ? sessionStorage.getItem("mobflow-username")?.trim() || undefined : undefined,
      items,
    };
    if (isDesktopRuntime()) {
      const idempotencyKey = crypto.randomUUID();
      const queued = enqueueDomainCommand("stock", {
        operationId: entry.id, idempotencyKey, operationType: "writeoff",
        reason, costMode: input.costMode, donationDestination: entry.donationDestination,
        number: entry.number, items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
      }, { requireOnline: input.requireOnline });
      if (!queued) return false;
      const products = state.products.map((product) => {
        const item = items.find((candidate) => candidate.productId === product.id);
        return item ? { ...product, stock: item.newStock } : product;
      });
      const movements = items.map((item) => movementEntry({
        id: `${entry.id}:${item.productId}`, operationId: entry.id, date: entry.date, type: "Baixa",
        productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit,
        quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock,
        stockAfter: item.newStock, delta: item.newStock - item.previousStock,
        details: `${entry.number} · ${entry.reason}`,
      }));
      set({ products, stockWriteoffs: [entry, ...(state.stockWriteoffs ?? [])], stockMovements: [...movements, ...(state.stockMovements ?? [])] }, { persist: false });
      return entry;
    }
    try {
      const result = await callMobFlowApi("/api/mobflow/stock", {
        method: "POST",
        body: JSON.stringify({
          operationId: entry.id, idempotencyKey: crypto.randomUUID(), operationType: "writeoff",
          reason, costMode: input.costMode, donationDestination: entry.donationDestination,
          number: entry.number, items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        }),
      });
      if (!result.response.ok || result.body.ok !== true) {
        throw new Error(String(result.body.error ?? "O Neon não confirmou a baixa."));
      }
      await hydrateStore();
      return entry;
    } catch (error) {
      // Reconcile before permitting a retry: the server may have committed even
      // if the response was lost. Never apply the stock deduction a second time.
      await hydrateStore().catch(() => undefined);
      if ((state.stockWriteoffs ?? []).some((item) => item.id === entry.id)) return entry;
      console.error("[MobFlow Writeoff]", error);
      return false;
    }
  },
  async applyStockTransfer(input: { destinationName: string; destinationDocument?: string; destinationPhone?: string; destinationStreet?: string; destinationNumber?: string; destinationCep?: string; destinationNeighborhood?: string; destinationCity?: string; destinationState?: string; costMode: "compra" | "venda" | "media"; items: { productId: string; quantity: number }[]; requireOnline?: boolean }) {
    if (!input.destinationName.trim() || !input.items.length) return false;
    const prepared = input.items.map((item) => {
      const p = state.products.find((x) => x.id === item.productId);
      if (!p || !Number.isFinite(item.quantity) || item.quantity <= 0 || (p.unit !== "kg" && !Number.isInteger(item.quantity))) return null;
      const quantity = p.unit === "kg" ? Math.round(item.quantity * 1000) / 1000 : item.quantity;
      const purchase = Math.max(0, p.cost ?? 0), sale = Math.max(0, p.price ?? 0);
      const unitCost = input.costMode === "compra" ? purchase : input.costMode === "venda" ? sale : (purchase + sale) / 2;
      return { productId: p.id, code: p.code, ref: p.ref, name: p.name, unit: p.unit, quantity, previousStock: p.stock, newStock: Math.round((p.stock - quantity) * 1000) / 1000, costMode: input.costMode, unitCost, totalCost: Math.round(unitCost * quantity * 100) / 100 };
    });
    if (prepared.some((item) => item === null)) return false;
    const items = prepared as StockWriteoffItem[];
    const sequence = (state.stockTransfers ?? []).length + 10;
    const entry: StockTransfer = {
      id: uid(), number: "NF:" + String(sequence).padStart(4, "0"), date: new Date().toISOString(),
      reason: "Transferência de produtos, Vendas", destinationName: input.destinationName.trim(),
      destinationDocument: input.destinationDocument?.trim() || undefined, destinationPhone: input.destinationPhone?.trim() || undefined,
      destinationStreet: input.destinationStreet?.trim() || undefined, destinationNumber: input.destinationNumber?.trim() || undefined,
      destinationCep: input.destinationCep?.trim() || undefined, destinationNeighborhood: input.destinationNeighborhood?.trim() || undefined,
      destinationCity: input.destinationCity?.trim() || undefined, destinationState: input.destinationState?.trim() || undefined,
      costMode: input.costMode, operator: currentOperator(), items,
    };
    if (isDesktopRuntime()) {
      const idempotencyKey = crypto.randomUUID();
      const queued = enqueueDomainCommand("stock", {
        operationId: entry.id, idempotencyKey, operationType: "transfer",
        reason: entry.reason, number: entry.number, costMode: input.costMode,
        destinationName: entry.destinationName, destinationDocument: entry.destinationDocument,
        destinationPhone: entry.destinationPhone, destinationStreet: entry.destinationStreet,
        destinationNumber: entry.destinationNumber, destinationCep: entry.destinationCep,
        destinationNeighborhood: entry.destinationNeighborhood, destinationCity: entry.destinationCity,
        destinationState: entry.destinationState,
        items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
      }, { requireOnline: input.requireOnline });
      if (!queued) return false;
      const products = state.products.map((product) => {
        const item = items.find((candidate) => candidate.productId === product.id);
        return item ? { ...product, stock: item.newStock } : product;
      });
      const movements = items.map((item) => movementEntry({
        id: `${entry.id}:${item.productId}`, operationId: entry.id, date: entry.date, type: "Transferência",
        productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit,
        quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock,
        stockAfter: item.newStock, delta: item.newStock - item.previousStock,
        details: `${entry.number} · Destino: ${entry.destinationName}`,
      }));
      set({ products, stockTransfers: [entry, ...(state.stockTransfers ?? [])], stockMovements: [...movements, ...(state.stockMovements ?? [])] }, { persist: false });
      return entry;
    }
    try {
      const result = await callMobFlowApi("/api/mobflow/stock", {
        method: "POST",
        body: JSON.stringify({
          operationId: entry.id, idempotencyKey: crypto.randomUUID(), operationType: "transfer",
          reason: entry.reason, number: entry.number, costMode: input.costMode, destinationName: entry.destinationName,
          destinationDocument: entry.destinationDocument, destinationPhone: entry.destinationPhone,
          destinationStreet: entry.destinationStreet, destinationNumber: entry.destinationNumber, destinationCep: entry.destinationCep,
          destinationNeighborhood: entry.destinationNeighborhood, destinationCity: entry.destinationCity, destinationState: entry.destinationState,
          items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        }),
      });
      if (!result.response.ok || result.body.ok !== true) { console.error("[MobFlow Transfer]", result.body.error ?? result.response.status); return false; }
      await hydrateStore();
      return entry;
      } catch (error) {
      // The server may commit and the response may be lost. Reload the relational
      // snapshot before telling the operator to retry, otherwise stock could be deducted twice.
      await hydrateStore().catch(() => undefined);
      if ((state.stockTransfers ?? []).some((item) => item.id === entry.id)) return entry;
      console.error("[MobFlow Transfer]", error);
      return false;
    }
  },
  async attachStockTransferDocument(id: string, document: unknown) { if (!id || !document || typeof document !== "object" || Array.isArray(document)) return false; if (!(state.stockTransfers ?? []).some((item) => item.id === id)) return false; const result = await callMobFlowApi("/api/mobflow/stock", { method: "POST", body: JSON.stringify({ action: "attach_transfer_document", operationId: id, document }) }); if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Não foi possível salvar a DANFE da transferência no histórico.")); const next = (state.stockTransfers ?? []).map((item) => item.id === id ? { ...item, accessKey: (document as any).accessKey, document } : item); set({ stockTransfers: next }, { persist: false }); return true; },
  attachStockWriteoffDocument(id: string, document: unknown) {
    if (!(state.stockWriteoffs ?? []).some((item) => item.id === id)) return false;
    set({ stockWriteoffs: (state.stockWriteoffs ?? []).map((item) => item.id === id ? { ...item, document } : item) });
    return true;
  },
  deleteProduct(id: string) {
    const neonCatalog = import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon";
    // In Neon mode the archive/delete event was already committed by DELETE /products.
    // Avoid a second, stale app_state write that can produce a harmless CAS 409.
    set(
      { products: state.products.filter((x) => x.id !== id), cart: state.cart.filter((c) => c.productId !== id) },
      { persist: !neonCatalog },
    );
  },
  newConference(name: string): string {
    const c: Conference = { id: uid(), name: name || `Conferência ${new Date().toLocaleDateString("pt-BR")}`, date: new Date().toISOString(), status: "aberta", counts: {}, unknown: [] };
    set({ conferences: [c, ...(state.conferences ?? [])] });
    return c.id;
  },
  patchConference(id: string, fn: (c: Conference) => Conference) {
    set({ conferences: state.conferences.map((c) => (c.id === id ? fn(c) : c)) });
  },
  countCode(confId: string, code: string, qty = 1): Product | null {
    const p = state.products.find((x) => productHasBarcode(x, code));
    actions.patchConference(confId, (c) => p
      ? { ...c, counts: { ...c.counts, [p.id]: Math.max(0, (c.counts[p.id] ?? 0) + qty) } }
      : { ...c, unknown: c.unknown.includes(code) ? c.unknown : [...c.unknown, code] });
    return p ?? null;
  },
  setCount(confId: string, productId: string, n: number) {
    actions.patchConference(confId, (c) => ({ ...c, counts: { ...c.counts, [productId]: Math.max(0, n) } }));
  },
  setExpiry(confId: string, productId: string, expiry: string) {
    actions.patchConference(confId, (c) => ({ ...c, expiries: { ...(c.expiries ?? {}), [productId]: expiry } }));
  },
  finishConference(id: string, adjust: boolean) {
    const conf = state.conferences.find((c) => c.id === id);
    if (!conf) return;
    const products = adjust ? state.products.map((p) => (p.id in conf.counts ? { ...p, stock: conf.counts[p.id]! } : p)) : state.products;
    const stockMovements = adjust ? state.products.filter((p) => p.id in conf.counts && p.stock !== conf.counts[p.id]!).map((p) => movementEntry({ id: `${id}:${p.id}`, operationId: id, date: new Date().toISOString(), type: "Balanço", productId: p.id, productCode: p.code, productName: p.name, unit: p.unit, quantity: Math.abs(conf.counts[p.id]! - p.stock), totalValue: Math.round(Math.abs(conf.counts[p.id]! - p.stock) * p.price * 100) / 100, stockBefore: p.stock, stockAfter: conf.counts[p.id]!, delta: conf.counts[p.id]! - p.stock, details: conf.name })) : [];
    set({ products, conferences: state.conferences.map((c) => (c.id === id ? { ...c, status: "finalizada", adjusted: adjust } : c)), stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] });
  },
  addManualExpiry(productId: string, expiry: string, quantity: number) {
    const product = state.products.find((p) => p.id === productId);
    if (!product || !expiry || !Number.isFinite(quantity) || quantity <= 0) return false;
    const [year, month, day] = expiry.split("-").map(Number);
    const formattedExpiry = year && month && day
      ? `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`
      : expiry;
    const allocated = (state.manualExpiries ?? []).filter((e) => e.productId === productId).reduce((sum, e) => sum + e.quantity, 0);
    if (quantity > product.stock - allocated) return false;
    const entry: ManualExpiry = { id: uid(), productId: product.id, name: product.name, quantity, expiry: formattedExpiry, unit: product.unit };
    set({ manualExpiries: [entry, ...(state.manualExpiries ?? [])] });
    return true;
  },
  updateManualExpiry(noteId: string, productId: string, expiry: string, quantity: number) {
    const product = state.products.find((p) => p.id === productId);
    const existing = (state.manualExpiries ?? []).find((e) => e.id === noteId);
    if (!product || !existing || !expiry || !Number.isFinite(quantity) || quantity <= 0) return false;
    const [year, month, day] = expiry.split("-").map(Number);
    const formattedExpiry = year && month && day
      ? `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`
      : expiry;
    const allocatedElsewhere = (state.manualExpiries ?? []).filter((e) => e.productId === productId && e.id !== noteId).reduce((sum, e) => sum + e.quantity, 0);
    if (quantity > product.stock - allocatedElsewhere) return false;
    set({ manualExpiries: (state.manualExpiries ?? []).map((e) => e.id === noteId ? { ...e, productId: product.id, name: product.name, quantity, expiry: formattedExpiry, unit: product.unit } : e) });
    return true;
  },
  deleteManualExpiry(noteId: string) {
    if (!(state.manualExpiries ?? []).some((e) => e.id === noteId)) return false;
    set({ manualExpiries: (state.manualExpiries ?? []).filter((e) => e.id !== noteId) });
    return true;
  },
  async createReceiving(number: string, supplier: string, supplierCnpj: string | undefined, items: { productId: string; expected: number }[]) {
    const receiving: ReceivingNote = {
      id: uid(), number: number.trim() || "Sem número", supplier: supplier.trim() || "Fornecedor não informado", supplierCnpj: supplierCnpj?.trim() || undefined,
      date: new Date().toISOString(),
      items: items.map((i) => {
        const p = state.products.find((x) => x.id === i.productId)!;
        return { productId: p.id, name: p.name, code: p.code, barcodes: p.barcodes ?? [], expected: Math.max(0, i.expected), unit: p.unit };
      }),
      status: "pendente",
    };
    set({ receiving: [receiving, ...(state.receiving ?? [])], suppliers: supplier.trim() ? (() => { const name = supplier.trim(); const cnpj = supplierCnpj?.trim() || undefined; const existing = (state.suppliers ?? []).find(s => s.name.toLowerCase() === name.toLowerCase()); return existing ? (state.suppliers ?? []).map(s => s.name.toLowerCase() === name.toLowerCase() ? { ...s, name, cnpj: cnpj || s.cnpj } : s) : [{ name, cnpj }, ...(state.suppliers ?? [])]; })() : (state.suppliers ?? []) });
    await persistReceivingRecord(receiving);
    return receiving.id;
  },
  async updateReceiving(id: string, patch: Partial<Pick<ReceivingNote, "number" | "supplier">>) {
    const updated = (state.receiving ?? []).map((n) => n.id === id ? { ...n, ...patch } : n); set({ receiving: updated });
    const note = updated.find((n) => n.id === id); if (note) await persistReceivingRecord(note);
  },
  async addReceivingItems(id: string, items: { productId: string; expected: number }[]) {
    const note = (state.receiving ?? []).find((n) => n.id === id);
    if (!note || note.status !== "pendente") return;
    const additions = items
      .map((item) => {
        const p = state.products.find((x) => x.id === item.productId);
        const expected = Number(item.expected);
        return p && Number.isFinite(expected) && expected > 0
          ? { productId: p.id, name: p.name, code: p.code, barcodes: p.barcodes ?? [], expected, unit: p.unit as "un" | "kg" }
          : null;
      })
      .filter(Boolean) as ReceivingItem[];
    if (!additions.length) return;
    const merged = [...note.items];
    for (const item of additions) {
      const existing = merged.find((i) => i.productId === item.productId);
      if (existing) existing.expected += item.expected;
      else merged.push(item);
    }
    const updatedNote = { ...note, items: merged };
    const previousReceiving = state.receiving ?? [];
    set({ receiving: previousReceiving.map((n) => n.id === id ? updatedNote : n) });
    try {
      await persistReceivingRecord(updatedNote);
    } catch (error) {
      set({ receiving: previousReceiving });
      throw error;
    }
  },
  startReceivingConference(receivingId: string) {
    const n = (state.receiving ?? []).find((x) => x.id === receivingId);
    if (!n || n.status !== "pendente") return null;
    const existing = state.conferences.find((c) => c.receivingId === receivingId && c.status === "aberta");
    if (existing) return existing.id;
    const c: Conference = {
      id: uid(), name: `Nota ${n.number} · ${n.supplier}`, date: new Date().toISOString(),
      status: "aberta", counts: {}, unknown: [], extraCounts: {}, extraExpiries: {}, receivingId,
    };
    set({ conferences: [c, ...(state.conferences ?? [])] });
    void persistReceivingConference(c).catch((error)=>console.error("[MobFlow Receiving]",error));
    return c.id;
  },
  saveReceivingConferenceDraft(receivingId: string, counts: Record<string, number>, expiries: Record<string, string>, extraCounts: Record<string, number>, extraExpiries: Record<string, string>) {
    const note = (state.receiving ?? []).find((n) => n.id === receivingId);
    if (!note || note.status !== "pendente") return;
    let conference = state.conferences.find((c) => c.receivingId === receivingId && c.status === "aberta");
    if (!conference) {
      conference = {
        id: uid(), name: `Nota ${note.number} · ${note.supplier}`, date: new Date().toISOString(),
        status: "aberta", counts: {}, unknown: [], extraCounts: {}, extraExpiries: {}, receivingId,
      };
      set({ conferences: [conference, ...(state.conferences ?? [])] });
    }
    const updatedConference = { ...conference, counts: { ...counts }, expiries: { ...expiries }, extraCounts: { ...extraCounts }, extraExpiries: { ...extraExpiries } };
    set({ conferences: state.conferences.map((c) => c.id === conference!.id ? updatedConference : c) });
    if (receivingDraftPersistTimer) clearTimeout(receivingDraftPersistTimer);
    receivingDraftPersistTimer = setTimeout(() => { void persistReceivingConference(updatedConference).catch((error)=>console.error("[MobFlow Receiving draft]",error)); }, 500);
  },
  async saveReceivingConference(receivingId: string, counts: Record<string, number>, expiries: Record<string, string>, extraCounts: Record<string, number>, extraExpiries: Record<string, string>) {
    if (receivingDraftPersistTimer) clearTimeout(receivingDraftPersistTimer);
    receivingDraftPersistTimer = null;
    const note = (state.receiving ?? []).find((n) => n.id === receivingId);
    if (!note || note.status !== "pendente") return false;
    const extras = Object.entries(extraCounts).filter(([, received]) => received > 0).map(([productId, received]) => {
      const p = state.products.find((x) => x.id === productId);
      return p ? { productId, name: p.name, received, expiry: extraExpiries[productId] || undefined, unit: p.unit } : null;
    }).filter(Boolean) as ReceivingExtra[];
    const conference: Conference = {
      id: uid(), name: `Nota ${note.number} · ${note.supplier}`, date: new Date().toISOString(),
      status: "finalizada", counts: { ...counts }, unknown: [], receivingId,
      expiries: { ...expiries }, extraCounts: { ...extraCounts }, extraExpiries: { ...extraExpiries },
    };
    const divergent = extras.length > 0 || note.items.some((i) => (counts[i.productId] ?? 0) !== i.expected);
    const updatedReceiving = (state.receiving ?? []).map((n) => n.id === note.id ? {
      ...n,
      items: n.items.map((i) => ({ ...i, received: counts[i.productId] ?? 0, expiry: expiries[i.productId] || undefined })),
      extras, status: "analisando" as const, decisions: {}, decisionCompleted: false, stockReleased: false,
    } : n);
    set({
      receiving: updatedReceiving,
      conferences: [conference, ...(state.conferences ?? []).filter((item) => item.receivingId !== receivingId || item.status !== "aberta")],
    });
    const saved = updatedReceiving.find((n) => n.id === note.id); if (saved) await persistReceivingRecord(saved);
    await persistReceivingConference(conference);
    return true;
  },
  async acceptReceiving(id: string) {
    const note = (state.receiving ?? []).find((n) => n.id === id);
    if (!note || (note.status !== "analisando" && note.status !== "divergente" && note.status !== "conferido") || note.stockReleased || !note.decisionCompleted) return false;
    const result = await callMobFlowApi("/api/mobflow/receiving", {
      method: "POST",
      body: JSON.stringify({ action: "accept", receivingId: id }),
    });
    const data = result.body.data;
    const error = result.response.ok ? null : result.body.error;
    if (error || data !== true) {
      await hydrateStore();
      return false;
    }
    // The RPC is the authoritative stock update in the database. Do not add
    // the received quantities again in client state; reload the committed state
    // so Realtime and local state cannot apply the same receipt twice.
    await hydrateStore();
    return true;
  },
  async finishReceivingAction(id: string) {
    const note = (state.receiving ?? []).find((n) => n.id === id);
    if (!note || !note.stockReleased || !Object.values(note.decisions ?? {}).includes("devolver")) return false;
    if (note.actionCompleted) return true;

    // Persist only the acknowledgement. The generic receiving save endpoint
    // intentionally rejects already released notes and must never be used here.
    const result = await callMobFlowApi("/api/mobflow/receiving", {
      method: "POST",
      body: JSON.stringify({ action: "complete_action", receivingId: id }),
    });
    if (!result.response.ok || result.body.data !== true) {
      await hydrateStore();
      return false;
    }

    const updated = (state.receiving ?? []).map((n) => n.id === id ? { ...n, actionCompleted: true } : n);
    state = { ...state, receiving: updated };
    persistLocalState();
    listeners.forEach((listener) => listener());
    void hydrateStore();
    return true;
  },
  async setReceivingDecision(id: string, productKey: string, decision: "aceitar" | "devolver") {
    // Decisions are a local draft until the user explicitly finalizes them.
    // Do not write the receiving record or emit a Realtime event per button tap.
    const updated = (state.receiving ?? []).map((n) => n.id === id ? { ...n, decisions: { ...(n.decisions ?? {}), [productKey]: decision }, decisionCompleted: false } : n);
    set({ receiving: updated }, { persist: false });
  },
  async completeReceivingDecision(id: string) {
    const note = (state.receiving ?? []).find((n) => n.id === id);
    if (!note || note.status !== "analisando" || note.stockReleased) return false;
    const keys = [...note.items.map(i => i.productId), ...(note.extras ?? []).map(i => i.productId)];
    const decisions = note.decisions ?? {};
    if (!keys.length || keys.some(key => !["aceitar", "devolver"].includes(decisions[key] ?? ""))) return false;

    // Send the current decisions directly. The database validates them and
    // releases accepted quantities in one transaction, avoiding a race where
    // decisionCompleted is not yet persisted when the RPC runs.
    // Make sure the latest conference quantities/status have reached the cloud
    // before the database validates and releases stock.
    await persistQueue;
    const rpcResult = await Promise.race([
      (async () => {
        const result = await callMobFlowApi("/api/mobflow/receiving", {
          method: "POST",
          body: JSON.stringify({ action: "finalize_decisions", receivingId: id, decisions }),
        });
        return {
          data: result.body.data,
          error: result.response.ok ? null : { message: String(result.body.error || "Falha ao finalizar o recebimento.") },
        };
      })(),
      new Promise<{ data: null; error: { message: string } }>((resolve) =>
        setTimeout(() => resolve({ data: null, error: { message: "Tempo limite ao atualizar o estoque." } }), 20000)
      ),
    ]);

    if (rpcResult.error || rpcResult.data !== true) {
      // Keep the local conference and decisions on screen. Hydrating here can
      // replace a just-finished local conference with an older cloud snapshot,
      // forcing the user to count the delivery again.
      return false;
    }

    // Do not call set() here: it persists the whole local state and could
    // overwrite the stock just committed by the RPC with an older snapshot.
    state = {
      ...state,
      receiving: (state.receiving ?? []).map((n) => n.id === id
        ? { ...n, decisions, decisionCompleted: true, status: "aceito", stockReleased: true }
        : n),
    };
    persistLocalState();
    listeners.forEach((l) => l());
    void hydrateStore();
    return true;
  },
  async rejectReceiving(id: string) {
    const updated = (state.receiving ?? []).map((n) => n.id === id ? { ...n, status: "rejeitado" as const, stockReleased: false } : n); set({ receiving: updated });
    const note = updated.find((n) => n.id === id); if (note) void persistReceivingRecord(note).catch((error)=>console.error("[MobFlow Receiving]",error));
  },
  async deleteReceiving(id: string) {
    await deleteReceivingRecord(id);
    set({ receiving: (state.receiving ?? []).filter((n) => n.id !== id), conferences: state.conferences.filter((c) => c.receivingId !== id) });
  },
};

export const normalizeDocument = (v: string) => String(v ?? "").replace(/\D/g, "");
export const formatCpfCnpj = (v: string) => {
  const d = normalizeDocument(v).slice(0, 14);
  if (d.length <= 11) return d
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
  return d
    .replace(/^(\d{2})(\d)/, "$1.$2")
    .replace(/^(\d{2})\.(\d{3})(\d)/, "$1.$2.$3")
    .replace(/\.(\d{3})(\d)/, ".$1/$2")
    .replace(/(\d{4})(\d)/, "$1-$2");
};

export const formatCpf = (v: string) => {
  const d = v.replace(/\D/g, "").slice(0, 11);
  return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
};

export async function saveCurrentPageAsPdf(filename: string) {
  if (typeof window === "undefined") return;
  const desktop = (window as Window & { mobflowDesktop?: { savePdf?: (name: string) => Promise<boolean> } }).mobflowDesktop;
  const runningInElectron = typeof navigator !== "undefined" && /Electron/i.test(navigator.userAgent);
  if (runningInElectron && !desktop) {
    throw new Error("A ponte do Electron não foi carregada. O PDF não será enviado para a tela de impressão; verifique a instalação do EXE.");
  }
  if (desktop) {
    if (typeof desktop.savePdf !== "function") {
      throw new Error("O módulo de salvamento PDF do MobFlow Desktop não foi carregado. Feche e abra novamente o EXE; se persistir, reinstale a versão mais recente.");
    }
    const saved = await desktop.savePdf(filename);
    if (!saved) return;
    return;
  }
  // O navegador mantém o fluxo nativo de impressão/Salvar como PDF.
  window.print();
}

export function printReceipt(s: Sale, companyName = "") {
  const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char));
  let receiptCompanyName = companyName.trim() || state.settings?.companyName?.trim() || "";
  if (!receiptCompanyName && typeof window !== "undefined") {
    try {
      const raw = localStorage.getItem(activeStateKey);
      if (raw) receiptCompanyName = JSON.parse(raw)?.settings?.companyName?.trim() || "";
    } catch {}
  }
  const w = window.open("", "_blank", "width=420,height=720");
  if (!w) return;
  const rows = s.items.map((item) => {
    const product = state.products.find((entry) => entry.id === item.productId);
    const barcode = product?.barcodes?.[0] || product?.code || "";
    const productCode = barcode.replace(/\D/g, "").slice(-5) || "—";
    const quantity = item.qty.toLocaleString("pt-BR", { maximumFractionDigits: 3 });
    const unit = item.unit === "kg" ? "kg" : "un";
    return `<tr>
      <td class="code">${escapeHtml(productCode)}</td>
      <td class="description">${escapeHtml(item.name)}</td>
      <td class="number">${quantity} ${unit}</td>
      <td class="number">R$ ${brl(item.price)}</td>
      <td class="number total">R$ ${brl(item.price * item.qty)}</td>
    </tr>`;
  }).join("");
  const subtotal = s.subtotal ?? s.total + (s.discount ?? 0);
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Comprovante ${escapeHtml(s.id)}</title>
<style>
  @page{size:80mm auto;margin:3mm}
  *{box-sizing:border-box}
  body{font-family:Arial,Helvetica,sans-serif;font-size:10px;line-height:1.35;width:100%;max-width:74mm;margin:0 auto;color:#000;background:#fff}
  h1{text-align:center;font-size:16px;line-height:1.2;margin:0 0 3px;font-weight:700;overflow-wrap:anywhere}
  .subtitle{text-align:center;font-size:10px;letter-spacing:.5px;margin:0 0 8px}
  .meta{margin:5px 0}
  .meta p{margin:2px 0;overflow-wrap:anywhere}
  .rule{border:0;border-top:1px dashed #000;margin:7px 0}
  table{width:100%;border-collapse:collapse;table-layout:fixed}
  th{font-size:8px;text-align:left;font-weight:700;padding:4px 1px;border-top:1px solid #000;border-bottom:1px solid #000;vertical-align:bottom}
  td{font-size:8px;padding:5px 1px;border-bottom:1px dotted #777;vertical-align:top;overflow-wrap:anywhere}
  .code{width:15%;text-align:left}
  .description{width:29%;text-align:left}
  .number{text-align:right;width:18%;white-space:normal}
  .total{font-weight:700;width:20%}
  .summary{margin-top:6px}
  .summary td{border:0;padding:2px 1px;font-size:9px}
  .summary .grand-total td{font-size:12px;font-weight:700;border-top:1px solid #000;border-bottom:1px double #000;padding:5px 1px}
  .center{text-align:center}
  .footer{text-align:center;margin:10px 0 2px;font-size:10px}
  @media screen{body{padding:8px}}
</style></head><body>
<h1>${escapeHtml(receiptCompanyName || "COMPROVANTE DE COMPRA")}</h1>
<p class="subtitle">COMPROVANTE DE COMPRA</p>
<hr class="rule">
<div class="meta">
  <p>Data: ${escapeHtml(new Date(s.date).toLocaleString("pt-BR"))}</p>
  <p>Nº: ${escapeHtml(s.id.toUpperCase())}</p>
  ${s.customer ? `<p>Cliente: ${escapeHtml(s.customer)}</p>` : ""}
  ${s.cpf ? `<p>CPF: ${escapeHtml(s.cpf)}</p>` : ""}
  ${s.seller ? `<p>Vendedor: ${escapeHtml(s.seller)}</p>` : ""}
</div>
<table aria-label="Itens da compra">
  <thead><tr><th class="code">Código</th><th class="description">Descrição</th><th class="number">Qtd.</th><th class="number">V. un.</th><th class="number total">Total</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<table class="summary">
  ${s.discount ? `<tr><td>Subtotal</td><td style="text-align:right">R$ ${brl(subtotal)}</td></tr><tr><td>Desconto</td><td style="text-align:right">- R$ ${brl(s.discount)}</td></tr>` : ""}
  <tr class="grand-total"><td>TOTAL</td><td style="text-align:right">R$ ${brl(s.total)}</td></tr>
  <tr><td>Pagamento</td><td style="text-align:right">${escapeHtml(s.payment)}</td></tr>
  ${s.received && s.received > s.total ? `<tr><td>Recebido</td><td style="text-align:right">R$ ${brl(s.received)}</td></tr><tr><td>Troco</td><td style="text-align:right">R$ ${brl(s.received - s.total)}</td></tr>` : ""}
</table>
<hr class="rule">
<p class="footer">Obrigado pela preferência!</p>
<script>window.onload=()=>window.print();</script>
</body></html>`);
  w.document.close();
}

/** Builds a Pix QR matrix locally with ZXing; the UI renders it as inline SVG. */
export function buildPixQrMatrix(payload: string): { width: number; height: number; path: string } {
  if (!payload.trim()) return { width: 0, height: 0, path: "" };
  const matrix = new QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, 320, 320, new Map());
  const width = matrix.getWidth();
  const height = matrix.getHeight();
  let path = "";
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (matrix.get(x, y)) path += `M${x} ${y}h1v1h-1z`;
    }
  }
  return { width, height, path };
}

export function buildPixPayload(key: string, amount: number, merchantName = "MOBFLOW", city = "SAO PAULO") {
  const clean = (value: string, max: number) => value.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/[^A-Za-z0-9 ]/g, "").trim().slice(0, max).toUpperCase();
  const field = (id: string, value: string) => id + String(value.length).padStart(2, "0") + value;
  const payloadWithoutCrc =
    field("00", "01") +
    field("26", field("00", "BR.GOV.BCB.PIX") + field("01", key.trim().slice(0, 99))) +
    field("52", "0000") +
    field("53", "986") +
    field("54", Math.max(0, amount).toFixed(2)) +
    field("58", "BR") +
    field("59", clean(merchantName, 25) || "MOBFLOW") +
    field("60", clean(city, 15) || "SAO PAULO") +
    field("62", field("05", "***")) +
    "6304";
  let crc = 0xffff;
  for (let i = 0; i < payloadWithoutCrc.length; i++) {
    crc ^= payloadWithoutCrc.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return payloadWithoutCrc + crc.toString(16).toUpperCase().padStart(4, "0");
}

export const brl = (n: number) => n.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * Wait for the first full Neon catalog download before validating the offline
 * snapshot. hydrateStore intentionally starts catalog refresh in the background;
 * a fresh EXE has no previous catalog, so validation must wait for its commit.
 */
export async function ensureDesktopCatalogPrepared(accountId: string) {
  if (!isDesktopRuntime() || !accountId || localStorage.getItem(OWNER_KEY) !== accountId) {
    throw new Error("Não foi possível confirmar a empresa para preparar o catálogo offline.");
  }

  // Fast path: the previously committed catalog is durable in IndexedDB.
  // Check it BEFORE awaiting any background refresh, which may be downloading
  // the entire tenant catalog and must never block a returning desktop operator.
  let status = await getOfflineCatalogStatus(accountId).catch(() => null);
  let syncState = await getOfflineCatalogSyncState(accountId).catch(() => null);
  if (status?.hasCatalog && status.count > 0 && !syncState?.pending) {
    catalogStorageReady = true;
    return status;
  }

  if (catalogRefreshBarrier) await catalogRefreshBarrier;
  status = await getOfflineCatalogStatus(accountId).catch(() => null);
  syncState = await getOfflineCatalogSyncState(accountId).catch(() => null);
  if ((!status?.hasCatalog || status.count <= 0 || syncState?.pending) && !catalogRefreshBarrier) {
    await actions.refreshCatalog();
    status = await getOfflineCatalogStatus(accountId).catch(() => null);
    syncState = await getOfflineCatalogSyncState(accountId).catch(() => null);
  }

  if (!status?.hasCatalog || status.count <= 0 || syncState?.pending) {
    throw new Error("O catálogo de produtos ainda não terminou de baixar e gravar neste computador. Verifique a conexão e tente novamente.");
  }

  catalogStorageReady = true;
  return status;
}

export const productHasBarcode = (product: Pick<Product, "code" | "barcodes">, code: string) => {
  const value = code.trim();
  return !!value && (product.code.trim() === value || (product.barcodes ?? []).some((barcode) => barcode.trim() === value));
};
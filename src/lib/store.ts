import { useSyncExternalStore } from "react";
import { subscribeToTenantEvents } from "@/lib/neon-realtime";
import { SyncOutbox, createSyncCommand, flushSyncOutbox, pullSyncEvents, runIncrementalSync } from "@/lib/sync-outbox";
import { applySyncEventsToState, UnsupportedSyncEventError } from "@/lib/sync-event-apply";
import { getOfflineCatalogStatus, readOfflineCatalog, removeOfflineCatalogProduct, replaceOfflineCatalog, upsertOfflineCatalogProducts } from "@/lib/product-catalog";
import { refreshOfflineProductSearchIndex, syncOfflineProductSearchDelta } from "@/lib/product-search";

export type Product = { id: string; version?: number; active?: boolean; code: string; barcodes?: string[]; ref?: string | undefined; name: string; price: number; cost?: number | undefined; stock: number; minStock: number; category: string; unit: "un" | "kg"; photo?: string | undefined; photoObjectKey?: string | undefined };

const normalizeProductUnit = (unit: unknown): "kg" | "un" => {
  const value = String(unit ?? "").trim().toLowerCase();
  return ["kg", "quilo", "quilograma", "peso", "weight", "kg/g"].includes(value) ? "kg" : "un";
};
export type Promotion = { id: string; productId: string; productName: string; originalPrice: number; promoPrice: number; startsAt: string; endsAt: string; version?: number; updatedAt?: string; eventId?: string };
export type PromotionEvent = { event_id: string; sequence: string; entity_id: string; payload: { operation?: "create" | "update" | "delete"; promotionId?: string; version?: number; promotion?: Record<string, unknown> }; created_at: string };
export type CartItem = { productId: string; qty: number };
export type Payment = "Dinheiro" | "Cartão" | "Pix" | "Fiado";
export type AppSettings = { companyName: string; companyCnpj?: string | undefined; companyPhone?: string | undefined; companyStreet?: string | undefined; companyNumber?: string | undefined; companyCep?: string | undefined; companyComplement?: string | undefined; companyNeighborhood?: string | undefined; companyCity?: string | undefined; companyState?: string | undefined; companyLogo?: string | undefined; companyLogoObjectKey?: string | undefined; pixKey?: string | undefined; pixKeyType?: "telefone" | "cpf" | "cnpj" | "email" | "aleatoria" | undefined };
export type FiadoPayment = { value: number; date: string; method?: "cash" | "card" | "pix"; idempotencyKey?: string; syncStatus?: "pending" | "synced" };
export type Sale = { id: string; syncStatus?: "pending" | "synced"; date: string; cashSessionId?: string; items: { productId?: string; name: string; price: number; cost?: number | undefined; qty: number; unit?: "un" | "kg" | undefined }[]; total: number; profit?: number; subtotal?: number; discount?: number; discountType?: "R$" | "%"; payment: Payment; received?: number | undefined; customer?: string | undefined; cpf?: string | undefined; seller?: string | undefined; sellerUsername?: string | undefined; paid?: boolean; paidAt?: string | undefined; payments?: FiadoPayment[] | undefined; hiddenFromFiado?: boolean };
export type ReceivingItem = { productId: string; name: string; code?: string | undefined; barcodes?: string[] | undefined; expected: number; received?: number | undefined; expiry?: string | undefined; unit: "un" | "kg" };
export type Supplier = { name: string; cnpj?: string | undefined };
export type BusinessContact = { id: string; type: "Fornecedor" | "Cliente"; name: string; document?: string; phone?: string; cep?: string; street?: string; number?: string; neighborhood?: string; city?: string; state?: string };
export type ReceivingExtra = { productId: string; name: string; code?: string; barcodes?: string[]; received: number; expiry?: string; unit: "un" | "kg" };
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

const KEY = "mobflow:v1";
const tenantStateKey = (tenantId: string) => `${KEY}:${tenantId}`;
let activeStateKey = KEY;
const OWNER_KEY = "mobflow:owner";
const OFFLINE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const offlineCacheTimestampKey = (tenantId: string) => `mobflow:last-sync:${tenantId}`;
const OUTBOX_BACKUP_KEY = "mobflow:sync-outbox-backup";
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
let hydrating: Promise<void> | null = null;
let realtimeOwnerId: string | null = null;
let cloudAccountId: string | null = null;
let lastCloudUpdatedAt: string | null = null;
let lastSyncedState: State | null = null;
let persistQueue: Promise<void> = Promise.resolve();
let persistRequested = false;
let persistWorker: Promise<void> | null = null;
let stopRealtimeSubscription: (() => void) | null = null;
let syncFallbackInFlight = false;
let syncInFlight: Promise<{ sent: number; failed: number; pending: number; applied: number; cursor: string; hasMore: boolean; lastError?: string; reconciliationRequired?: boolean; reconciliationReason?: string }> | null = null;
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

const cloneState = (value: State): State => JSON.parse(JSON.stringify(value));
// The relational Neon catalog is authoritative; keep its 10k+ rows out of the
// shared app_state snapshot so cart/sale updates do not clone and upload it.
const cloneCloudSnapshot = (value: State): State => cloneState(
  import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon"
    ? { ...value, products: [] }
    : value,
);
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
  if (!base) return { ...remote, ...local, products: local.products, sales: mergeById(local.sales, remote.sales), stockMovements: mergeById(local.stockMovements ?? [], remote.stockMovements ?? []), conferences: mergeById(local.conferences ?? [], remote.conferences ?? []), receiving: mergeById(local.receiving ?? [], remote.receiving ?? []), manualExpiries: mergeById(local.manualExpiries ?? [], remote.manualExpiries ?? []), stockAdjustments: mergeById(local.stockAdjustments ?? [], remote.stockAdjustments ?? []), stockWriteoffs: mergeById(local.stockWriteoffs ?? [], remote.stockWriteoffs ?? []), stockTransfers: mergeById(local.stockTransfers ?? [], remote.stockTransfers ?? []), promotions: mergePromotions([], local.promotions ?? [], remote.promotions ?? []), cashSessions: mergeById(local.cashSessions ?? [], remote.cashSessions ?? []), cashMovements: mergeById(local.cashMovements ?? [], remote.cashMovements ?? []), suppliers: remote.suppliers ?? local.suppliers };
  const stockMovements = mergeById(local.stockMovements ?? [], remote.stockMovements ?? []);
  const baseMovementIds = new Set((base.stockMovements ?? []).map((movement) => movement.id));
  const newMovementDeltas = new Map<string, number>();
  for (const movement of stockMovements) {
    if (movement.legacy || baseMovementIds.has(movement.id)) continue;
    newMovementDeltas.set(movement.productId, (newMovementDeltas.get(movement.productId) ?? 0) + movement.delta);
  }
  // In Neon catalog mode, products live in the relational products table,
  // not app_state. Keep the verified local cache during state merges; the
  // catalog refresh path reconciles current prices and balances separately.
  const products = import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon"
    ? local.products
    : remote.products.map((rp) => {
        const bp = base.products.find((p) => p.id === rp.id);
        const lp = local.products.find((p) => p.id === rp.id);
        if (!lp || !bp) return rp;
        const movementDelta = newMovementDeltas.get(rp.id);
        if (movementDelta !== undefined) return { ...rp, stock: Math.round((bp.stock + movementDelta) * 1000) / 1000 };
        const localStockChanged = lp.stock !== bp.stock;
        const remoteStockChanged = rp.stock !== bp.stock;
        if (localStockChanged && remoteStockChanged) {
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
    for (const lp of local.products) if (!remote.products.some((p) => p.id === lp.id)) products.push(lp);
  }
  return {
    ...remote,
    products,
    stockMovements,
    sales: mergeById(local.sales, remote.sales),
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

let cachedLocalProductsRef: Product[] | null = null;
const localProductsCacheKey = () => `${activeStateKey}:products`;

/**
 * Keep the large product cache separate from the transactional state snapshot.
 * Most PDV updates (cart, payment fields, cash UI) do not change the catalog;
 * they should not stringify all 10k+ products on every state notification.
 */
function persistLocalState() {
  if (typeof window === "undefined") return;
  try {
    if (cachedLocalProductsRef !== state.products) {
      localStorage.setItem(localProductsCacheKey(), JSON.stringify(state.products));
      cachedLocalProductsRef = state.products;
    }
    const lightweightState = { ...state, products: [] as Product[], stockMovements: (state.stockMovements ?? []).slice(0, 50) };
    localStorage.setItem(activeStateKey, JSON.stringify(lightweightState));
  } catch (error) {
    console.warn("[MobFlow Cache] Local state could not be fully persisted:", error);
  }
}

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const raw = localStorage.getItem(activeStateKey);
    if (raw) state = { ...state, ...JSON.parse(raw) };
    // Read the split catalog cache first; the products field in older state
    // snapshots remains a migration fallback for existing installations.
    const cachedProducts = localStorage.getItem(localProductsCacheKey());
    let hasSplitCatalogCache = false;
    if (cachedProducts) {
      const parsedProducts = JSON.parse(cachedProducts);
      if (Array.isArray(parsedProducts)) {
        state.products = parsedProducts;
        hasSplitCatalogCache = true;
      }
    }
    // The cache key is tenant-scoped and the authenticated account is resolved
    // before loading it. Keep the last verified catalog available offline.
    state.products = state.products.map((p) => ({ ...p, unit: normalizeProductUnit(p.unit) }));
    // A legacy installation is migrated on its next state write.
    cachedLocalProductsRef = hasSplitCatalogCache ? state.products : null;
    normalizeState();
  } catch {}
}
function normalizeState() {
  state.contacts = Array.isArray(state.contacts) ? state.contacts : [];
  state.products = Array.isArray(state.products) ? state.products : [];
  const productsById = new Map(state.products.map((product) => [product.id, product]));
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
  state.stockMovements = Array.isArray(state.stockMovements) ? state.stockMovements : [];
  // Build a read-only bridge for historical operations created before the ledger existed.
  // Legacy rows are explicitly marked so they never participate in stock delta reconciliation.
  const knownMovementIds = new Set(state.stockMovements.map((movement) => movement.id));
  const hasRelationalLegacyMovement = (operationId: string, productId: string) =>
    state.stockMovements.some((movement) => movement.operationId === operationId && movement.productId === productId);
  const legacyCandidates: StockMovement[] = [];
  for (const sale of state.sales) {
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
  for (const adjustment of state.stockAdjustments) {
    if (state.stockMovements.some((movement) => movement.operationId === adjustment.id && !movement.legacy)) continue;
    for (const item of adjustment.items) {
      if (hasRelationalLegacyMovement(adjustment.id, item.productId)) continue;
      const id = `legacy:adjustment:${adjustment.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      const delta = item.newStock - item.previousStock;
      legacyCandidates.push({ id, operationId: adjustment.id, date: adjustment.date, type: /balanço/i.test(adjustment.reason) ? "Balanço" : "Ajuste de estoque", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: Math.abs(delta), totalValue: Math.round(Math.abs(delta) * (productsById.get(item.productId)?.price ?? 0) * 100) / 100, stockBefore: item.previousStock, stockAfter: item.newStock, delta, operator: adjustment.operator, details: adjustment.reason, legacy: true });
    }
  }
  for (const writeoff of state.stockWriteoffs) {
    if (state.stockMovements.some((movement) => movement.operationId === writeoff.id && !movement.legacy)) continue;
    for (const item of writeoff.items) {
      if (hasRelationalLegacyMovement(writeoff.id, item.productId)) continue;
      const id = `legacy:writeoff:${writeoff.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      legacyCandidates.push({ id, operationId: writeoff.id, date: writeoff.date, type: "Baixa", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, operator: writeoff.operator, details: `${writeoff.number} · ${writeoff.reason}`, legacy: true });
    }
  }
  for (const transfer of state.stockTransfers) {
    if (state.stockMovements.some((movement) => movement.operationId === transfer.id && !movement.legacy)) continue;
    for (const item of transfer.items) {
      if (hasRelationalLegacyMovement(transfer.id, item.productId)) continue;
      const id = `legacy:transfer:${transfer.id}:${item.productId}`;
      if (knownMovementIds.has(id)) continue;
      legacyCandidates.push({ id, operationId: transfer.id, date: transfer.date, type: "Transferência", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: item.quantity, totalValue: item.totalCost, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, operator: transfer.operator, details: `${transfer.number} · Destino: ${transfer.destinationName}`, legacy: true });
    }
  }
  for (const note of state.receiving) {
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
  state.stockMovements = [...legacyCandidates, ...state.stockMovements].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).slice(0, 50);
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
  products?: unknown;
  product?: unknown;
  hasMore?: unknown;
  nextCursor?: unknown;
  total?: unknown;
  snapshotAt?: unknown;
  verifiedTotal?: unknown;
  session?: unknown;
  data?: unknown;
  stockWriteoffs?: unknown;
  stockTransfers?: unknown;
};

async function callMobFlowApi(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const body = await response.json().catch(() => ({})) as MobFlowApiBody;
  return { response, body };

}
function isDesktopRuntime() {
  return typeof window !== "undefined" &&
    typeof (window as Window & { mobflowDesktop?: unknown }).mobflowDesktop !== "undefined";
}

function isDesktopOffline() {
  return isDesktopRuntime() && typeof sessionStorage !== "undefined" && sessionStorage.getItem("mobflow-desktop-offline") === "1";
}
function isDesktopTransportUnavailable(response?: Response): boolean {
  return !response || response.headers.get("x-mobflow-local-proxy-error") === "1";
}

/**
 * Downloads a consistent, complete Neon catalog snapshot into a new IndexedDB
 * generation. The previously committed catalog remains readable if any page
 * or the final snapshot verification fails.
 */
async function refreshDesktopOfflineCatalog(accountId: string): Promise<Product[]> {
  async function* pages(): AsyncGenerator<Product[]> {
    let snapshotAt: string | null = null;
    let cursor: string | null = null;
    let cursorName: string | null = null;
    let expectedTotal: number | null = null;
    let downloadedTotal = 0;

    for (let page = 0; page < 2000; page += 1) {
      const params = new URLSearchParams({ limit: "500", active: "all", snapshot: snapshotAt ?? "begin" });
      if (cursor && cursorName !== null) {
        params.set("cursor", cursor);
        params.set("cursorName", cursorName);
      }
      const result = await callMobFlowApi("/api/mobflow/products?" + params.toString(), { cache: "no-store" });
      if (!result.response.ok || result.body.ok !== true || !Array.isArray(result.body.products) ||
          typeof result.body.snapshotAt !== "string") {
        throw new Error(String(result.body.error ?? "Não foi possível baixar uma página do catálogo completo."));
      }
      snapshotAt = result.body.snapshotAt;
      if (expectedTotal === null) {
        const total = Number(result.body.total);
        if (!Number.isSafeInteger(total) || total < 0) throw new Error("O Neon não confirmou a quantidade total de produtos.");
        expectedTotal = total;
        if (total === 0) throw new Error("A empresa ainda não possui produtos para preparar o catálogo offline.");
      }

      const rawProducts = result.body.products as Array<Record<string, unknown>>;
      const mapped: Product[] = rawProducts.map((raw) => ({
        id: String(raw.id ?? ""),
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
      }));
      if (mapped.some((product) => !product.id || !product.name.trim() ||
          !Number.isFinite(product.price) || !Number.isFinite(product.stock))) {
        throw new Error("O catálogo retornou um produto incompleto; a cópia anterior foi preservada.");
      }

      downloadedTotal += mapped.length;
      const hasMore = result.body.hasMore === true;
      const nextCursor = typeof result.body.nextCursor === "string" ? result.body.nextCursor : null;
      if (hasMore && (!nextCursor || !mapped.length)) throw new Error("A paginação do catálogo retornou um cursor inválido.");
      if (!hasMore) {
        if (downloadedTotal !== expectedTotal) throw new Error("A quantidade de produtos baixados não confere com a fotografia do Neon.");
        const verifyParams = new URLSearchParams({ limit: "1", active: "all", snapshot: snapshotAt, verify: "true" });
        const verification = await callMobFlowApi("/api/mobflow/products?" + verifyParams.toString(), { cache: "no-store" });
        const verifiedTotal = Number(verification.body.verifiedTotal);
        if (!verification.response.ok || verification.body.ok !== true ||
            !Number.isSafeInteger(verifiedTotal) || verifiedTotal !== expectedTotal) {
          throw new Error("A conferência do catálogo no Neon não bateu com a quantidade baixada.");
        }
      }

      yield mapped;
      if (!hasMore) return;
      cursor = nextCursor;
      cursorName = String(rawProducts[rawProducts.length - 1]?.name ?? "");
      if (!cursorName) throw new Error("Não foi possível continuar a paginação do catálogo.");
    }
    throw new Error("O catálogo excedeu o limite seguro de páginas; a cópia anterior foi preservada.");
  }

  await replaceOfflineCatalog(accountId, pages());
  const cached = await readOfflineCatalog(accountId);
  if (!cached.hasCatalog || cached.products.length === 0) {
    throw new Error("O catálogo completo não foi confirmado no armazenamento local.");
  }
  void refreshOfflineProductSearchIndex(accountId).catch((error) =>
    console.warn("[MobFlow Offline Search] O índice não foi revalidado após baixar o catálogo:", error)
  );
  return cached.products.map((product) => ({
    ...product,
    unit: normalizeProductUnit(product.unit),
    photo: product.photoObjectKey ? "/api/mobflow/product-photo?productId=" + encodeURIComponent(product.id) : undefined,
  })) as Product[];
}

export function isOfflineMode() {
  if (typeof window === "undefined") return false;
  return sessionStorage.getItem("mobflow-desktop-offline") === "1" ||
    (isDesktopRuntime() && !cloudReady);
}

/** Validate the tenant snapshot and product cache before allowing cold offline startup. */
export async function verifyDesktopOfflinePreparation(accountId: string) {
  if (!isDesktopRuntime() || !accountId || localStorage.getItem(OWNER_KEY) !== accountId) {
    throw new Error("Não foi possível validar a empresa autorizada para o modo offline.");
  }
  const raw = localStorage.getItem(tenantStateKey(accountId));
  if (!raw) throw new Error("Os dados da empresa ainda não foram armazenados neste computador.");
  let cached: Partial<State>;
  try { cached = JSON.parse(raw) as Partial<State>; }
  catch { throw new Error("A cópia local da empresa está inválida. Conecte-se e prepare novamente."); }
  const catalog = await getOfflineCatalogStatus(accountId).catch(() => ({ count: 0, syncedAt: null, hasCatalog: false }));
  const requiredArrays: Array<keyof State> = [
    "sales", "cashSessions", "cashMovements", "stockMovements", "stockAdjustments",
    "stockWriteoffs", "stockTransfers", "contacts", "conferences", "receiving",
    "manualExpiries", "promotions", "suppliers",
  ];
  if (!catalog.hasCatalog || catalog.count <= 0 ||
      requiredArrays.some((key) => !Array.isArray(cached[key])) ||
      !cached.settings || typeof cached.settings.companyName !== "string" ||
      !cached.settings.companyName.trim() || typeof cached.settings.pixKey !== "string" ||
      !cached.settings.pixKey.trim()) {
    throw new Error("Ainda faltam dados essenciais da empresa, do catálogo, do caixa, da chave Pix ou das Operações para liberar o modo offline.");
  }
  const syncedAt = Date.parse(localStorage.getItem(offlineCacheTimestampKey(accountId)) ?? "");
  if (!Number.isFinite(syncedAt)) {
    throw new Error("Não foi possível confirmar uma preparação local recente. Conecte-se e tente novamente.");
  }
  if (syncedAt > Date.now() + 60_000) {
    throw new Error("A data da cópia local está no futuro. Conecte-se e prepare novamente.");
  }
  if (Date.now() - syncedAt > OFFLINE_CACHE_TTL_MS) {
    throw new Error("A cópia local está desatualizada há mais de 7 dias. Conecte-se e atualize os dados antes de usar o modo offline.");
  }
  return { products: catalog.count, syncedAt };
}

/** Load only the previously verified tenant cache; never falls back to another company. */
export async function hydrateStoreOffline(accountId: string) {
  if (!isDesktopRuntime() || !accountId || localStorage.getItem(OWNER_KEY) !== accountId) {
    throw new Error("Não existe uma cópia local autorizada para esta empresa neste computador.");
  }
  await verifyDesktopOfflinePreparation(accountId);
  const raw = localStorage.getItem(tenantStateKey(accountId));
  if (!raw) throw new Error("Esta empresa ainda não possui dados salvos para uso offline.");
  let cached: State;
  try { cached = JSON.parse(raw) as State; }
  catch { throw new Error("A cópia local da empresa está inválida."); }

  stopRealtimeSubscription?.();
  stopRealtimeSubscription = null;
  realtimeOwnerId = null;
  cloudReady = false;
  cloudAccountId = null;
  activeStateKey = tenantStateKey(accountId);
  loaded = true;
  state = { ...emptyState(), ...cached };
  const catalog = await readOfflineCatalog(accountId);
  if (!catalog.hasCatalog || !catalog.products.length) {
    throw new Error("O catálogo local desta empresa não está disponível.");
  }
  state.products = catalog.products.map((product) => ({
    ...product,
    unit: normalizeProductUnit(product.unit),
    photo: product.photoObjectKey ? "/api/mobflow/product-photo?productId=" + encodeURIComponent(product.id) : undefined,
  })) as Product[];
  normalizeState();
  persistLocalState();
  sessionStorage.setItem("mobflow-desktop-offline", "1");
  window.dispatchEvent(new Event("mobflow-offline-state-changed"));
  listeners.forEach((listener) => listener());
  return {
    products: state.products.length,
    sales: state.sales.length,
    pending: await syncOutbox.pendingCount(accountId),
    failed: await syncOutbox.failedCount(accountId),
  };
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

function enqueueDomainCommand(domain: "sales" | "cash" | "stock" | "receivables", payload: Record<string, unknown>, options?: { requireOnline?: boolean | undefined }): boolean {
  if (typeof window === "undefined") return false;
  if (options?.requireOnline) {
    const tenantId = cloudAccountId ?? localStorage.getItem(OWNER_KEY);
    if (!tenantId) return false;
    try {
      const idempotencyKey = typeof payload["idempotencyKey"] === "string" ? String(payload["idempotencyKey"]) : crypto.randomUUID();
      const stablePayload = { ...payload, idempotencyKey };
      const command = createSyncCommand({ tenantId, domain, payload: stablePayload, idempotencyKey });
      lastDomainCommandPromise = (async () => {
        const session = await callMobFlowApi("/api/mobflow/session-context", { cache: "no-store" });
        if (!session.response.ok || session.body.ok !== true || session.body.accountId !== tenantId) {
          throw new Error("A importação exige uma conexão ativa e uma sessão válida no Neon. Nenhuma operação foi colocada na fila offline.");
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
      const idempotencyKey = typeof payload["idempotencyKey"] === "string" ? String(payload["idempotencyKey"]) : crypto.randomUUID();
      const stablePayload = { ...payload, idempotencyKey };
      const command = createSyncCommand({ tenantId, domain, payload: stablePayload, idempotencyKey });
      lastDomainCommandPromise = (async () => {
        let sessionResponse: Response | undefined;
        try {
          const session = await callMobFlowApi("/api/mobflow/session-context", { cache: "no-store" });
          sessionResponse = session.response;
          if (isDesktopTransportUnavailable(session.response)) throw new TypeError("Neon indisponível");
          if (!session.response.ok || session.body.ok !== true || typeof session.body.accountId !== "string" || session.body.accountId !== tenantId) {
            throw new Error(String(session.body.error ?? "A sessão autenticada da empresa não foi confirmada pelo Neon."));
          }
          cloudReady = true;
          cloudAccountId = tenantId;
          sessionStorage.removeItem("mobflow-desktop-offline");
          window.dispatchEvent(new Event("mobflow-offline-state-changed"));
          const result = await callMobFlowApi(command.endpoint, { method: "POST", body: JSON.stringify(stablePayload), cache: "no-store" });
          if (isDesktopTransportUnavailable(result.response)) throw new TypeError("Conexão com Neon interrompida");
          if (!result.response.ok || result.body.ok !== true) {
            throw new Error(String(result.body.error ?? result.body.message ?? `Neon rejeitou a operação (HTTP ${result.response.status}).`));
          }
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
          const transportFailure = error instanceof TypeError || (sessionResponse ? isDesktopTransportUnavailable(sessionResponse) : true);
          if (!transportFailure) throw error;
        }
        const backup = readOutboxBackup().filter((item) => item.id !== command.id);
        if (!writeOutboxBackup([...backup, command])) throw new Error("Não foi possível guardar a operação localmente.");
        await syncOutbox.enqueue(command);
        writeOutboxBackup(readOutboxBackup().filter((item) => item.id !== command.id));
        sessionStorage.setItem("mobflow-desktop-offline", "1");
        window.dispatchEvent(new Event("mobflow-offline-state-changed"));
      })();
      void lastDomainCommandPromise.catch((error) => console.error("[MobFlow Transaction] Operação não confirmada:", error));
      return true;
    } catch (error) {
      console.error("[MobFlow Transaction] Não foi possível preparar a operação:", error);
      return false;
    }
  }

  // Until incremental events are approved, critical operations go straight to
  // their transactional Neon endpoints. They are never treated as completed
  // merely because they were placed in the local outbox.
  if (!incrementalSyncEnabled()) {
    const idempotencyKey = typeof payload["idempotencyKey"] === "string"
      ? String(payload["idempotencyKey"])
      : crypto.randomUUID();
    const body = { ...payload, idempotencyKey };
    const endpoint = domain === "cash" ? "/api/mobflow/cash" : domain === "sales" ? "/api/mobflow/sales" : "/api/mobflow/stock";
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
  let tenantId = cloudAccountId;
  if (!tenantId) {
    try { tenantId = localStorage.getItem(OWNER_KEY); } catch {}
  }
  if (!tenantId) {
    // In the browser, never fall through to the local-only checkout path. Keep
    // the cart intact and surface the missing authenticated tenant explicitly.
    lastDomainCommandPromise = Promise.reject(new Error("Não foi possível validar a empresa no servidor. Atualize a sessão antes de finalizar a venda."));
    void lastDomainCommandPromise.catch(() => undefined);
    return true;
  }
  try {
    const command = createSyncCommand({ tenantId, domain, payload });
    // IndexedDB is the primary durable outbox. localStorage is only a recovery
    // backup: quota exhaustion there must not prevent the IndexedDB enqueue.
    const backup = readOutboxBackup().filter((item) => item.id !== command.id);
    const backupSaved = writeOutboxBackup([...backup, command]);
    lastDomainCommandPromise = syncOutbox.enqueue(command).then(async () => {
      if (backupSaved) {
        writeOutboxBackup(readOutboxBackup().filter((item) => item.id !== command.id));
      }
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        throw new Error("Sem conexão. A venda foi preservada na fila local e ainda não foi confirmada pelo servidor.");
      }
      const result = await syncNow();
      if (result.failed > 0 || result.pending > 0) {
        throw new Error("O servidor ainda não confirmou a venda. Ela permanece na fila para nova tentativa.");
      }
    });
    void lastDomainCommandPromise.catch((error) => {
      console.warn("[MobFlow Sync] Server confirmation pending; command retained in outbox.", error);
    });
    return true;
  } catch (error) {
    // A preparation error is still represented by a rejected confirmation
    // promise, so checkout cannot clear the cart or report a local-only sale.
    lastDomainCommandPromise = Promise.reject(error instanceof Error ? error : new Error("Não foi possível preparar a fila de sincronização."));
    void lastDomainCommandPromise.catch((reason) => {
      console.error("[MobFlow Sync] Could not create command; operation was not sent.", reason);
    });
    return true;
  }
}

/** Waits for the most recently queued domain operation to be committed by Neon. */
export async function confirmLastDomainCommand(): Promise<void> {
  const pending = lastDomainCommandPromise;
  lastDomainCommandPromise = null;
  if (!pending) throw new Error("A operação não entrou na fila de sincronização e não foi enviada ao servidor.");
  await pending;
}

async function readPreviewNeonCatalog(fallbackProducts: Product[], mode: "full" | "realtime" = "full", includeInactive = false, activeFilter?: "true" | "false"): Promise<Product[]> {
  if (includeInactive) {
    const [activeProducts, inactiveProducts] = await Promise.all([
      readPreviewNeonCatalog(fallbackProducts, "full", false, "true"),
      readPreviewNeonCatalog(fallbackProducts, "full", false, "false"),
    ]);
    return [...activeProducts, ...inactiveProducts];
  }
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon") return activeFilter === "false" ? [] : fallbackProducts;
  try {
    const products: Product[] = [];
    const existing = new Map(fallbackProducts.map((product) => [product.id, product]));
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    while (true) {
      const query = new URLSearchParams({ limit: "100" });
      if (activeFilter) query.set("active", activeFilter);
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await callMobFlowApi("/api/mobflow/products?" + query.toString());
      if (!response.ok || !Array.isArray(body.products)) {
        // A transient API/network failure is not an authoritative empty catalog.
        // Keep the last tenant-scoped catalog already verified in this session.
        console.error("[MobFlow Catalog] Neon catalog request failed; keeping the last verified tenant catalog.");
        return activeFilter === "false" ? [] : fallbackProducts;
      }
      for (const raw of body.products as any[]) {
        const previous = existing.get(String(raw["id"]));
        products.push({ id: String(raw["id"]), version: Number(raw["version"] ?? 1), code: String(raw["code"] ?? ""),
          barcodes: Array.isArray(raw["barcodes"]) ? raw["barcodes"].map(String) : [],
          ref: typeof raw["ref"] === "string" ? raw["ref"] as string : undefined, name: String(raw["name"] ?? ""),
          price: Number(raw["price"] ?? 0), cost: Number(raw["cost"] ?? 0), stock: Number(raw["stock"] ?? 0),
          minStock: Number(raw["minStock"] ?? 0), category: String(raw["category"] ?? ""),
          unit: normalizeProductUnit(raw["unit"]), active: raw["active"] !== false, photoObjectKey: typeof raw["photoObjectKey"] === "string" ? raw["photoObjectKey"] : undefined, photo: typeof raw["photoObjectKey"] === "string" ? `/api/mobflow/product-photo?productId=${encodeURIComponent(String(raw["id"]))}` : previous?.photo });
      }
      if (body.hasMore !== true) {
        if (mode === "full") return products;
        // Realtime may refresh only high-priority fields. Catalog identity and
        // metadata remain frozen until the user runs the manual synchronization.
        const latestById = new Map(products.map((product) => [product.id, product]));
        return fallbackProducts.map((current) => {
          const latest = latestById.get(current.id);
          return latest ? { ...current, stock: latest.stock, price: latest.price } : current;
        });
      }
      if (typeof body.nextCursor !== "string" || !body.nextCursor) {
        console.error("[MobFlow Catalog] Neon catalog pagination returned an invalid cursor; keeping the last verified tenant catalog.");
        return activeFilter === "false" ? [] : fallbackProducts;
      }
      if (seenCursors.has(body.nextCursor)) {
        console.error("[MobFlow Catalog] Neon catalog pagination repeated a cursor; keeping the last verified tenant catalog.");
        return activeFilter === "false" ? [] : fallbackProducts;
      }
      seenCursors.add(body.nextCursor);
      cursor = body.nextCursor;
    }
  } catch (error) {
    console.error("[MobFlow Catalog] Could not load the authoritative Neon catalog; keeping the last verified tenant catalog:", error);
    return activeFilter === "false" ? [] : fallbackProducts;
  }
}


/**
 * Online catalog search: ask Neon for only the matching page. The full local
 * catalog remains available as the offline fallback and for exact barcode scans.
 */
export async function searchCatalogProducts(query: string, limit = 50): Promise<Product[] | null> {
  const term = query.trim();
  if (!term || import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon" ||
      (typeof navigator !== "undefined" && !navigator.onLine)) return null;
  try {
    const params = new URLSearchParams({ q: term, limit: String(Math.min(100, Math.max(1, limit))) });
    const { response, body } = await callMobFlowApi("/api/mobflow/products?" + params.toString());
    if (!response.ok || !Array.isArray(body.products)) return null;
    const found = (body.products as Array<Record<string, unknown>>).map((raw) => ({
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
    })).filter((product) => product.id);
    // Search results must become part of the active store so selecting a product
    // from Neon also resolves correctly in the cart and checkout.
    if (found.length) {
      const byId = new Map((state.products ?? []).map((product) => [product.id, product]));
      for (const product of found) byId.set(product.id, { ...byId.get(product.id), ...product });
      set({ products: [...byId.values()] }, { persist: false });
    }
    return found;
  } catch {
    return null;
  }
}


export type StockCatalogSummary = { total: number; active: number; inactive: number; low: number; value: number };
export type StockCatalogPage = { products: Product[]; nextCursor: string | null; hasMore: boolean; total?: number | undefined; snapshotAt?: string | undefined };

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

export async function loadStockCatalogPage(query = "", cursor: string | null = null, onlyLow = false, limit = 50, requireNeon = false, stockFilter: "negative" | null = null, snapshotAt?: string | null, cursorName?: string | null): Promise<StockCatalogPage> {
  const term = query.trim();
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon" ||
      (typeof navigator !== "undefined" && !navigator.onLine)) {
    if (requireNeon) throw new Error("A exportação exige conexão com a Neon. Conecte-se à internet e tente novamente.");
    const local = [...(state.products ?? [])]
      .filter((p) => (!onlyLow || p.stock <= p.minStock) &&
        (!stockFilter || (stockFilter === "negative" && p.stock < 0)) &&
        (!term || norm(p.name).includes(norm(term)) || p.code.includes(term) || (p.barcodes ?? []).some((code) => code.includes(term)) || norm(p.category).includes(norm(term))))
      .sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.id.localeCompare(b.id));
    const start = cursor ? Math.max(0, local.findIndex((p) => p.id === cursor) + 1) : 0;
    const products = local.slice(start, start + limit);
    return { products, nextCursor: start + products.length < local.length ? products[products.length - 1]?.id ?? null : null, hasMore: start + products.length < local.length };
  }
  try {
    const snapshotMode = snapshotAt !== undefined && snapshotAt !== null;
    const params = new URLSearchParams({ active: "all", limit: String(snapshotMode ? Math.min(500, Math.max(1, limit)) : limit) });
    if (term) params.set("q", term);
    if (cursor) params.set("cursor", cursor);
    if (snapshotMode) params.set("snapshot", snapshotAt);
    if (cursorName !== undefined && cursorName !== null) params.set("cursorName", cursorName);
    if (onlyLow) params.set("low", "true");
    if (stockFilter) params.set("stock", stockFilter);
    const { response, body } = await callMobFlowApi("/api/mobflow/products?" + params.toString());
    if (response.ok && Array.isArray(body.products)) {
      const total = Number(body.total);
      const responseSnapshot = typeof body.snapshotAt === "string" ? body.snapshotAt : undefined;
      if (snapshotMode && (!responseSnapshot || snapshotAt === "begin" && (!Number.isSafeInteger(total) || total < 0))) {
        throw new Error("A Neon não confirmou a contagem e a fotografia do catálogo.");
      }
      return {
        products: (body.products as Array<Record<string, unknown>>).map(mapCatalogSearchProduct).filter((p) => p.id),
        nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : null,
        hasMore: body.hasMore === true,
        ...(snapshotMode ? { snapshotAt: responseSnapshot, ...(snapshotAt === "begin" ? { total } : {}) } : {}),
      };
    }
    if (requireNeon) throw new Error(String(body.error ?? "A Neon não conseguiu retornar os produtos."));
  } catch (error) {
    if (requireNeon) throw error instanceof Error ? error : new Error("Falha ao consultar o catálogo na Neon.");
  }
  if (requireNeon) throw new Error("Não foi possível consultar o catálogo na Neon.");
  const fallback = [...(state.products ?? [])]
    .filter((p) => (!onlyLow || p.stock <= p.minStock) &&
        (!stockFilter || (stockFilter === "negative" && p.stock < 0)) &&
      (!term || norm(p.name).includes(norm(term)) || p.code.includes(term) || (p.barcodes ?? []).some((code) => code.includes(term)) || norm(p.category).includes(norm(term))))
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.id.localeCompare(b.id));
  const start = cursor ? Math.max(0, fallback.findIndex((p) => p.id === cursor) + 1) : 0;
  const products = fallback.slice(start, start + limit);
  return { products, nextCursor: start + products.length < fallback.length ? products[products.length - 1]?.id ?? null : null, hasMore: start + products.length < fallback.length };
}

export async function verifyStockCatalogSnapshot(snapshotAt: string, query = "", onlyLow = false, stockFilter: "negative" | null = null): Promise<number> {
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon" ||
      (typeof navigator !== "undefined" && !navigator.onLine)) {
    throw new Error("A validação da exportação exige conexão com a Neon.");
  }
  const params = new URLSearchParams({ active: "all", snapshot: snapshotAt, verify: "true" });
  const term = query.trim();
  if (term) params.set("q", term);
  if (onlyLow) params.set("low", "true");
  if (stockFilter) params.set("stock", stockFilter);
  const { response, body } = await callMobFlowApi("/api/mobflow/products?" + params.toString());
  const verifiedTotal = Number(body.verifiedTotal);
  if (!response.ok || !Number.isSafeInteger(verifiedTotal) || verifiedTotal < 0) {
    throw new Error(String(body.error ?? "Não foi possível validar a integridade do catálogo."));
  }
  return verifiedTotal;
}

export async function loadStockCatalogSummary(): Promise<StockCatalogSummary> {
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] === "neon" &&
      !(typeof navigator !== "undefined" && !navigator.onLine)) {
    try {
      const { response, body } = await callMobFlowApi("/api/mobflow/products?projection=summary");
      const responseBody = body as unknown as Record<string, unknown>;
      if (response.ok && responseBody["summary"] && typeof responseBody["summary"] === "object") {
        const s = responseBody["summary"] as Record<string, unknown>;
        return { total: Number(s["total"] ?? 0), active: Number(s["active"] ?? 0), inactive: Number(s["inactive"] ?? 0), low: Number(s["low"] ?? 0), value: Number(s["value"] ?? 0) };
      }
    } catch {}
  }
  const products = state.products ?? [];
  return {
    total: products.length,
    active: products.filter((p) => p.active !== false).length,
    inactive: products.filter((p) => p.active === false).length,
    low: products.filter((p) => p.active !== false && p.stock <= p.minStock).length,
    value: products.filter((p) => p.active !== false).reduce((sum, p) => sum + p.price * Math.max(0, p.stock), 0),
  };
}

async function readRealtimeProductBalances(fallbackProducts: Product[]): Promise<Product[]> {
  if (import.meta.env["VITE_MOBFLOW_CATALOG_READ_PROVIDER"] !== "neon") return fallbackProducts;
  try {
    const balances = new Map<string, { price: number; stock: number }>();
    let cursor: string | null = null;
    for (let page = 0; page < 100; page += 1) {
      const query = new URLSearchParams({ projection: "live", limit: "100" });
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await callMobFlowApi("/api/mobflow/products?" + query.toString());
      if (!response.ok || !Array.isArray(body.products)) return fallbackProducts;
      for (const raw of body.products as Array<Record<string, unknown>>) {
        const id = typeof raw["id"] === "string" ? raw["id"] : "";
        const price = Number(raw["price"]), stock = Number(raw["stock"]);
        if (id && Number.isFinite(price) && Number.isFinite(stock)) balances.set(id, { price, stock });
      }
      if (body.hasMore !== true) {
        // Never add/remove or replace product metadata from an automatic wake-up.
        return fallbackProducts.map((product) => {
          const live = balances.get(product.id);
          return live ? { ...product, price: live.price, stock: live.stock } : product;
        });
      }
      if (typeof body.nextCursor !== "string" || !body.nextCursor) return fallbackProducts;
      cursor = body.nextCursor;
    }
    return fallbackProducts;
  } catch (error) {
    console.warn("[MobFlow Realtime] Could not refresh compact product balances:", error);
    return fallbackProducts;
  }
}

async function refreshFromCloud(accountId: string, forceLatest = false) {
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
    // Keep the catalog that was actually visible before merging the shared app_state.
    // In Neon catalog mode that snapshot may intentionally contain products: [],
    // so taking the fallback after merge would discard the last verified catalog.
    const verifiedCatalog = state.products ?? [];
    const catalogFallback = verifiedCatalog.length ? verifiedCatalog : (remote.products ?? []);
    state = mergeConcurrentState(lastSyncedState, state, remote);
    state.products = await readRealtimeProductBalances(catalogFallback);
    state.cart = (state.cart ?? []).filter((item) => state.products.some((product) => product.id === item.productId));
    lastSyncedState = cloneCloudSnapshot(remote);
    lastCloudUpdatedAt = remoteUpdatedAt;
    if (typeof body.syncCursor === "string") await syncOutbox.setCursor(accountId, body.syncCursor);
    realtimeRevision += 1;
    persistLocalState();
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
  }, 3_000);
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
  }).catch((error) => {
    console.warn("[MobFlow Realtime] Could not start subscription:", error instanceof Error ? error.message : "unknown");
    realtimeOwnerId = null;
    reconnect();
    console.warn("[MobFlow Realtime] Reconnect scheduled; cursor catch-up remains active.");
  });
}


export async function resumeOnlineSync() {
  return probeDesktopCloudConnectivity();
}

/** Connectivity is determined by the authenticated Neon session, not navigator.onLine. */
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
    sessionStorage.removeItem("mobflow-desktop-offline");
    window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    if (wasOffline) {
      void syncNow({ retryFailed: true }).catch((error) =>
        console.warn("[MobFlow Desktop] Fila local aguardando sincronização:", error)
      );
    }
    return true;
  } catch (error) {
    sessionStorage.setItem("mobflow-desktop-offline", "1");
    window.dispatchEvent(new Event("mobflow-offline-state-changed"));
    console.warn("[MobFlow Desktop] Verificação de conexão com Neon falhou:", error);
    return false;
  }
}

export async function hydrateStore(preserveCurrentState = false) {
  if (hydrating) return hydrating;
  hydrating = (async () => {
    try {
      const contextResult = await callMobFlowApi("/api/mobflow/session-context");
      if (!contextResult.response.ok || !contextResult.body.ok || typeof contextResult.body.accountId !== "string") {
        throw new Error("Não foi possível validar a sessão no servidor MobFlow.");
      }
      const accountId = contextResult.body.accountId;
      activeStateKey = tenantStateKey(accountId);
      if (!preserveCurrentState) {
        loaded = false;
        state = emptyState();
        load();
      }
      const localContacts = [...(state.contacts ?? [])];
      const localProducts = [...(state.products ?? [])];
      const localCart = [...(state.cart ?? [])];
      const localStockMovements = [...(state.stockMovements ?? [])].slice(0, 50);
      const sameOwner = true;

      // Product catalog is fetched separately after the core application state is ready.
      // Avoid aggregating and transferring the entire relational catalog twice during startup.
      const stateResult = await callMobFlowApi("/api/mobflow/state?includeProducts=false");
      if (!stateResult.response.ok || !stateResult.body.ok) {
        throw new Error("Não foi possível carregar os dados da empresa pelo Neon.");
      }

      const remoteState = stateResult.body.state;
      if (typeof stateResult.body.syncCursor === "string") {
        // The state snapshot and this cursor are returned by the same Neon read.
        // Seed each independent stream at that snapshot boundary only when it has
        // never been initialized. Events committed after the snapshot remain > cursor
        // and are delivered on the next pull; historical events are not replayed.
        const snapshotCursor = stateResult.body.syncCursor;
        await syncOutbox.setCursor(accountId, snapshotCursor);
        for (const scope of ["receiving-conference", "catalog", "promotions", "contacts"] as const) {
          const currentCursor = await syncOutbox.getCursor(accountId, scope);
          if (currentCursor === "0") {
            await syncOutbox.setCursor(accountId, snapshotCursor, scope);
          }
        }
      }
      if (remoteState && typeof remoteState === "object") {
        const remote = remoteState as State;
        const remoteContacts = Array.isArray(remote.contacts) ? remote.contacts : [];
        const mergedContacts = sameOwner
          ? [...remoteContacts, ...localContacts.filter(local => !remoteContacts.some(remoteContact => remoteContact.id === local.id))]
          : remoteContacts;
        state = { ...emptyState(), ...remote, contacts: mergedContacts };
        state.settings = { ...emptyState().settings, ...(remote.settings ?? {}) };
        // Keep the tenant-scoped local catalog as fallback if Neon is temporarily
        // unreachable. A successful Neon response still replaces it with the
        // authoritative active catalog.
        // Show the last tenant-scoped catalog immediately (including offline cache).
        // The authoritative Neon catalog is reconciled in the background below.
        state.products = localProducts;
        // Keep only the last 50 locally cached movements for offline viewing.
        // The complete history is fetched from the paginated Neon endpoint by its screen.
        state.stockMovements = localStockMovements;
        // Preserve the local cart draft while its product catalog is refreshed.
        state.cart = localCart;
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
      }

      // Publish the authoritative Neon snapshot before loading secondary private data.
      // A contacts/settings failure must never hide persisted sales, cash sessions or stock.
      normalizeState();
      try {
        localStorage.setItem(OWNER_KEY, accountId);
        persistLocalState();
      } catch {}
      listeners.forEach((listener) => listener());

      try {
        const privateData = await loadPrivateData(Array.isArray(stateResult.body.privateContactIds) ? stateResult.body.privateContactIds : []);
        state = { ...state, contacts: privateData.contacts, settings: { ...state.settings, ...privateData.settings } };
        normalizeState();
        persistLocalState();
        listeners.forEach((listener) => listener());
      } catch (error) {
        // Private settings/contacts are secondary on the web; desktop preparation
        // must not be marked complete unless the full tenant settings are available.
        console.error("[MobFlow Hydration] Private company data could not be loaded:", error);
        if (isDesktopRuntime()) throw new Error("Não foi possível baixar as configurações e os dados privados da empresa.");
      }

      if (isDesktopRuntime()) {
        const products = await refreshDesktopOfflineCatalog(accountId);
        state = { ...state, products };
        normalizeState();
        persistLocalState();
        listeners.forEach((listener) => listener());
      }

      if (isDesktopRuntime()) {
        try {
          localStorage.setItem(offlineCacheTimestampKey(accountId), new Date().toISOString());
        } catch {
          throw new Error("Não foi possível registrar a data da preparação offline.");
        }
      }

      cloudAccountId = accountId;
      cloudReady = true;
      startRealtime(accountId);
      // Reconcile the full catalog without blocking the first screen. This can involve
      // hundreds of paginated requests for large tenants and is not required to render
      // the initial PDV/operations shell when a local tenant cache is available.
      void (async () => {
        // The web app is online-first: load only the first 50 active products.
        // Further results are fetched from Neon on demand by searchCatalogProducts.
        const params = new URLSearchParams({ active: "true", limit: "50" });
        const { response, body } = await callMobFlowApi("/api/mobflow/products?" + params.toString());
        if (!response.ok || !Array.isArray(body.products) || cloudAccountId !== accountId) return;
        const initialProducts = (body.products as Array<Record<string, unknown>>).map(mapCatalogSearchProduct);
        const byId = new Map((state.products ?? []).map((product) => [product.id, product]));
        for (const product of initialProducts) byId.set(product.id, { ...byId.get(product.id), ...product });
        state = { ...state, products: [...byId.values()] };
        normalizeState();
        persistLocalState();
        listeners.forEach((listener) => listener());
      })().catch((error) => console.warn("[MobFlow Catalog] Initial 50 products could not be loaded:", error));
      // Catch up only the two enabled modules in compatibility mode; no global incremental cutover.
      if (!incrementalSyncEnabled()) void pullReceivingConferenceEvents(accountId).catch(() => undefined);
      // Initial synchronization uses the same incremental outbox and event-pull path as Realtime.
      void syncNow().catch((error) => console.warn("[MobFlow Sync] Initial incremental sync deferred:", error));
    } catch (error) {
      console.error("[MobFlow Hydration] Could not load the authoritative Neon state:", error);
      cloudReady = false;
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

function persistDesktopCatalogDelta(previous: Product[], next: Product[]) {
  if (!isDesktopRuntime() || previous === next || typeof localStorage === "undefined") return;
  const tenantId = cloudAccountId ?? localStorage.getItem(OWNER_KEY);
  if (!tenantId) return;
  const before = new Map(previous.map((product) => [product.id, product]));
  const after = new Map(next.map((product) => [product.id, product]));
  const changed = [...after.values()].filter((product) => before.get(product.id) !== product);
  const removed = [...before.keys()].filter((id) => !after.has(id));
  const searchDeltas = [
    ...changed.map((product) => {
      const previous = before.get(product.id);
      return { ...(previous ? { previous } : {}), next: product };
    }),
    ...removed.map((id) => ({ previous: before.get(id)! })),
  ];
  if (changed.length) {
    void upsertOfflineCatalogProducts(tenantId, changed).catch((error) =>
      console.warn("[MobFlow Catalog] Não foi possível persistir as alterações locais do catálogo:", error)
    );
  }
  for (const id of removed) {
    void removeOfflineCatalogProduct(tenantId, id).catch((error) =>
      console.warn("[MobFlow Catalog] Não foi possível remover um produto do cache local:", error)
    );
  }
  if (searchDeltas.length) {
    void syncOfflineProductSearchDelta(tenantId, searchDeltas).catch((error) =>
      console.warn("[MobFlow Offline Search] Não foi possível atualizar o índice local:", error)
    );
  }
}

function set(next: Partial<State>, options: { persist?: boolean } = {}) {
  if (next.products) persistDesktopCatalogDelta(state.products ?? [], next.products);
  state = { ...state, ...next };
  if (next.stockMovements) {
    state.stockMovements = [...next.stockMovements]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 50);
  }
  persistLocalState();
  listeners.forEach((l) => l());
  if (options.persist !== false) scheduleStatePersist();
}

export async function applyIncrementalEvents(events: import("@/lib/sync-outbox").SyncEvent[]) {
  const changedContacts = events.filter((event) =>
    event.category === "master_data" && event.entity_type === "business_contact" &&
    event.payload?.["privateDetailsAvailable"] === true && event.payload?.["operation"] !== "delete"
  );
  const contactIds = [...new Set(changedContacts.map((event) => event.entity_id))];
  const refreshedContacts = (await Promise.all(contactIds.map(async (id) => {
    const result = await callMobFlowApi("/api/mobflow/private-data?kind=contact&id=" + encodeURIComponent(id));
    // A record may have been deleted after an earlier upsert event in this same page.
    // Its ordered tombstone is applied below; a 404 must not block the cursor forever.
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
  const previousProducts = state.products ?? [];
  const next = applySyncEventsToState(state, events);
  const hasWriteoffSnapshot = events.some((event) => event.category === "stock" && event.entity_type === "stock_writeoff" && event.payload?.["snapshotAvailable"] === true);
  const hasTransferSnapshot = events.some((event) => event.category === "stock" && event.entity_type === "stock_transfer" && event.payload?.["snapshotAvailable"] === true);
  if (hasWriteoffSnapshot || hasTransferSnapshot) {
    const localWriteoffDocuments = new Map((state.stockWriteoffs ?? []).filter((item) => item.document && typeof item.document === "object").map((item) => [item.id, item.document]));
    const localTransferDocuments = new Map((state.stockTransfers ?? []).filter((item) => item.document && typeof item.document === "object").map((item) => [item.id, item.document]));
    const history = await callMobFlowApi("/api/mobflow/stock");
    if (!history.response.ok || history.body.ok !== true ||
        (hasWriteoffSnapshot && !Array.isArray(history.body.stockWriteoffs)) ||
        (hasTransferSnapshot && !Array.isArray(history.body.stockTransfers))) {
      throw new Error("Não foi possível atualizar o histórico de movimentações neste dispositivo.");
    }
    const remoteWriteoffs = (Array.isArray(history.body.stockWriteoffs) ? history.body.stockWriteoffs : []) as StockWriteoff[];
    const remoteTransfers = (Array.isArray(history.body.stockTransfers) ? history.body.stockTransfers : []) as StockTransfer[];
    const remoteTransfersById = new Map(remoteTransfers.map((item) => [item.id, item]));
    for (const [id, document] of localTransferDocuments) {
      const remote = remoteTransfersById.get(id);
      if (!remote || remote.document) continue;
      const attached = await callMobFlowApi("/api/mobflow/stock", { method: "POST", body: JSON.stringify({ action: "attach_transfer_document", operationId: id, document }) });
      if (!attached.response.ok || attached.body.ok !== true) throw new Error(String(attached.body.error ?? "Não foi possível sincronizar a DANFE da transferência."));
    }
    if (hasWriteoffSnapshot) next.stockWriteoffs = remoteWriteoffs.map((item) => {
      const document = localWriteoffDocuments.get(item.id);
      return document && !item.document ? { ...item, accessKey: (document as any).accessKey, document } : item;
    });
    if (hasTransferSnapshot) next.stockTransfers = remoteTransfers.map((item) => {
      const document = localTransferDocuments.get(item.id);
      return document && !item.document ? { ...item, accessKey: (document as any).accessKey, document } : item;
    });
  }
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
  if (state.products !== previousProducts) persistDesktopCatalogDelta(previousProducts, state.products ?? []);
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
 * Pull only changes committed after the tenant snapshot was hydrated.
 * Each stream cursor is initialized from the snapshot's high-water mark during
 * hydrateStore, so a new browser never needs a full catalog/promotion/contact
 * download just because its IndexedDB bootstrap markers are absent.
 */
export async function syncManualDomains(): Promise<{ products: number; promotions: number; contacts: number }> {
  if (!cloudReady || !cloudAccountId) await hydrateStore();
  const tenantId = cloudAccountId;
  if (!tenantId || !cloudReady) throw new Error("Não foi possível validar a empresa para sincronizar cadastros.");

  // Keep streams sequential: every event is merged against the latest local state.
  // The server-side cursor is scoped by delivery mode + entity type, preserving
  // create/update/delete events without replaying unrelated historical records.
  const catalogPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "catalog", ["catalog"], {
    deliveryMode: "manual", entityTypes: ["product"],
  });
  const promotionPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "promotions", ["promotions"], {
    deliveryMode: "manual", entityTypes: ["promotion"],
  });
  const contactPull = await pullSyncEvents(syncOutbox, tenantId, applyIncrementalEvents, fetch, 10, "contacts", ["master_data"], {
    deliveryMode: "manual", entityTypes: ["business_contact"],
  });
  return {
    products: catalogPull.applied,
    promotions: promotionPull.applied,
    contacts: contactPull.applied,
  };
}

async function performSyncNow(options: { retryFailed?: boolean } = {}) {
  // Keep both the manual button and automatic wake-ups inert until the Preview flag is approved.
  if (!incrementalSyncEnabled()) {
    let tenantId = cloudAccountId;
    if (!tenantId && typeof window !== "undefined") {
      try { tenantId = localStorage.getItem(OWNER_KEY); } catch {}
    }
    if (!tenantId) return { sent: 0, failed: 0, pending: 0, applied: 0, cursor: "0", hasMore: false };
    if (isDesktopRuntime() && (!cloudReady || cloudAccountId !== tenantId)) await hydrateStore();
    if (isDesktopRuntime() && (!cloudReady || cloudAccountId !== tenantId)) {
      throw new Error("A sessão online da empresa ainda não foi restabelecida. Os comandos continuam guardados localmente.");
    }
    await restoreOutboxBackup(tenantId);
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
    if (isDesktopRuntime()) {
      if (cloudReady && cloudAccountId === tenantId) {
        sessionStorage.removeItem("mobflow-desktop-offline");
        if (pending === 0 && failed === 0) {
          try { localStorage.setItem(offlineCacheTimestampKey(tenantId), new Date().toISOString()); } catch {}
        }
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
    return { ...result, failed: await syncOutbox.failedCount(tenantId) };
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
  if (syncInFlight) return syncInFlight;
  const running = performSyncNow(options);
  const shared = running.finally(() => {
    if (syncInFlight === shared) syncInFlight = null;
  });
  syncInFlight = shared;
  return shared;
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

const serverState = state;
export function getStoreState(): State { return state; }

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
  loadStockCatalogPage,
  verifyStockCatalogSnapshot,
  loadStockCatalogSummary,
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
  clearCartIfUnchanged(expected: CartItem[]) {
    const unchanged = state.cart.length === expected.length &&
      expected.every((item) => state.cart.some((current) => current.productId === item.productId && current.qty === item.qty));
    if (unchanged) set({ cart: [] }, { persist: false });
    return unchanged;
  },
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
    const sale: Sale = { id: crypto.randomUUID(), date: new Date().toISOString() , cashSessionId: activeCash.id, items, total, profit, subtotal, discount: discountValue, discountType, payment, received, customer: customer || undefined, cpf: cpf || undefined, seller, sellerUsername: operator, paid: payment !== "Fiado", paidAt: payment === "Fiado" ? undefined : new Date().toISOString(), payments: payment === "Fiado" ? [] : undefined };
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
      lastDomainCommandPromise = lastDomainCommandPromise.then(() => {
        const unchanged = state.cart.length === checkoutCart.length &&
          checkoutCart.every((item) => state.cart.some((current) => current.productId === item.productId && current.qty === item.qty));
        if (!unchanged) return;
        const finalizedSale: Sale = { ...sale, syncStatus: isDesktopOffline() ? "pending" : "synced" };
        set({ products, cart: [], sales: [finalizedSale, ...state.sales.filter((item) => item.id !== sale.id)],
          stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] }, { persist: false });
      });
    } else if (queued && lastDomainCommandPromise) {
      lastDomainCommandPromise = lastDomainCommandPromise.then(() => {
        const unchanged = state.cart.length === checkoutCart.length &&
          checkoutCart.every((item) => state.cart.some((current) => current.productId === item.productId && current.qty === item.qty));
        if (unchanged) set({ cart: [] }, { persist: false });
      });
    } else if (!queued && typeof window === "undefined") {
      set({ products, cart: [], sales: [sale, ...state.sales], stockMovements: [...stockMovements, ...(state.stockMovements ?? [])] }, { persist: true });
    } else if (!queued) {
      lastDomainCommandPromise = Promise.reject(new Error("A venda não foi preparada para sincronização. O carrinho foi mantido; atualize a sessão e tente novamente."));
      void lastDomainCommandPromise.catch(() => undefined);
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
      if (!queued) throw new Error("Não foi possível preparar o recebimento. Nenhuma alteração foi aplicada.");
      // The payment becomes visible only after Neon confirms it or the durable
      // offline outbox confirms that it safely owns the pending command.
      await confirmLastDomainCommand();
      const date = new Date().toISOString();
      const payments = [...(sale.payments ?? []), {
        value: amount, date, method, idempotencyKey,
        syncStatus: isDesktopOffline() ? "pending" as const : "synced" as const,
      }];
      const paidAfter = payments.reduce((sum, payment) => sum + payment.value, 0);
      set({ sales: state.sales.map((item) => item.id === id
        ? { ...item, payments, paid: paidAfter >= item.total - 0.005, paidAt: paidAfter >= item.total - 0.005 ? date : undefined }
        : item) });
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
    const products = await readPreviewNeonCatalog(state.products ?? [], "full");
    set({ products, cart: (state.cart ?? []).filter((item) => products.some((product) => product.id === item.productId)) }, { persist: false });
    return products.length;
  },
  async loadStockCatalog() {
    return readPreviewNeonCatalog(state.products ?? [], "full", true);
  },
  async setProductActive(product: Product, active: boolean): Promise<Product> {
    if (!Number.isSafeInteger(Number(product.version))) throw new Error("Não foi possível confirmar a versão deste produto. Atualize a lista e tente novamente.");
    const result = await callMobFlowApi("/api/mobflow/products", { method: "PATCH", body: JSON.stringify({ id: product.id, expectedVersion: Number(product.version), code: product.code, name: product.name, ...(product.ref !== undefined ? { ref: product.ref } : {}), category: product.category, unit: product.unit, price: product.price, cost: product.cost ?? 0, minStock: product.minStock, barcodes: product.barcodes ?? [], active }) });
    const saved = result.body.product as Product | undefined;
    if (!result.response.ok || result.body.ok !== true || !saved || saved.id !== product.id || saved.active !== active || !Number.isSafeInteger(Number(saved.version))) throw new Error(String(result.body.error ?? "O servidor não confirmou a alteração de situação do produto."));
    const updated = { ...product, ...saved, active };
    const products = active
      ? (state.products.some((item) => item.id === updated.id) ? state.products.map((item) => item.id === updated.id ? updated : item) : [updated, ...state.products])
      : state.products.filter((item) => item.id !== updated.id);
    set({ products }, { persist: false });
    return updated;
  },
  applyCatalogProducts(products: Product[]) {
    if (!products.length) return;
    const incoming = new Map(products.map((product) => [product.id, product]));
    const next = state.products.map((item) => incoming.has(item.id) ? { ...item, ...incoming.get(item.id), active: true } : item);
    const present = new Set(state.products.map((item) => item.id));
    for (const product of products) if (!present.has(product.id) && product.active !== false) next.unshift({ ...product, active: true });
    set({ products: next }, { persist: false });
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
    // Build the catalog index once. The previous nested Array.find/Array.map
    // made a 1,000-row inventory count against a 30k-product catalog perform
    // tens of millions of comparisons on the browser's main thread.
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
    const stockMovements = items.map((item) => movementEntry({ id: `${id}:${item.productId}`, operationId: id, date: adjustment.date, type: "Balanço", productId: item.productId, productCode: item.code, productName: item.name, unit: item.unit, quantity: Math.abs(item.newStock - item.previousStock), totalValue: Math.round(Math.abs(item.newStock - item.previousStock) * (state.products.find((p) => p.id === item.productId)?.price ?? 0) * 100) / 100, stockBefore: item.previousStock, stockAfter: item.newStock, delta: item.newStock - item.previousStock, details: reason }));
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
    const productsById = new Map(state.products.map((product) => [product.id, product]));
    const prepared = input.items.map((item) => {
      const p = productsById.get(item.productId);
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
      await confirmLastDomainCommand();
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
    let responseReceived = false;
    try {
      const result = await callMobFlowApi("/api/mobflow/stock", {
        method: "POST",
        body: JSON.stringify({
          operationId: entry.id, idempotencyKey: crypto.randomUUID(), operationType: "writeoff",
          reason, costMode: input.costMode, donationDestination: entry.donationDestination,
          number: entry.number, items: items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
        }),
      });
      responseReceived = true;
      if (!result.response.ok || result.body.ok !== true) {
        throw new Error(String(result.body.error ?? "O Neon não confirmou a baixa."));
      }
      // A successful HTTP response confirms the transaction. A later snapshot
      // refresh failure must not turn that committed operation into a retryable failure.
      await hydrateStore(true).catch((refreshError) => console.warn("[MobFlow Writeoff] Snapshot refresh deferred:", refreshError));
      return entry;
    } catch (error) {
      // A lost HTTP response is ambiguous: the server may already have committed.
      await hydrateStore(true).catch(() => undefined);
      if ((state.stockWriteoffs ?? []).some((item) => item.id === entry.id)) return entry;
      console.error("[MobFlow Writeoff]", error);
      if (!responseReceived) {
        throw new Error("A conexão caiu antes da confirmação. A baixa pode ter sido registrada; atualize o estoque e o histórico antes de tentar novamente para evitar uma duplicidade.");
      }
      return false;
    }
  },
  async applyStockTransfer(input: { destinationName: string; destinationDocument?: string; destinationPhone?: string; destinationStreet?: string; destinationNumber?: string; destinationCep?: string; destinationNeighborhood?: string; destinationCity?: string; destinationState?: string; costMode: "compra" | "venda" | "media"; items: { productId: string; quantity: number }[]; requireOnline?: boolean }) {
    if (!input.destinationName.trim() || !input.items.length) return false;
    const productsById = new Map(state.products.map((product) => [product.id, product]));
    const prepared = input.items.map((item) => {
      const p = productsById.get(item.productId);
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
      await confirmLastDomainCommand();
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
  async attachStockTransferDocument(id: string, document: unknown) {
    if (!id || !document || typeof document !== "object" || Array.isArray(document)) return false;
    if (!(state.stockTransfers ?? []).some((item) => item.id === id)) return false;
    const result = await callMobFlowApi("/api/mobflow/stock", {
      method: "POST",
      body: JSON.stringify({ action: "attach_transfer_document", operationId: id, document }),
    });
    if (!result.response.ok || result.body.ok !== true) {
      throw new Error(String(result.body.error ?? "Não foi possível salvar a DANFE da transferência no histórico."));
    }
    const next = (state.stockTransfers ?? []).map((item) => item.id === id
      ? { ...item, accessKey: (document as any).accessKey, document }
      : item);
    set({ stockTransfers: next }, { persist: false });
    return true;
  },
  async attachStockWriteoffDocument(id: string, document: unknown) {
    if (!id || !document || typeof document !== "object" || Array.isArray(document)) return false;
    if (!(state.stockWriteoffs ?? []).some((item) => item.id === id)) return false;
    const result = await callMobFlowApi("/api/mobflow/stock", {
      method: "POST",
      body: JSON.stringify({ action: "attach_writeoff_document", operationId: id, document }),
    });
    if (!result.response.ok || result.body.ok !== true) throw new Error(String(result.body.error ?? "Não foi possível salvar o documento da baixa no histórico."));
    const next = (state.stockWriteoffs ?? []).map((item) => item.id === id ? { ...item, accessKey: (document as any).accessKey, document } : item);
    set({ stockWriteoffs: next }, { persist: false });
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
    return this.setReceivingDecisions(id, [productKey], decision);
  },
  async setReceivingDecisions(id: string, productKeys: string[], decision: "aceitar" | "devolver") {
    // Apply a whole-note decision in one state update so large invoices do not
    // trigger hundreds of subscriber notifications and component rerenders.
    if (!productKeys.length) return;
    const keys = new Set(productKeys);
    const updated = (state.receiving ?? []).map((n) => {
      if (n.id !== id) return n;
      const decisions = { ...(n.decisions ?? {}) };
      for (const key of keys) decisions[key] = decision;
      return { ...n, decisions, decisionCompleted: false };
    });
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

export const productHasBarcode = (product: Pick<Product, "code" | "barcodes">, code: string) => {
  const value = code.trim();
  return !!value && (product.code.trim() === value || (product.barcodes ?? []).some((barcode) => barcode.trim() === value));
};
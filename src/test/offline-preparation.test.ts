import { beforeEach, describe, expect, it, vi } from "vitest";

const { getCatalogStatus, readCatalog } = vi.hoisted(() => ({
  getCatalogStatus: vi.fn(),
  readCatalog: vi.fn(),
}));

vi.mock("@/lib/neon-realtime", () => ({
  subscribeToTenantEvents: vi.fn(() => () => {}),
}));

vi.mock("@/lib/sync-outbox", () => ({
  SyncOutbox: class {
    pendingCount = vi.fn().mockResolvedValue(0);
    failedCount = vi.fn().mockResolvedValue(0);
  },
  createSyncCommand: vi.fn(),
  flushSyncOutbox: vi.fn(),
  pullSyncEvents: vi.fn(),
  runIncrementalSync: vi.fn(),
}));

vi.mock("@/lib/product-catalog", () => ({
  getOfflineCatalogStatus: getCatalogStatus,
  readOfflineCatalog: readCatalog,
  removeOfflineCatalogProduct: vi.fn().mockResolvedValue(undefined),
  replaceOfflineCatalog: vi.fn().mockResolvedValue(undefined),
  upsertOfflineCatalogProducts: vi.fn().mockResolvedValue(undefined),
}));

describe("verifyDesktopOfflinePreparation", () => {
  const accountId = "company-a";
  const now = new Date("2026-11-25T12:00:00.000Z");
  const product = {
    id: "p-1", code: "123", name: "Produto teste", price: 10,
    stock: 5, minStock: 0, category: "Geral", unit: "un" as const,
  };

  const validSnapshot = () => ({
    contacts: [],
    products: [product],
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
    settings: { companyName: "Mercado Teste", pixKey: "teste@pix" },
  });

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    localStorage.clear();
    Object.defineProperty(window, "mobflowDesktop", { configurable: true, value: {} });
    getCatalogStatus.mockResolvedValue({ count: 1, syncedAt: now.getTime(), hasCatalog: true });
    readCatalog.mockResolvedValue({ products: [product], syncedAt: now.getTime(), hasCatalog: true });
  });

  async function verify() {
    const { verifyDesktopOfflinePreparation } = await import("@/lib/store");
    return verifyDesktopOfflinePreparation(accountId);
  }

  function saveSnapshot(snapshot: unknown, owner = accountId, syncedAt = now.toISOString()) {
    localStorage.setItem("mobflow:owner", owner);
    localStorage.setItem(`mobflow:v1:${accountId}`, JSON.stringify(snapshot));
    localStorage.setItem(`mobflow:last-sync:${accountId}`, syncedAt);
  }

  it("accepts a complete, recent snapshot and committed catalog for the authorized company", async () => {
    saveSnapshot(validSnapshot());
    await expect(verify()).resolves.toMatchObject({ products: 1, syncedAt: now.getTime() });
  });

  it("rejects a snapshot owned by another company", async () => {
    saveSnapshot(validSnapshot(), "company-b");
    await expect(verify()).rejects.toThrow("empresa autorizada");
  });

  it("rejects an empty or uncommitted catalog and missing operational collections", async () => {
    getCatalogStatus.mockResolvedValue({ count: 0, syncedAt: null, hasCatalog: false });
    saveSnapshot(validSnapshot());
    await expect(verify()).rejects.toThrow("dados essenciais");

    getCatalogStatus.mockResolvedValue({ count: 1, syncedAt: now.getTime(), hasCatalog: true });
    const missingCashMovements = validSnapshot() as Record<string, unknown>;
    delete missingCashMovements.cashMovements;
    saveSnapshot(missingCashMovements);
    await expect(verify()).rejects.toThrow("dados essenciais");
  });

  it("refuses offline preparation when the company Pix key is missing", async () => {
    const snapshot = validSnapshot();
    snapshot.settings.pixKey = " ";
    saveSnapshot(snapshot);
    await expect(verify()).rejects.toThrow("chave Pix");
  });

  it("rejects missing, stale, and future preparation timestamps", async () => {
    saveSnapshot(validSnapshot(), accountId, "");
    await expect(verify()).rejects.toThrow("preparação local recente");

    saveSnapshot(validSnapshot(), accountId, new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString());
    await expect(verify()).rejects.toThrow("preparação local recente");

    saveSnapshot(validSnapshot(), accountId, new Date(now.getTime() + 120_000).toISOString());
    await expect(verify()).rejects.toThrow("preparação local recente");
  });

  it("restores only the authorized tenant snapshot for an offline PDV session", async () => {
    const { hydrateStoreOffline } = await import("@/lib/store");
    saveSnapshot(validSnapshot());
    await expect(hydrateStoreOffline(accountId)).resolves.toMatchObject({
      products: 1,
      sales: 0,
      pending: 0,
      failed: 0,
    });
  });

  it("blocks offline restoration when the tenant changes or the snapshot expires", async () => {
    const { hydrateStoreOffline } = await import("@/lib/store");
    saveSnapshot(validSnapshot(), "company-b");
    await expect(hydrateStoreOffline(accountId)).rejects.toThrow("empresa neste computador");

    saveSnapshot(validSnapshot(), accountId, new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString());
    await expect(hydrateStoreOffline(accountId)).rejects.toThrow("mais de 7 dias");
  });

  it("refuses to restore a partial snapshot even when its timestamp is recent", async () => {
    const { hydrateStoreOffline } = await import("@/lib/store");
    const snapshot = validSnapshot() as Record<string, unknown>;
    delete snapshot.cashMovements;
    saveSnapshot(snapshot);
    await expect(hydrateStoreOffline(accountId)).rejects.toThrow("dados essenciais");
  });

  it("does not restore an offline snapshot when the committed product catalog is empty", async () => {
    const { hydrateStoreOffline } = await import("@/lib/store");
    getCatalogStatus.mockResolvedValue({ count: 0, syncedAt: null, hasCatalog: false });
    readCatalog.mockResolvedValue({ products: [], syncedAt: null, hasCatalog: false });
    saveSnapshot(validSnapshot());
    await expect(hydrateStoreOffline(accountId)).rejects.toThrow("dados essenciais");
  });

  it("rejects malformed local JSON and non-desktop execution", async () => {
    localStorage.setItem("mobflow:owner", accountId);
    localStorage.setItem(`mobflow:v1:${accountId}`, "{broken");
    await expect(verify()).rejects.toThrow("arquivo local");

    Object.defineProperty(window, "mobflowDesktop", { configurable: true, value: undefined });
    await expect(verify()).rejects.toThrow("empresa autorizada");
  });
});

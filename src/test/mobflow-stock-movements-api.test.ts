import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { client, beginAuthenticatedTransaction, releaseTransaction } = vi.hoisted(() => ({
  client: { query: vi.fn() },
  beginAuthenticatedTransaction: vi.fn(),
  releaseTransaction: vi.fn(async (_client: unknown, _commit: boolean) => undefined),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (config: unknown) => ({ path, ...(config as object) }),
}));
vi.mock("@/lib/server/mobflow-auth", () => ({
  beginAuthenticatedTransaction,
  jsonError: () => Response.json({ ok: false, code: "internal_error" }, { status: 500 }),
}));
vi.mock("@/lib/server/neon", () => ({ releaseTransaction }));

import { Route } from "@/routes/api/mobflow/stock-movements/list";

const handlers = (Route as any).server.handlers;
const TENANT = "9c47eaac-2abf-4cd6-b614-24e27077bdf6";
const row = (id: string, date = "2026-11-28T15:00:00.000000Z") => ({
  id, operationId: "operation-" + id, date, type: "sale", productId: "p1",
  productCode: "001", productName: "Arroz", unit: "un", quantity: "2",
  totalValue: "20.00", stockBefore: "10", stockAfter: "8", delta: "-2",
  operator: "Caixa", details: null,
});
const req = (query = "") => new Request("https://mobflow.test/api/mobflow/stock-movements/list" + query);

describe("Neon stock movement history API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    beginAuthenticatedTransaction.mockResolvedValue({
      client, identity: { accountId: TENANT, userId: TENANT, role: "manager", permissions: ["Gerência"] },
    });
    client.query.mockReset();
  });

  afterEach(() => vi.restoreAllMocks());

  it("returns at most 50 movements and a cursor when another page exists", async () => {
    client.query.mockResolvedValueOnce({ rows: Array.from({ length: 51 }, (_, i) => row("movement-" + i)) });
    const response = await handlers.GET({ request: req("?limit=50") });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.movements).toHaveLength(50);
    expect(body.hasMore).toBe(true);
    expect(typeof body.nextCursor).toBe("string");
    expect(Buffer.from(body.nextCursor, "base64url").toString("utf8")).toContain("movement-49");
    expect(String(client.query.mock.calls[0]?.[0])).toContain("LIMIT $9");
    expect(client.query.mock.calls[0]?.[1]).toEqual([TENANT, null, null, "", null, null, null, null, 51]);
    expect(releaseTransaction).toHaveBeenCalledWith(client, true);
  });

  it("uses keyset pagination and applies operation, direction, search and date filters in Neon", async () => {
    const cursor = Buffer.from(JSON.stringify({ date: "2026-11-28T15:00:00.000Z", id: "movement-50" }), "utf8").toString("base64url");
    client.query.mockResolvedValueOnce({ rows: [row("movement-51")] });
    const response = await handlers.GET({ request: req(
      "?limit=50&operation=sale&direction=out&q=Arroz&from=2026-11-28T03%3A00%3A00.000Z&to=2026-11-29T03%3A00%3A00.000Z&cursor=" + encodeURIComponent(cursor),
    ) });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.movements).toHaveLength(1);
    expect(body.hasMore).toBe(false);
    const sql = String(client.query.mock.calls[0]?.[0]);
    expect(sql).toContain("(occurred_at, id) < ($7::timestamptz, $8::text)");
    expect(sql).toContain("product_name ILIKE");
    expect(sql).toContain("delta < 0");
    expect(client.query.mock.calls[0]?.[1]).toEqual([
      TENANT, "sale", "out", "Arroz", "2026-11-28T03:00:00.000Z",
      "2026-11-29T03:00:00.000Z", "2026-11-28T15:00:00.000Z", "movement-50", 51,
    ]);
  });

  it("rejects invalid cursors and page sizes before opening a database transaction", async () => {
    const badCursor = await handlers.GET({ request: req("?cursor=not-a-cursor") });
    const tooLarge = await handlers.GET({ request: req("?limit=2000") });
    expect(badCursor.status).toBe(400);
    expect(tooLarge.status).toBe(400);
    expect(beginAuthenticatedTransaction).not.toHaveBeenCalled();
  });

  it("returns the final page without a next cursor", async () => {
    client.query.mockResolvedValueOnce({ rows: [row("movement-1"), row("movement-2")] });
    const response = await handlers.GET({ request: req("?limit=50") });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.movements).toHaveLength(2);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });
});

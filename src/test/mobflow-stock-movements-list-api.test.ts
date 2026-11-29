import { beforeEach, describe, expect, it, vi } from "vitest";

const { client, beginAuthenticatedTransaction, releaseTransaction } = vi.hoisted(() => ({
  client: { query: vi.fn() },
  beginAuthenticatedTransaction: vi.fn(),
  releaseTransaction: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (config: unknown) => config,
}));
vi.mock("@/lib/server/mobflow-auth", () => ({
  beginAuthenticatedTransaction,
  jsonError: () => Response.json({ ok: false, code: "internal_error" }, { status: 500 }),
}));
vi.mock("@/lib/server/neon", () => ({ releaseTransaction }));

import { Route } from "@/routes/api/mobflow/stock-movements/list";

const get = (url = "https://mobflow.test/api/mobflow/stock-movements/list?limit=50") => new Request(url);
const handlers = (Route as unknown as {
  server: { handlers: { GET: (args: { request: Request }) => Promise<Response> } };
}).server.handlers;
const ACCOUNT_ID = "9c47eaac-2abf-4cd6-b614-24e27077bdf6";

describe("paginated Neon stock movement history API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    beginAuthenticatedTransaction.mockResolvedValue({
      client,
      identity: { userId: ACCOUNT_ID, accountId: ACCOUNT_ID, role: "manager" },
    });
    releaseTransaction.mockResolvedValue(undefined);
  });

  it("returns only 50 rows and a stable cursor when another page exists", async () => {
    const rows = Array.from({ length: 51 }, (_, index) => ({
      id: `movement-${index}`,
      operationId: `operation-${index}`,
      date: `2026-11-28T12:00:${String(51 - index).padStart(2, "0")}.000000Z`,
      type: "sale",
      productId: "product-1",
      productCode: "001",
      productName: "Arroz",
      unit: "un",
      quantity: "1",
      totalValue: "10",
      stockBefore: "20",
      stockAfter: "19",
      delta: "-1",
      operator: "Caixa",
      details: null,
    }));
    client.query.mockResolvedValueOnce({ rows });

    const response = await handlers.GET({ request: get() });
    const body = await response.json() as { ok: boolean; movements: unknown[]; hasMore: boolean; nextCursor: string | null };

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.movements).toHaveLength(50);
    expect(body.hasMore).toBe(true);
    expect(body.nextCursor).toBeTruthy();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("ORDER BY occurred_at DESC, id DESC"),
      [ACCOUNT_ID, null, null, "", null, null, null, null, 51],
    );
    expect(releaseTransaction).toHaveBeenCalledWith(client, true);
  });

  it("rejects page sizes above 50 before opening a database transaction", async () => {
    const response = await handlers.GET({
      request: get("https://mobflow.test/api/mobflow/stock-movements/list?limit=2000"),
    });
    expect(response.status).toBe(400);
    expect(beginAuthenticatedTransaction).not.toHaveBeenCalled();
  });
});

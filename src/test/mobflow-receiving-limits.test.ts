import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { client, beginAuthenticatedTransaction, releaseTransaction } = vi.hoisted(() => {
  const query = vi.fn();
  const client = { query, release: vi.fn() };
  return {
    client,
    beginAuthenticatedTransaction: vi.fn(),
    releaseTransaction: vi.fn(async (_client: unknown, _commit: boolean) => undefined),
  };
});

vi.mock("@/lib/server/mobflow-auth", () => ({
  beginAuthenticatedTransaction,
  jsonError: (error: unknown) => Response.json({ ok: false, error: String(error) }, { status: 500 }),
}));
vi.mock("@/lib/server/neon", () => ({ releaseTransaction }));

import { handleMobFlowReceiving } from "@/routes/api/mobflow/receiving";

const ACCOUNT_ID = "9c47eaac-2abf-4cd6-b614-24e27077bdf6";

function post(body: unknown) {
  return new Request("https://mobflow.test/api/mobflow/receiving", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("MobFlow receiving product limits", () => {
  const originalProvider = process.env["MOBFLOW_AUTH_PROVIDER"];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env["MOBFLOW_AUTH_PROVIDER"] = "better-auth";
    client.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("SELECT state FROM public.app_state")) {
        return { rows: [{ state: { receiving: [{ id: "note-1" }] } }] };
      }
      if (sql.includes("SELECT id FROM public.products")) {
        return { rows: (params[1] as string[]).map((id) => ({ id })) };
      }
      return { rows: [], rowCount: 1 };
    });
    beginAuthenticatedTransaction.mockResolvedValue({
      client,
      identity: {
        userId: ACCOUNT_ID, accountId: ACCOUNT_ID, role: "manager",
        permissions: ["Gerência"], username: "gerente", displayName: "Gerente",
      },
    });
  });

  afterEach(() => {
    if (originalProvider === undefined) delete process.env["MOBFLOW_AUTH_PROVIDER"];
    else process.env["MOBFLOW_AUTH_PROVIDER"] = originalProvider;
  });

  it("accepts a receiving note with 500 distinct products", async () => {
    const items = Array.from({ length: 500 }, (_, index) => ({ productId: `product-${index}`, expected: 1 }));
    const response = await handleMobFlowReceiving(post({
      action: "save",
      note: { id: "note-1", status: "pendente", items, extras: [] },
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: true });
    expect(client.query.mock.calls.some((call) => String(call[0]).includes("mobflow_append_sync_event"))).toBe(true);
    expect(releaseTransaction).toHaveBeenCalledWith(client, true);
  });

  it("rejects a receiving note with 501 distinct products", async () => {
    const items = Array.from({ length: 501 }, (_, index) => ({ productId: `product-${index}`, expected: 1 }));
    const response = await handleMobFlowReceiving(post({
      action: "save",
      note: { id: "note-1", status: "pendente", items, extras: [] },
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("500 produtos distintos");
    expect(client.query.mock.calls.some((call) => String(call[0]).includes("SELECT id FROM public.products"))).toBe(false);
    expect(releaseTransaction).toHaveBeenCalledWith(client, false);
  });

  it("accepts conference counts for 500 distinct products", async () => {
    const counts = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`product-${index}`, 1]));
    const response = await handleMobFlowReceiving(post({
      action: "save_conference",
      conference: { id: "conference-1", receivingId: "note-1", counts, extraCounts: {} },
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: true });
    expect(releaseTransaction).toHaveBeenCalledWith(client, true);
  });

  it("rejects conference counts for 501 distinct products", async () => {
    const counts = Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`product-${index}`, 1]));
    const response = await handleMobFlowReceiving(post({
      action: "save_conference",
      conference: { id: "conference-1", receivingId: "note-1", counts, extraCounts: {} },
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("500 produtos distintos");
    expect(beginAuthenticatedTransaction).not.toHaveBeenCalled();
  });
});

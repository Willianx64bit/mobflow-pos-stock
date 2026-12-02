import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { client, connect, deleteCredentials } = vi.hoisted(() => {
  const query = vi.fn();
  const release = vi.fn();
  const client = { query, release };
  return {
    client,
    connect: vi.fn(async () => client),
    deleteCredentials: vi.fn(),
  };
});

vi.mock("@/lib/server/mobflow-auth", () => ({
  beginAuthenticatedTransaction: vi.fn(async () => ({
    identity: {
      userId: "manager-1",
      accountId: "company-1",
      role: "manager",
      permissions: ["PDV", "Gerência"],
    },
    client,
  })),
  releaseTransaction: vi.fn(async () => undefined),
  jsonError: (error: unknown) => Response.json({ ok: false, error: String(error) }, { status: 500 }),
}));

vi.mock("@/lib/server/neon", () => ({
  getNeonPool: () => ({ connect }),
  releaseTransaction: vi.fn(async () => undefined),
}));

vi.mock("@/lib/server/auth-db", () => ({
  createMobFlowCredentialUser: vi.fn(),
  deleteMobFlowCredentialUsers: deleteCredentials,
  updateMobFlowCredentialPassword: vi.fn(),
}));

import { handleUsers } from "@/routes/api/mobflow/users";

function deleteRequest() {
  return new Request("https://mobflow.test/api/mobflow/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "delete", userId: "pdv-user-1" }),
  });
}

describe("MobFlow PDV user lifecycle across operational and Auth databases", () => {
  const originalProvider = process.env["MOBFLOW_AUTH_PROVIDER"];

  beforeEach(() => {
    process.env["MOBFLOW_AUTH_PROVIDER"] = "better-auth";
    vi.clearAllMocks();
    connect.mockResolvedValue(client);
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT cnpj FROM public.profiles")) return { rows: [{ cnpj: "12345678900000" }] };
      if (sql.includes("mobflow_delete_pdv_user")) return { rows: [{ deleted: true }] };
      return { rows: [] };
    });
    deleteCredentials.mockRejectedValueOnce(new Error("temporary Auth database outage"));
    deleteCredentials.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalProvider === undefined) delete process.env["MOBFLOW_AUTH_PROVIDER"];
    else process.env["MOBFLOW_AUTH_PROVIDER"] = originalProvider;
    vi.restoreAllMocks();
  });

  it("allows retrying credential cleanup after the operational profile was already deactivated", async () => {
    const first = await handleUsers(deleteRequest());
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({ ok: false, error: "O perfil foi desativado, mas a credencial ainda aguarda remoção." });

    const retry = await handleUsers(deleteRequest());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true });
    expect(deleteCredentials).toHaveBeenNthCalledWith(1, ["pdv-user-1"]);
    expect(deleteCredentials).toHaveBeenNthCalledWith(2, ["pdv-user-1"]);
    expect(client.query).toHaveBeenCalledWith("COMMIT");
  });

  it("keeps the SQL soft-delete helper idempotent for an inactive PDV profile", () => {
    const sql = readFileSync(resolve(process.cwd(), "neon/migrations/202612020001_auth_database_split_user_lifecycle.sql"), "utf8");
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.mobflow_delete_pdv_user");
    const end = sql.indexOf("$function$;", start);
    expect(start).toBeGreaterThanOrEqual(0);
    const definition = sql.slice(start, end);
    expect(definition).toContain("target.account_id = p_account_id");
    expect(definition).toContain("target.role = 'pdv'");
    expect(definition).not.toContain("target.active = true");
  });
  it("removes the legacy username-only login lookup", () => {
    const sql = readFileSync(resolve(process.cwd(), "neon/migrations/202612020001_auth_database_split_user_lifecycle.sql"), "utf8");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.mobflow_find_login_profile(text);");
  });

  it("keeps PDV usernames unique per company in the Auth split migration", () => {
    const sql = readFileSync(resolve(process.cwd(), "neon/migrations/202612020001_auth_database_split_user_lifecycle.sql"), "utf8");
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.mobflow_create_pdv_profile");
    const end = sql.indexOf("$function$;", start);
    expect(start).toBeGreaterThanOrEqual(0);
    const definition = sql.slice(start, end);
    expect(definition).toContain("WHERE account_id = p_account_id AND username = p_username");
    expect(definition.match(/WHERE username = p_username AND cnpj = manager_cnpj/g)).toHaveLength(2);
    expect(definition).not.toMatch(/WHERE username = p_username\s*(?:LIMIT\b|;|$)/);
    expect(definition).not.toContain("allowed_company");
  });

});

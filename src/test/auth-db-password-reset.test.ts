import { beforeEach, describe, expect, it, vi } from "vitest";

const { client, connect } = vi.hoisted(() => {
  const query = vi.fn();
  const release = vi.fn();
  const client = { query, release };
  return { client, connect: vi.fn(async () => client) };
});

vi.mock("@/lib/server/better-auth", () => ({
  getMobFlowAuthPool: () => ({ connect }),
}));

import { updateMobFlowCredentialPassword } from "@/lib/server/auth-db";

describe("Better Auth password update compensation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connect.mockResolvedValue(client);
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT password")) return { rows: [{ password: "previous-hash" }], rowCount: 1 };
      if (sql.includes('UPDATE public."account"')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
  });

  it("returns the previous hash, not the newly written hash, for cross-database compensation", async () => {
    const previous = await updateMobFlowCredentialPassword("manager-1", "new-hash");

    expect(previous).toBe("previous-hash");
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("FOR UPDATE"),
      ["manager-1"],
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("SET password=$2"),
      ["manager-1", "new-hash"],
    );
    expect(client.query).toHaveBeenCalledWith('DELETE FROM public."session" WHERE "userId"=$1', ["manager-1"]);
    expect(client.query).toHaveBeenLastCalledWith("COMMIT");
  });

  it("does not write a password when the credential identity is missing", async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes("SELECT password")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });

    await expect(updateMobFlowCredentialPassword("missing-user", "new-hash"))
      .rejects.toThrow("Não foi possível localizar a credencial Better Auth deste usuário.");

    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining("SET password=$2"),
      expect.anything(),
    );
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
  });
});

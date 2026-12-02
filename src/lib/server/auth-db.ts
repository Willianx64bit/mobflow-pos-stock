import type { PoolClient } from "pg";
import { getMobFlowAuthPool } from "@/lib/server/better-auth";

export type MobFlowCredentialUser = {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  now?: Date;
};

async function withAuthTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getMobFlowAuthPool().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Create a Better Auth credential identity in the dedicated Auth database. */
export async function createMobFlowCredentialUser(user: MobFlowCredentialUser): Promise<void> {
  const now = user.now ?? new Date();
  await withAuthTransaction(async (client) => {
    await client.query(
      `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt")
       VALUES ($1,$2,$3,true,$4,$4)`,
      [user.id, user.name, user.email, now],
    );
    await client.query(
      `INSERT INTO public."account" (id,"accountId","providerId","userId",password,"createdAt","updatedAt")
       VALUES ($1,$1,'credential',$1,$2,$3,$3)`,
      [user.id, user.passwordHash, now],
    );
  });
}

/** Remove sessions, credential accounts and the Better Auth user after its PDV profile is deactivated. */
export async function deleteMobFlowCredentialUsers(userIds: string[]): Promise<void> {
  const ids = [...new Set(userIds.map((id) => String(id).trim()).filter(Boolean))];
  if (!ids.length) return;
  await withAuthTransaction(async (client) => {
    await client.query('DELETE FROM public."session" WHERE "userId" = ANY($1::text[])', [ids]);
    await client.query('DELETE FROM public."account" WHERE "userId" = ANY($1::text[])', [ids]);
    await client.query('DELETE FROM public."user" WHERE id = ANY($1::text[])', [ids]);
  });
}

/** Update the credential password and revoke all active sessions; returns the previous hash for compensation. */
export async function updateMobFlowCredentialPassword(userId: string, passwordHash: string): Promise<string> {
  return withAuthTransaction(async (client) => {
    const current = await client.query<{ password: string | null }>(
      `SELECT password
       FROM public."account"
       WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1
       FOR UPDATE`,
      [userId],
    );
    const previous = current.rows[0]?.password;
    if (!previous) throw new Error("Não foi possível localizar a credencial Better Auth deste usuário.");

    const updated = await client.query(
      `UPDATE public."account"
       SET password=$2,"updatedAt"=now()
       WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
      [userId, passwordHash],
    );
    if (!updated.rowCount) throw new Error("Não foi possível atualizar a credencial Better Auth deste usuário.");
    await client.query('DELETE FROM public."session" WHERE "userId"=$1', [userId]);
    return previous;
  });
}

/** Restore a prior password hash if the matching operational-database update fails. Sessions remain revoked. */
export async function restoreMobFlowCredentialPassword(userId: string, passwordHash: string): Promise<void> {
  await withAuthTransaction(async (client) => {
    const result = await client.query(
      `UPDATE public."account"
       SET password=$2,"updatedAt"=now()
       WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
      [userId, passwordHash],
    );
    if (!result.rowCount) throw new Error("Não foi possível restaurar a credencial Better Auth.");
  });
}

export type PreviousMobFlowCredentialUser = { name: string; email: string; passwordHash: string };

/** Complete the first manager setup in the dedicated Auth database. */
export async function updateMobFlowCredentialUserDetails(
  userId: string,
  details: { name: string; email: string; passwordHash: string },
): Promise<PreviousMobFlowCredentialUser> {
  return withAuthTransaction(async (client) => {
    const previous = await client.query<{ name: string; email: string; password: string }>(
      `SELECT u.name,u.email,a.password
       FROM public."user" u
       JOIN public."account" a ON a."userId"=u.id
       WHERE u.id=$1 AND a."providerId"='credential' AND a."accountId"=$1
       LIMIT 1`,
      [userId],
    );
    const old = previous.rows[0];
    if (!old) throw new Error("Não foi possível localizar a credencial do primeiro acesso.");
    const now = new Date();
    const updatedUser = await client.query(
      `UPDATE public."user"
       SET email=$2,name=$3,"emailVerified"=true,"updatedAt"=$4
       WHERE id=$1`,
      [userId, details.email, details.name, now],
    );
    if (!updatedUser.rowCount) throw new Error("Não foi possível atualizar o usuário Better Auth.");
    const updatedAccount = await client.query(
      `UPDATE public."account"
       SET password=$2,"updatedAt"=$3
       WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
      [userId, details.passwordHash, now],
    );
    if (!updatedAccount.rowCount) throw new Error("Não foi possível atualizar a senha Better Auth.");
    await client.query('DELETE FROM public."session" WHERE "userId"=$1', [userId]);
    return { name: old.name, email: old.email, passwordHash: old.password };
  });
}

/** Compensate a failed operational-database commit after first-manager setup. */
export async function restoreMobFlowCredentialUserDetails(
  userId: string,
  previous: PreviousMobFlowCredentialUser,
): Promise<void> {
  await withAuthTransaction(async (client) => {
    await client.query(
      `UPDATE public."user"
       SET email=$2,name=$3,"emailVerified"=true,"updatedAt"=now()
       WHERE id=$1`,
      [userId, previous.email, previous.name],
    );
    const restored = await client.query(
      `UPDATE public."account"
       SET password=$2,"updatedAt"=now()
       WHERE "userId"=$1 AND "providerId"='credential' AND "accountId"=$1`,
      [userId, previous.passwordHash],
    );
    if (!restored.rowCount) throw new Error("Não foi possível restaurar a credencial Better Auth.");
  });
}

export async function getMobFlowCredential(userId: string): Promise<{ email: string; passwordHash: string } | null> {
  const result = await getMobFlowAuthPool().query<{ email: string; password: string | null }>(
    `SELECT u.email,a.password
     FROM public."user" u
     JOIN public."account" a ON a."userId"=u.id
     WHERE u.id=$1 AND a."providerId"='credential' AND a."accountId"=$1
     LIMIT 1`,
    [userId],
  );
  const row = result.rows[0];
  if (!row || !row.password) return null;
  return { email: row.email, passwordHash: row.password };
}

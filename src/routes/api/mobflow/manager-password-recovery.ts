import { createFileRoute } from "@tanstack/react-router";
import bcrypt from "bcryptjs";
import { createHash, randomBytes } from "node:crypto";
import { getNeonPool } from "@/lib/server/neon";
import { getMobFlowAuthPool } from "@/lib/server/better-auth";
import { enforcePublicRateLimit } from "@/lib/server/auth-security";

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const genericMessage = "Se os dados corresponderem à conta da Gerência, enviaremos um link para o e-mail cadastrado. Verifique a caixa de entrada e o spam.";
const genericResponse = () => Response.json({ ok: true, message: genericMessage });

async function requestRecovery(body: Record<string, unknown>) {
  const email = String(body["email"] ?? "").trim().toLowerCase();
  const cnpj = String(body["cnpj"] ?? "").replace(/\D/g, "");
  if (!email || !email.includes("@") || cnpj.length !== 14) {
    return Response.json({ ok: false, error: "Informe um e-mail válido e o CNPJ completo da empresa." }, { status: 400 });
  }

  const resendApiKey = process.env["RESEND_API_KEY"];
  if (!resendApiKey) {
    return Response.json({ ok: false, error: "O envio de e-mail ainda não está configurado. Tente novamente mais tarde." }, { status: 503 });
  }

  const client = await getNeonPool().connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL ROLE mobflow_api");
    const match = await client.query<{ account_id: string }>(
      "SELECT public.mobflow_find_manager_recovery_account($1,$2)::text AS account_id",
      [cnpj, email],
    );
    const accountId = match.rows[0]?.account_id;
    if (!accountId) { await client.query("ROLLBACK"); transactionOpen = false; return genericResponse(); }
    await client.query("SELECT set_config('app.account_id',$1,true)", [accountId]);

    const rate = await client.query<{ total: number }>(
      `SELECT count(*)::int AS total
       FROM public.manager_password_recovery_tokens
       WHERE account_id=$1 AND created_at >= now() - interval '1 hour'`,
      [accountId],
    );
    if ((rate.rows[0]?.total ?? 0) >= 3) { await client.query("COMMIT"); transactionOpen = false; return genericResponse(); }

    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256(token);
    await client.query(
      `INSERT INTO public.manager_password_recovery_tokens (account_id,token_hash,expires_at)
       VALUES ($1,$2,now() + interval '30 minutes')`,
      [accountId, tokenHash],
    );
    await client.query("COMMIT");
    transactionOpen = false;

    const baseUrl = (process.env["MOBFLOW_APP_URL"] || "https://mobflow-pos-stock.vercel.app").replace(/\/+$/, "");
    const resetUrl = baseUrl + "/recuperar-senha?token=" + encodeURIComponent(token);
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#222">
<h2>Recuperar senha da Gerência</h2>
<p>Recebemos uma solicitação para criar uma nova senha da Gerência da sua empresa no MobFlow.</p>
<p>O link é válido por 30 minutos e pode ser usado uma única vez.</p>
<p style="margin:28px 0"><a href="${resetUrl}" style="background:#111;color:#fff;padding:12px 18px;border-radius:8px;text-decoration:none">Criar nova senha</a></p>
<p>Se você não solicitou essa alteração, ignore este e-mail. Sua senha atual continuará funcionando.</p>
</div>`;
    const text = [
      "Recuperar senha da Gerência — MobFlow",
      "",
      "Recebemos uma solicitação para criar uma nova senha da Gerência da sua empresa no MobFlow.",
      "O link é válido por 30 minutos e pode ser usado uma única vez.",
      "",
      "Criar nova senha: " + resetUrl,
      "",
      "Se você não solicitou essa alteração, ignore este e-mail. Sua senha atual continuará funcionando.",
    ].join("\n");

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + resendApiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: "MobFlow <onboarding@resend.dev>",
          to: [email],
          subject: "Recuperação da senha da Gerência — MobFlow",
          html,
          text,
        }),
      });
      if (!response.ok) {
        throw new Error("Resend API request failed with status " + response.status);
      }
    } catch (error) {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mobflow_api");
      await client.query(
        "UPDATE public.manager_password_recovery_tokens SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL",
        [tokenHash],
      );
      await client.query("COMMIT");
      console.error("[MobFlow recovery email]", error instanceof Error ? error.message : "Resend API error");
      return Response.json({ ok: false, error: "Não foi possível enviar o e-mail. Verifique a configuração do serviço de e-mail." }, { status: 502 });
    }
    return genericResponse();
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function resetRecovery(body: Record<string, unknown>) {
  const token = String(body["token"] ?? "").trim();
  const password = String(body["password"] ?? "");
  if (!token || token.length > 200) {
    return Response.json({ ok: false, error: "Link de recuperação inválido ou expirado." }, { status: 400 });
  }
  if (password.length < 8) {
    return Response.json({ ok: false, error: "A nova senha precisa ter pelo menos 8 caracteres." }, { status: 400 });
  }

  const client = await getNeonPool().connect();
  const authClient = await getMobFlowAuthPool().connect();
  let authTransactionOpen = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE mobflow_api");
    const tokenHash = sha256(token);
    const result = await client.query<{
      id: string; account_id: string; expires_at: Date | string; used_at: Date | null;
    }>(
      `SELECT id::text,account_id::text,expires_at,used_at
       FROM public.manager_password_recovery_tokens
       WHERE token_hash=$1 FOR UPDATE`,
      [tokenHash],
    );
    const recovery = result.rows[0];
    if (!recovery || recovery.used_at || new Date(recovery.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return Response.json({ ok: false, error: "Link de recuperação inválido ou expirado. Solicite um novo link." }, { status: 400 });
    }

    const claimed = await client.query(
      `UPDATE public.manager_password_recovery_tokens
       SET used_at=now()
       WHERE id=$1 AND used_at IS NULL AND expires_at>now()
       RETURNING id`,
      [recovery.id],
    );
    if (!claimed.rowCount) {
      await client.query("ROLLBACK");
      return Response.json({ ok: false, error: "Este link já foi usado ou expirou. Solicite um novo link." }, { status: 400 });
    }

    await client.query("SELECT set_config('app.account_id',$1,true)", [recovery.account_id]);
    await client.query("SELECT public.mobflow_set_manager_password_hash($1::uuid,$2)", [recovery.account_id, sha256(password)]);
    await authClient.query("BEGIN");
    authTransactionOpen = true;
    const credential = await authClient.query(
      `UPDATE public."account" SET password=$2,"updatedAt"=now()
       WHERE "userId"=$1 AND "accountId"=$1 AND "providerId"='credential'`,
      [recovery.account_id, await bcrypt.hash(password, 12)],
    );
    if (!credential.rowCount) {
      await authClient.query("ROLLBACK"); authTransactionOpen = false;
      await client.query("ROLLBACK");
      return Response.json({ ok: false, error: "Não foi possível localizar a credencial da Gerência." }, { status: 404 });
    }
    await authClient.query(`DELETE FROM public."session" WHERE "userId"=$1`, [recovery.account_id]);
    await authClient.query("COMMIT");
    authTransactionOpen = false;
    await client.query("COMMIT");
    return Response.json({ ok: true, message: "Senha da Gerência alterada. Agora você já pode entrar com a nova senha." });
  } catch (error) {
    if (authTransactionOpen) await authClient.query("ROLLBACK").catch(() => undefined);
    await client.query("ROLLBACK").catch(() => undefined);
    console.error("[MobFlow recovery reset]", error instanceof Error ? error.message : "unknown error");
    return Response.json({ ok: false, error: "Não foi possível concluir a recuperação agora." }, { status: 500 });
  } finally {
    authClient.release();
    client.release();
  }
}


async function checkRecoveryIpLimit(request: Request) {
  const client = await getNeonPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE mobflow_api");
    const result = await enforcePublicRateLimit(client, request, "manager-password-recovery", 10, 60, 60);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function handleRecovery(request: Request) {
  if (process.env["MOBFLOW_AUTH_PROVIDER"] !== "better-auth") {
    return Response.json({ ok: false, error: "Este fluxo ainda não está ativo neste ambiente." }, { status: 503 });
  }
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch {
    return Response.json({ ok: false, error: "Solicitação inválida." }, { status: 400 });
  }
  const action = String(body["action"] ?? "");
  if (action === "request") {
    try {
      const limit = await checkRecoveryIpLimit(request);
      if (limit.blockedUntil) {
        return Response.json(
          { ok: false, error: "Muitas solicitações de recuperação. Aguarde antes de tentar novamente." },
          { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
        );
      }
    } catch (error) {
      console.error("[MobFlow recovery rate limit]", error instanceof Error ? error.message : "unknown error");
      return Response.json({ ok: false, error: "Não foi possível validar a segurança da recuperação agora." }, { status: 503 });
    }
    return requestRecovery(body);
  }
  if (action === "reset") return resetRecovery(body);
  return Response.json({ ok: false, error: "Ação inválida." }, { status: 400 });
}

export const Route = createFileRoute("/api/mobflow/manager-password-recovery")({
  server: { handlers: { POST: ({ request }) => handleRecovery(request) } },
});

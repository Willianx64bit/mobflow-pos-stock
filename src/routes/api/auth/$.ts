import { createFileRoute } from "@tanstack/react-router";
import { getMobFlowBetterAuth } from "@/lib/server/better-auth";
import { getNeonPool } from "@/lib/server/neon";
import {
  checkLoginSecurity,
  recordLoginFailure,
  recordLoginSuccess,
  acquireLoginAttemptLock,
  releaseLoginAttemptLock,
  verifyLoginVerificationProof,
} from "@/lib/server/auth-security";

export async function handleAuth(request: Request): Promise<Response> {
  const isEmailSignIn = request.method === "POST" &&
    new URL(request.url).pathname.replace(/\/+$/, "").endsWith("/sign-in/email");

  if (!isEmailSignIn) {
    try {
      return await getMobFlowBetterAuth().handler(request);
    } catch (error) {
      console.error("[MobFlow Better Auth] Request unavailable", error instanceof Error ? error.message : "unknown error");
      return Response.json(
        { message: "A autenticação Neon ainda não está configurada neste ambiente." },
        { status: 503 },
      );
    }
  }

  let username = "";
  try {
    const body = await request.clone().json() as { email?: unknown };
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!email.endsWith("@accounts.mobflow.local")) {
      return Response.json({ message: "Credenciais inválidas." }, { status: 401 });
    }
    username = email.slice(0, -"@accounts.mobflow.local".length);
    if (!username) return Response.json({ message: "Credenciais inválidas." }, { status: 401 });

    const client = await getNeonPool().connect();
    let loginLockKey: string | null = null;
    try {
      loginLockKey = await acquireLoginAttemptLock(client, username);
      if (!loginLockKey) {
        return Response.json(
          { message: "Já existe uma tentativa de acesso em andamento. Aguarde alguns segundos.", code: "AUTH_BUSY" },
          { status: 429, headers: { "Retry-After": "2" } },
        );
      }
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mobflow_api");
      // The custom company-login endpoint has already checked the password,
      // company status, device/IP risk and any required Turnstile challenge.
      // Accept only its short-lived, signed proof to avoid repeating that risk
      // check against a potentially different proxy IP in the desktop runtime.
      // Requests without a valid proof keep the full Better Auth security gate.
      const loginProof = request.headers.get("x-mobflow-login-verification") ?? "";
      const companyLoginVerified = verifyLoginVerificationProof(request, username, loginProof);
      if (!companyLoginVerified) {
        const security = await checkLoginSecurity(client, request, username, undefined, true);
        if (security.blockedUntil) {
          await client.query("ROLLBACK");
          return Response.json(
            { message: "Muitas tentativas incorretas. Acesso temporariamente bloqueado por 30 minutos.", code: "AUTH_LOCKED" },
            { status: 429, headers: { "Retry-After": String(security.retryAfterSeconds) } },
          );
        }
        if (security.captchaRequired) {
          await client.query("ROLLBACK");
          return Response.json(
            { message: "É necessária uma nova verificação de segurança no login da empresa.", code: "CAPTCHA_REQUIRED" },
            { status: 428 },
          );
        }
      }

      let response: Response;
      try {
        response = await getMobFlowBetterAuth().handler(request);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }

      if (response.ok) {
        await recordLoginSuccess(client, request, username);
      } else if (response.status === 401 || response.status === 403) {
        const failure = await recordLoginFailure(client, request, username);
        if (failure.blockedUntil && failure.blockedUntil.getTime() > Date.now()) {
          await client.query("COMMIT");
          const retryAfter = Math.max(1, Math.ceil((failure.blockedUntil.getTime() - Date.now()) / 1000));
          return Response.json(
            { message: "Muitas tentativas incorretas. Acesso temporariamente bloqueado por 30 minutos.", code: "AUTH_LOCKED" },
            { status: 429, headers: { "Retry-After": String(retryAfter) } },
          );
        }
      }
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (loginLockKey) {
        await releaseLoginAttemptLock(client, loginLockKey).catch((error) => {
          console.error("[MobFlow Better Auth] Could not release login lock", error instanceof Error ? error.message : "unknown error");
        });
      }
      client.release();
    }
  } catch (error) {
    console.error("[MobFlow Better Auth] Sign-in security unavailable", error instanceof Error ? error.message : "unknown error");
    return Response.json(
      { message: "Não foi possível validar a segurança do acesso agora." },
      { status: 503 },
    );
  }
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuth(request),
      POST: ({ request }) => handleAuth(request),
    },
  },
});

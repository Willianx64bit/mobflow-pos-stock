import { FormEvent, useEffect, useRef, useState } from "react";
import { mobflowAuthClient } from "@/lib/auth-client";
import { useStore } from "@/lib/store";
import { ArrowLeft, CheckCircle2, Copy, LogOut } from "lucide-react";

const AUTH_KEY = "mobflow-authenticated";
const REMEMBER_KEY = "mobflow-remember-login";
const PENDING_PAYMENT_KEY = "mobflow-pending-payment";

export function recordDesktopLoginStage(stage: string, status: "started" | "success" | "failed", detail?: string) {
  const entry = { at: new Date().toISOString(), stage, status, ...(detail ? { detail: detail.slice(0, 240) } : {}) };
  try {
    const key = "mobflow-desktop-login-diagnostics";
    const previous = JSON.parse(localStorage.getItem(key) || "[]");
    const entries = Array.isArray(previous) ? previous : [];
    entries.push(entry);
    localStorage.setItem(key, JSON.stringify(entries.slice(-40)));
  } catch { /* Diagnostics must never interrupt login. */ }
  console.info("[MobFlow Desktop Login]", entry);
}

function getMobFlowDeviceId(): string {
  const key = "mobflow-device-id";
  const existing = localStorage.getItem(key);
  if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
  const id = window.crypto.randomUUID();
  localStorage.setItem(key, id);
  return id;
}


type LoginLocation = {
  permission: "granted" | "denied" | "unavailable" | "not_requested";
  latitude?: number;
  longitude?: number;
  altitude?: number;
  accuracy?: number;
  altitudeAccuracy?: number;
  positionTimestamp?: number;
};

async function requestLoginLocation(): Promise<LoginLocation> {
  if (!("geolocation" in navigator)) return { permission: "unavailable" };

  try {
    const permission = await navigator.permissions?.query({ name: "geolocation" });
    if (permission?.state === "denied") return { permission: "denied" };
    // A autorização persistente do navegador dispensa repetir o aviso visual.
    if (permission?.state === "granted") localStorage.setItem("mobflow-location-notice-accepted", "1");
  } catch {
    // A Permissions API não existe em todos os navegadores; a leitura GPS continua.
  }

  // Uma nova solicitação real em CADA envio. maximumAge: 0 impede reutilizar
  // a posição armazenada pelo navegador; não depende de uma segunda leitura.
  return new Promise((resolve) => {
    let watchId: number | null = null;
    let timeoutId: number | null = null;
    let settled = false;

    const finish = (result: LoginLocation) => {
      if (settled) return;
      settled = true;
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      resolve(result);
    };

    try {
      watchId = navigator.geolocation.watchPosition(
        (position) => {
          const coords = position.coords;
          const accuracy = coords.accuracy;
          if (!Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude) ||
              !Number.isFinite(accuracy) || accuracy <= 0) return;

          // Em navegadores sem Permissions API, a primeira posição válida confirma a autorização.
          localStorage.setItem("mobflow-location-notice-accepted", "1");
          finish({
            permission: "granted",
            latitude: coords.latitude,
            longitude: coords.longitude,
            ...(typeof coords.altitude === "number" && Number.isFinite(coords.altitude)
              ? { altitude: coords.altitude } : {}),
            accuracy,
            ...(typeof coords.altitudeAccuracy === "number" && Number.isFinite(coords.altitudeAccuracy)
              ? { altitudeAccuracy: coords.altitudeAccuracy } : {}),
            positionTimestamp: position.timestamp,
          });
        },
        (error) => {
          if (error.code === 1) finish({ permission: "denied" });
          // Falhas temporárias continuam aguardando até o timeout.
        },
        { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 },
      );
      timeoutId = window.setTimeout(() => finish({ permission: "granted" }), 25000);
    } catch {
      finish({ permission: "unavailable" });
    }
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("LOGIN_TIMEOUT")), ms);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

export function isAuthenticated() {
  return localStorage.getItem(AUTH_KEY) === "1";
}

export async function logout() {
  localStorage.removeItem(AUTH_KEY);
  sessionStorage.removeItem("mobflow-role");
  sessionStorage.removeItem("mobflow-username");
  sessionStorage.removeItem("mobflow-management");
  sessionStorage.removeItem("mobflow-pdv-authorized");
  sessionStorage.removeItem("mobflow-desktop-offline");
  await mobflowAuthClient.signOut().catch(() => undefined);
  await window.mobflowDesktop?.clearCachedAuthorizedSession?.().catch(() => false);
}

export function LoginScreen({ onLogin, onClose, mode = "empresa" }: { onLogin: (options?: { firstManagerLogin?: boolean }) => void | Promise<void>; onClose?: () => void; mode?: "empresa" | "pdv" }) {
  const companySettings = useStore((s) => s.settings);
  const savedUsernameKey = mode === "pdv" ? "mobflow-saved-operator-username" : "mobflow-saved-company-username";
  const [username, setUsername] = useState(() => localStorage.getItem(REMEMBER_KEY) === "1" ? localStorage.getItem(savedUsernameKey) || "" : "");
  const [password, setPassword] = useState("");
  // Reuse the company identifier on this device; never persist the password.
  const [cnpj, setCnpj] = useState(() => localStorage.getItem("mobflow-company-cnpj") || "");
  const [error, setError] = useState("");
  const [captchaRequired, setCaptchaRequired] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [lockoutRemaining, setLockoutRemaining] = useState(0);
  const captchaContainerRef = useRef<HTMLDivElement | null>(null);
  const captchaWidgetIdRef = useRef<string | null>(null);
  const autoLoginAttempted = useRef(false);
  const loginInFlightRef = useRef(false);
  const [showLocationNotice, setShowLocationNotice] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rememberLogin, setRememberLogin] = useState(() => localStorage.getItem(REMEMBER_KEY) === "1");
  const [showAccountLogoutConfirm, setShowAccountLogoutConfirm] = useState(false);
  const [showSignup, setShowSignup] = useState(false);
  const [signupLoading, setSignupLoading] = useState(false);
  const [signupError, setSignupError] = useState("");
  const [signupResult, setSignupResult] = useState<{
    amount: number; pixCopyPaste: string; pixQrCode: string; pixRecipientName: string; username: string; requestToken?: string; planCode: string; months: number;
  } | null>(null);
  const [signupCopied, setSignupCopied] = useState(false);
  const [signupPrices, setSignupPrices] = useState<{ monthly: number; semiannual: number | null; annual: number | null } | null>(null);
  const [selectedSignupPlan, setSelectedSignupPlan] = useState<"monthly" | "semiannual" | "annual">("monthly");
  const [pendingPayment, setPendingPayment] = useState<any>(null);
  const [savedPendingPayment, setSavedPendingPayment] = useState<any>(() => {
    try { return JSON.parse(localStorage.getItem(PENDING_PAYMENT_KEY) || "null"); } catch { return null; }
  });
  const [signupForm, setSignupForm] = useState({
    companyName: "", username: "", password: "", cnpj: "", email: "", phone: "",
  });

  useEffect(() => {
    if (mode !== "empresa" || !showSignup || signupResult) return;
    let cancelled = false;
    fetch("/api/mobflow/signup", { method: "GET", credentials: "same-origin" })
      .then((response) => response.ok ? response.json() : Promise.reject(new Error("Configuração indisponível")))
      .then((settings) => {
        const monthly = Number(settings?.monthly_price);
        const semiannual = settings?.semiannual_price == null ? null : Number(settings.semiannual_price);
        const annual = settings?.annual_price == null ? null : Number(settings.annual_price);
        if (!cancelled && settings?.ok === true && Number.isFinite(monthly) && monthly > 0) {
          setSignupPrices({
            monthly,
            semiannual: semiannual !== null && Number.isFinite(semiannual) && semiannual > 0 ? semiannual : null,
            annual: annual !== null && Number.isFinite(annual) && annual > 0 ? annual : null,
          });
        }
      })
      .catch(() => { if (!cancelled) setSignupPrices(null); });
    return () => { cancelled = true; };
  }, [mode, showSignup, signupResult]);

  // Ao alternar entre login da empresa e do usuário, limpa as credenciais,
  // mas preserva a preferência "Salvar login" para ambos os acessos.
  useEffect(() => {
    const shouldRemember = localStorage.getItem(REMEMBER_KEY) === "1";
    const key = mode === "pdv" ? "mobflow-saved-operator-username" : "mobflow-saved-company-username";
    setUsername(shouldRemember ? localStorage.getItem(key) || "" : "");
    setCnpj(localStorage.getItem("mobflow-company-cnpj") || "");
    setPassword("");
    setError("");
    setCaptchaRequired(false);
    setCaptchaToken("");
    setLockoutRemaining(0);
    setRememberLogin(shouldRemember);
    autoLoginAttempted.current = false;
  }, [mode]);

  // Restore the password only inside the Windows EXE, from Electron safeStorage.
  // The browser version continues to remember only the username and company CNPJ.
  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      if (!rememberLogin || !window.mobflowDesktop?.getLoginSecret || !username.trim()) return;
      const document = (mode === "pdv"
        ? localStorage.getItem("mobflow-company-cnpj") || ""
        : cnpj).replace(/\D/g, "");
      if (document.length !== 14) return;
      const saved = await window.mobflowDesktop.getLoginSecret({
        cnpj: document,
        role: mode === "pdv" ? "pdv" : "manager",
        username: username.trim(),
      }).catch(() => null);
      if (!cancelled && saved?.password) setPassword(saved.password);
    };
    void restore();
    return () => { cancelled = true; };
  }, [mode, rememberLogin, username, cnpj]);

  useEffect(() => {
    if (!captchaRequired) return;
    let cancelled = false;
    let widgetId: string | undefined;
    const renderWidget = () => {
      const turnstile = (window as Window & { turnstile?: { render: (container: HTMLElement, options: Record<string, unknown>) => string; remove: (id: string) => void; reset: (id: string) => void } }).turnstile;
      if (cancelled || !captchaContainerRef.current || !turnstile) return;
      widgetId = turnstile.render(captchaContainerRef.current, {
        sitekey: import.meta.env["VITE_TURNSTILE_SITE_KEY"],
        callback: (token: string) => setCaptchaToken(token),
        "expired-callback": () => setCaptchaToken(""),
        "error-callback": () => setCaptchaToken(""),
        theme: "auto",
      });
      captchaWidgetIdRef.current = widgetId;
    };
    const existingScript = document.querySelector<HTMLScriptElement>('script[src*="challenges.cloudflare.com/turnstile/v0/api.js"]');
    if ((window as Window & { turnstile?: unknown }).turnstile) {
      renderWidget();
    } else if (existingScript) {
      existingScript.addEventListener("load", renderWidget, { once: true });
    } else {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.addEventListener("load", renderWidget, { once: true });
      document.head.appendChild(script);
    }
    return () => {
      cancelled = true;
      const turnstile = (window as Window & { turnstile?: { remove: (id: string) => void } }).turnstile;
      if (widgetId && turnstile) turnstile.remove(widgetId);
      captchaWidgetIdRef.current = null;
    };
  }, [captchaRequired, mode]);

  useEffect(() => {
    if (lockoutRemaining <= 0) return;
    const interval = window.setInterval(() => {
      setLockoutRemaining((seconds) => seconds <= 1 ? 0 : seconds - 1);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [lockoutRemaining > 0]);

  const logoutAccount = async () => {
    await mobflowAuthClient.signOut().catch(() => undefined);
    localStorage.removeItem(AUTH_KEY);
    sessionStorage.removeItem("mobflow-role");
    sessionStorage.removeItem("mobflow-username");
    sessionStorage.removeItem("mobflow-pdv-authorized");
    sessionStorage.removeItem("mobflow-management");
    sessionStorage.removeItem("mobflow-permissions");
    setShowAccountLogoutConfirm(false);
    window.dispatchEvent(new Event("mobflow-auth-changed"));
  };

  const formatCnpj = (value: string) => value.replace(/\D/g, "").slice(0, 14).replace(/^(\d{2})(\d)/, "$1.$2").replace(/^(\d{2})\.(\d{3})(\d)/, "$1.$2.$3").replace(/\.(\d{3})(\d)/, ".$1/$2").replace(/(\d{4})(\d)/, "$1-$2");
  const formatLockout = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

  const checkExistingLockout = async () => {
    const normalizedUsername = username.trim();
    if (mode !== "empresa" || normalizedUsername.length < 1) return;
    try {
      const response = await fetch("/api/mobflow/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-MobFlow-Device": getMobFlowDeviceId() },
        credentials: "same-origin",
        body: JSON.stringify({
          action: "status",
          username: normalizedUsername,
          expectedRole: "manager",
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 429 && result?.locked) {
        setLockoutRemaining(Math.max(1, Number(result.retryAfterSeconds) || 1800));
        setError(String(result.error || "Acesso temporariamente bloqueado por 30 minutos."));
      } else if (response.ok && result?.ok) {
        setLockoutRemaining(0);
        setError((current) => current.includes("temporariamente bloqueado") ? "" : current);
      }
    } catch {
      // A consulta informativa não substitui a validação obrigatória no servidor ao entrar.
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (loginInFlightRef.current) {
      setError("Já existe uma tentativa de login em andamento. Aguarde a conclusão.");
      return;
    }
    if (lockoutRemaining > 0) return;
    loginInFlightRef.current = true;
    recordDesktopLoginStage("login_form", "started", mode);
    // A manual login is now in progress; saved credentials must not launch a
    // second automatic submission after logout or after a failed attempt.
    autoLoginAttempted.current = true;
    sessionStorage.removeItem("mobflow-suppress-saved-login");
    setLoading(true);
    setError("");
    localStorage.setItem(REMEMBER_KEY, rememberLogin ? "1" : "0");
    if (!rememberLogin) {
      localStorage.removeItem(AUTH_KEY);
      localStorage.removeItem("mobflow-saved-company-username");
      localStorage.removeItem("mobflow-saved-operator-username");
    }

    try {
      // Reutiliza o CNPJ da empresa atual no acesso do operador.
      let loginCnpj = cnpj.replace(/\D/g, "");
      if (mode === "pdv") {
        loginCnpj = (localStorage.getItem("mobflow-company-cnpj") || "").replace(/\D/g, "");
        if (loginCnpj.length !== 14) {
          setError("Não foi possível identificar a empresa. Entre novamente na gerência.");
          return;
        }
      }

      // Cada envio do formulário faz uma leitura nova; nunca reutiliza
      // coordenadas capturadas ao abrir a tela ou em uma tentativa anterior.
      setShowLocationNotice(
        mode === "empresa" &&
        localStorage.getItem("mobflow-location-notice-accepted") !== "1"
      );
      const loginLocation = await requestLoginLocation();

      await mobflowAuthClient.signOut().catch(() => undefined);
      sessionStorage.removeItem("mobflow-management");
      sessionStorage.removeItem("mobflow-pdv-authorized");
      sessionStorage.removeItem("mobflow-role");
      sessionStorage.removeItem("mobflow-username");

      recordDesktopLoginStage("user_validation", "started");
      const validationResponse = await withTimeout(fetch("/api/mobflow/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-MobFlow-Device": getMobFlowDeviceId() },
          credentials: "same-origin",
          body: JSON.stringify({
            username: username.trim(),
            password,
            cnpj: loginCnpj,
            expectedRole: mode === "pdv" ? "pdv" : "manager",
            captchaToken,
            location: loginLocation,
          }),
        }), 20000);
        const validation = await validationResponse.json().catch(() => ({}));
        recordDesktopLoginStage("user_validation", validationResponse.ok && validation?.ok ? "success" : "failed", `http_${validationResponse.status}${validation?.code ? `_${String(validation.code)}` : ""}`);
        if (validationResponse.status === 429 && validation?.code === "login_attempt_in_progress") {
          setLockoutRemaining(Math.max(1, Number(validation?.retryAfterSeconds) || 2));
          setError(String(validation?.error || "Já existe uma tentativa em andamento. Aguarde alguns segundos."));
          recordDesktopLoginStage("user_validation", "failed", "login_attempt_in_progress");
          return;
        }
        if (validationResponse.status === 429 && validation?.locked) {
          setLockoutRemaining(Math.max(1, Number(validation?.retryAfterSeconds) || 1800));
          setError(String(validation?.error || "Muitas tentativas incorretas. Acesso temporariamente bloqueado."));
          return;
        }
        if (validationResponse.status === 428 && validation?.captchaRequired) {
          setCaptchaRequired(true);
          setCaptchaToken("");
          const turnstile = (window as Window & { turnstile?: { reset: (id: string) => void } }).turnstile;
          if (captchaWidgetIdRef.current && turnstile) turnstile.reset(captchaWidgetIdRef.current);
          setError(String(validation?.error || "Confirme a verificação de segurança para continuar."));
          return;
        }
        if (!validationResponse.ok || !validation?.ok || !validation?.profile) {
          setError(String(validation?.error || `A validação do usuário falhou (HTTP ${validationResponse.status}). Confira a conexão ou tente novamente.`));
          return;
        }

        const email = String(validation.profile.authEmail || "");
        if (!email) {
          setError("Não foi possível identificar a conta de autenticação deste usuário.");
          return;
        }
        recordDesktopLoginStage("better_auth", "started");
        const authResult = await withTimeout(
          mobflowAuthClient.signIn.email(
            { email, password, rememberMe: rememberLogin },
            { fetchOptions: { headers: {
              "X-MobFlow-Device": getMobFlowDeviceId(),
              "X-MobFlow-Login-Verification": String(validation.loginVerificationToken || ""),
            } } },
          ),
          15000,
        );
        if (authResult.error) {
          await mobflowAuthClient.signOut().catch(() => undefined);
          const authMessage = String((authResult.error as any)?.message || "A autenticação não foi concluída.");
          const authStatus = Number((authResult.error as any)?.status || 0);
          recordDesktopLoginStage("better_auth", "failed", `http_${authStatus || "unknown"}: ${authMessage}`);
          const authCode = String((authResult.error as any)?.code || "");
          if (authStatus === 428 || authCode === "CAPTCHA_REQUIRED") {
            setCaptchaRequired(true);
            setCaptchaToken("");
            const turnstile = (window as Window & { turnstile?: { reset: (id: string) => void } }).turnstile;
            if (captchaWidgetIdRef.current && turnstile) turnstile.reset(captchaWidgetIdRef.current);
            setError("A verificação de segurança expirou ou precisa ser renovada. Confirme o CAPTCHA e tente novamente.");
            return;
          }
          setError(authStatus === 401 || /invalid.*credential|credential.*invalid|incorrect password/i.test(authMessage)
            ? "Usuário ou senha não conferem com a autenticação da empresa."
            : `Falha na autenticação: ${authMessage}`);
          return;
        }

        recordDesktopLoginStage("better_auth", "success");
        localStorage.setItem(AUTH_KEY, "1");
        setCaptchaRequired(false);
        setCaptchaToken("");
        setLockoutRemaining(0);
        if (mode === "empresa") localStorage.setItem("mobflow-company-cnpj", loginCnpj);
        if (rememberLogin) localStorage.setItem(savedUsernameKey, String(validation.profile.username || username.trim()));
        else localStorage.removeItem(savedUsernameKey);
        if (window.mobflowDesktop) {
          const savedLogin = {
            cnpj: loginCnpj,
            role: mode === "pdv" ? "pdv" as const : "manager" as const,
            username: String(validation.profile.username || username.trim()),
          };
          if (rememberLogin) {
            const stored = await window.mobflowDesktop.saveLoginSecret?.({ ...savedLogin, password });
            if (stored !== true) throw new Error("Não foi possível salvar a senha com segurança neste computador.");
          } else {
            await window.mobflowDesktop.clearLoginSecret?.(savedLogin).catch(() => false);
          }
        }
        if (mode === "pdv") sessionStorage.setItem("mobflow-pdv-authorized", "1");
        sessionStorage.setItem("mobflow-role", validation.profile.role);
        sessionStorage.setItem("mobflow-username", validation.profile.username);
        const savedPermissions = Array.isArray(validation.profile.permissions)
          ? validation.profile.permissions
          : (validation.profile.role === "manager" ? ["PDV", "Conferência", "Validade", "Fiado", "Gerência"] : ["PDV", "Conferência"]);
        const normalizedPermissions = Array.from(new Set(savedPermissions.map((p: string) => p === "Conferência" ? "Operações" : p)));
        sessionStorage.setItem("mobflow-permissions", JSON.stringify(normalizedPermissions));
        // Cache the actual PDV operator identity after its own Better Auth sign-in.
        // The company manager session is not sufficient to restore an operator offline.
        if (mode === "pdv" && validation.profile.role === "pdv" && typeof validation.profile.account_id === "string") {
          if (window.mobflowDesktop) {
            const cached = await window.mobflowDesktop.cacheAuthorizedSession({
              accountId: validation.profile.account_id,
              role: validation.profile.role,
              username: validation.profile.username,
              permissions: normalizedPermissions,
            }).catch(() => false);
            if (cached !== true) {
              await mobflowAuthClient.signOut().catch(() => undefined);
              localStorage.removeItem(AUTH_KEY);
              sessionStorage.removeItem("mobflow-pdv-authorized");
              sessionStorage.removeItem("mobflow-role");
              sessionStorage.removeItem("mobflow-username");
              sessionStorage.removeItem("mobflow-permissions");
              throw new Error("Não foi possível proteger a sessão deste operador neste computador. Verifique o armazenamento do Windows e tente novamente.");
            }
          }
        }
        const firstManagerLogin = mode === "empresa" && validation.firstManagerLogin === true;
        if (firstManagerLogin) sessionStorage.setItem("mobflow-first-manager-setup", "1");
        recordDesktopLoginStage("login_handoff", "started", "handoff_to_desktop_preparation");
        await onLogin({ firstManagerLogin });
        recordDesktopLoginStage("login_handoff", "success");
        return;
    } catch (err) {
      recordDesktopLoginStage("login_flow", "failed", err instanceof Error ? err.message : "unknown_error");
      setError(err instanceof Error
        ? (err.message === "LOGIN_TIMEOUT" ? "O servidor está demorando para responder. Tente novamente em instantes." : err.message)
        : "Não foi possível conectar ao servidor.");
    } finally {
      setShowLocationNotice(false);
      setLoading(false);
      loginInFlightRef.current = false;
    }
  };

  // When saved login is enabled, do not stop at pre-filling the fields:
  // submit the stored credentials automatically for both company and PDV access.
  // The password itself is only read from Electron safeStorage.
  useEffect(() => {
    if (!window.mobflowDesktop || sessionStorage.getItem("mobflow-suppress-saved-login") === "1" ||
        !rememberLogin || !username.trim() || !password || loading || captchaRequired ||
        lockoutRemaining > 0 || autoLoginAttempted.current) return;
    const document = (mode === "pdv"
      ? localStorage.getItem("mobflow-company-cnpj") || ""
      : cnpj).replace(/\D/g, "");
    if (document.length !== 14) return;
    autoLoginAttempted.current = true;
    void submit({ preventDefault: () => undefined } as unknown as FormEvent);
  }, [mode, rememberLogin, username, password, cnpj, loading, captchaRequired, lockoutRemaining]);

  const submitSignup = async (e: FormEvent) => {
    e.preventDefault();
    setSignupLoading(true);
    setSignupError("");
    try {
      const signupBody = {
        companyName: signupForm.companyName.trim(),
        username: signupForm.username.trim().toUpperCase(),
        password: signupForm.password,
        cnpj: signupForm.cnpj,
        email: signupForm.email.trim().toLowerCase(),
        phone: signupForm.phone,
        planCode: selectedSignupPlan,
      };
      const response = await withTimeout(fetch("/api/mobflow/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(signupBody),
      }), 20000);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.ok) {
        throw new Error(String(data?.error || "Não foi possível concluir o cadastro."));
      }
      setSignupResult({
        amount: Number(data.amount),
        pixCopyPaste: String(data.pixCopyPaste),
        pixQrCode: String(data.pixQrCode),
        pixRecipientName: String(data.pixRecipientName || "MOBFLOW"),
        username: String(data.username || signupForm.username.toUpperCase()),
        requestToken: String(data.requestToken || ""),
        planCode: String(data.planCode || selectedSignupPlan),
        months: Number(data.months || (selectedSignupPlan === "annual" ? 12 : selectedSignupPlan === "semiannual" ? 6 : 1)),
      });
      const pending = {
        amount: Number(data.amount), pixCopyPaste: String(data.pixCopyPaste), pixQrCode: String(data.pixQrCode),
        pixRecipientName: String(data.pixRecipientName || "MOBFLOW"),
        username: String(data.username || signupForm.username.toUpperCase()),
        requestToken: String(data.requestToken || ""), cnpj: signupForm.cnpj.replace(/\D/g, ""),
        email: signupForm.email.trim().toLowerCase(),
        planCode: String(data.planCode || selectedSignupPlan),
        months: Number(data.months || (selectedSignupPlan === "annual" ? 12 : selectedSignupPlan === "semiannual" ? 6 : 1)),
      };
      localStorage.setItem(PENDING_PAYMENT_KEY, JSON.stringify(pending));
      setSavedPendingPayment(pending);
    } catch (err) {
      setSignupError(err instanceof Error ? err.message : "Não foi possível conectar ao servidor.");
    } finally {
      setSignupLoading(false);
    }
  };

  const copyPixCode = async () => {
    if (!signupResult) return;
    try {
      await navigator.clipboard.writeText(signupResult.pixCopyPaste);
      setSignupCopied(true);
    } catch {
      setSignupError("Não foi possível copiar automaticamente. Selecione e copie o código Pix.");
    }
  };


  if (mode === "empresa" && pendingPayment) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background px-4 py-6">
        <div className="mfb-in w-full max-w-md rounded-2xl bg-surface ring-1 ring-border p-6 sm:p-8">
          <img src="/mobflow-logo.svg" alt="MobFlow" className="mx-auto mb-6 block h-auto w-full max-w-[240px] object-contain" />
          <div className="text-center">
            <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-secondary text-primary"><CheckCircle2 className="h-7 w-7" /></div>
            <h1 className="mt-4 font-display text-xl tracking-[.08em] text-heading">PAGAMENTO PENDENTE</h1>
            <p className="mt-2 text-sm text-muted-foreground">A conta <strong>{pendingPayment.username}</strong> aguarda a confirmação do Pix para liberar o acesso.</p>
            <p className="mt-3 text-lg font-bold text-foreground">{pendingPayment.amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</p>
          </div>
          <div className="mt-5 rounded-xl border border-border bg-background p-4 text-center">
            <p className="mb-3 text-sm font-semibold">Pague com Pix para {pendingPayment.pixRecipientName}</p>
            <img src={pendingPayment.pixQrCode} alt="QR Code Pix da mensalidade" className="mx-auto h-56 w-56 max-w-full rounded-lg bg-white p-2" />
            <label className="mt-3 block text-left text-xs font-semibold text-muted-foreground">Pix copia e cola</label>
            <textarea readOnly value={pendingPayment.pixCopyPaste} rows={4} className="field mt-1 w-full resize-y text-xs text-foreground" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(pendingPayment.pixCopyPaste); setSignupCopied(true); } catch { setSignupError("Selecione e copie o código Pix manualmente."); } }} className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3 font-bold text-primary-foreground hover:bg-primary/85"><Copy className="h-4 w-4" /> {signupCopied ? "Código Pix copiado" : "Copiar código Pix"}</button>
          </div>
          <p className="mt-4 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">Depois de pagar, aguarde a confirmação manual do administrador. Não é necessário criar outra conta.</p>
          {signupError && <p className="mt-3 text-sm text-destructive">{signupError}</p>}
          <button type="button" onClick={() => { setPendingPayment(null); setPassword(""); setError(""); setSignupCopied(false); }} className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl border border-border py-3 font-semibold text-muted-foreground hover:bg-accent"><ArrowLeft className="h-4 w-4" /> Voltar ao login</button>
        </div>
      </div>
    );
  }

  if (mode === "empresa" && showSignup && signupResult) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background px-4 py-6">
        <div className="mfb-in w-full max-w-md rounded-2xl bg-surface ring-1 ring-border p-6 sm:p-8">
          <img src="/mobflow-logo.svg" alt="MobFlow" className="mx-auto mb-6 block h-auto w-full max-w-[240px] object-contain" />
          <div className="text-center">
            <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-secondary text-primary"><CheckCircle2 className="h-7 w-7" /></div>
            <h1 className="mt-4 font-display text-xl tracking-[.08em] text-heading">CADASTRO RECEBIDO</h1>
            <p className="mt-2 text-sm text-muted-foreground">Usuário gerente: <strong>{signupResult.username}</strong></p>
            <p className="mt-3 text-sm text-muted-foreground">Plano {signupResult.planCode === "annual" ? "anual" : signupResult.planCode === "semiannual" ? "semestral" : "mensal"} · {signupResult.months} {signupResult.months === 1 ? "mês" : "meses"}: <strong className="text-foreground">{signupResult.amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</strong></p>
          </div>
          <div className="mt-5 rounded-xl border border-border bg-background p-4 text-center">
            <p className="mb-3 text-sm font-semibold">Pague com Pix para {signupResult.pixRecipientName}</p>
            <img src={signupResult.pixQrCode} alt="QR Code Pix da mensalidade" className="mx-auto h-56 w-56 max-w-full rounded-lg bg-white p-2" />
            <label className="mt-3 block text-left text-xs font-semibold text-muted-foreground">Pix copia e cola</label>
            <textarea readOnly value={signupResult.pixCopyPaste} rows={4} className="field mt-1 w-full resize-y text-xs text-foreground" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" onClick={copyPixCode} className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3 font-bold text-primary-foreground hover:bg-primary/85">
              <Copy className="h-4 w-4" /> {signupCopied ? "Código Pix copiado" : "Copiar código Pix"}
            </button>
          </div>
          <div className="mt-4 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">
            Seu acesso ficará pendente até o administrador confirmar o recebimento do Pix. Guarde o usuário e a senha cadastrados.
          </div>
          {signupError && <p className="mt-3 text-sm text-destructive">{signupError}</p>}
          <button type="button" onClick={() => { setShowSignup(false); setSignupResult(null); setSignupCopied(false); setUsername(signupResult.username); setCnpj(formatCnpj(signupForm.cnpj)); setSignupForm({ companyName: "", username: "", password: "", cnpj: "", email: "", phone: "" }); }} className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl border border-border py-3 font-semibold text-muted-foreground hover:bg-accent">
            <ArrowLeft className="h-4 w-4" /> Voltar ao login
          </button>
        </div>
      </div>
    );
  }

  if (mode === "empresa" && showSignup) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background px-4 py-6">
        <div className="mfb-in w-full max-w-md rounded-2xl bg-surface ring-1 ring-border p-6 sm:p-8">
          <img src="/mobflow-logo.svg" alt="MobFlow" className="mx-auto mb-6 block h-auto w-full max-w-[240px] object-contain" />
          <button type="button" onClick={() => { setShowSignup(false); setSignupError(""); }} className="mb-4 inline-flex items-center gap-2 text-sm font-semibold text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /> Voltar ao login</button>
          <h1 className="font-display text-xl tracking-[.08em] text-heading">CRIAR CONTA</h1>
          <p className="mt-1 text-sm text-muted-foreground">Preencha os dados da empresa para gerar a cobrança Pix.</p>
          <div className="mt-4 rounded-xl border border-border bg-background p-4">
            <p className="text-xs font-semibold uppercase tracking-[.12em] text-primary">Escolha seu plano</p>
            <div className="mt-3 grid gap-2">
              {([
                { code: "monthly" as const, title: "Mensal", months: 1, price: signupPrices?.monthly ?? null },
                { code: "semiannual" as const, title: "Semestral", months: 6, price: signupPrices?.semiannual ?? null },
                { code: "annual" as const, title: "Anual", months: 12, price: signupPrices?.annual ?? null },
              ]).map((plan) => {
                const reference = signupPrices ? signupPrices.monthly * plan.months : 0;
                const savings = plan.price !== null ? reference - plan.price : 0;
                const savingsPercent = reference > 0 && savings > 0 ? (savings / reference) * 100 : 0;
                const available = plan.price !== null;
                const selected = selectedSignupPlan === plan.code;
                return (
                  <button key={plan.code} type="button" disabled={!available || signupLoading}
                    onClick={() => setSelectedSignupPlan(plan.code)}
                    aria-pressed={selected}
                    className={`w-full rounded-xl border p-3 text-left transition ${selected ? "border-primary bg-primary/10 ring-1 ring-primary/30" : "border-border bg-surface hover:bg-accent"} ${!available ? "cursor-not-allowed opacity-50" : ""}`}>
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-bold text-foreground">{plan.title}</span>
                      <span className="text-xs text-muted-foreground">{plan.months} {plan.months === 1 ? "mês" : "meses"}</span>
                    </div>
                    <div className="mt-1 text-xl font-black text-foreground">{plan.price === null ? "Preço não configurado" : plan.price.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</div>
                    {available && <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span>{(plan.price / plan.months).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} por mês</span>
                      {savingsPercent > 0 && <span className="font-semibold text-primary">Economize {savings.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} · {savingsPercent.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%</span>}
                    </div>}
                    {!available && <p className="mt-1 text-xs text-muted-foreground">Aguarde a configuração deste plano pelo administrador.</p>}
                  </button>
                );
              })}
            </div>
            <p className="mt-3 text-xs leading-5 text-muted-foreground">O Pix será gerado pelo valor total do período escolhido. O acesso é liberado após a confirmação do administrador.</p>
          </div>
          <form onSubmit={submitSignup} className="mt-5 space-y-3" autoComplete="off">
            <div><label className="label-mono mb-1 block">Nome da empresa</label><input required minLength={2} maxLength={120} value={signupForm.companyName} onChange={(e) => setSignupForm({ ...signupForm, companyName: e.target.value })} className="field w-full text-foreground" placeholder="Nome da empresa" /></div>
            <div><label className="label-mono mb-1 block">Usuário do gerente</label><input required minLength={3} maxLength={40} pattern="[A-Za-z0-9._-]+" value={signupForm.username} onChange={(e) => setSignupForm({ ...signupForm, username: e.target.value.toUpperCase() })} className="field w-full text-foreground" placeholder="Ex.: MERCADO01" /></div>
            <div><label className="label-mono mb-1 block">Senha (mínimo 8 caracteres)</label><input required minLength={8} maxLength={128} type="password" autoComplete="new-password" value={signupForm.password} onChange={(e) => setSignupForm({ ...signupForm, password: e.target.value })} className="field w-full text-foreground" placeholder="Crie uma senha" /></div>
            <div><label className="label-mono mb-1 block">CNPJ</label><input required inputMode="numeric" value={signupForm.cnpj} onChange={(e) => setSignupForm({ ...signupForm, cnpj: formatCnpj(e.target.value) })} className="field w-full text-foreground" placeholder="00.000.000/0000-00" /></div>
            <div><label className="label-mono mb-1 block">E-mail</label><input required type="email" maxLength={254} autoComplete="email" value={signupForm.email} onChange={(e) => setSignupForm({ ...signupForm, email: e.target.value })} className="field w-full text-foreground" placeholder="email@empresa.com" /></div>
            <div><label className="label-mono mb-1 block">Telefone com DDD</label><input required type="tel" inputMode="tel" value={signupForm.phone} onChange={(e) => setSignupForm({ ...signupForm, phone: e.target.value })} className="field w-full text-foreground" placeholder="(15) 99999-9999" /></div>
            {signupError && <div className="rounded-lg bg-destructive/10 ring-1 ring-destructive/30 px-3 py-2 text-center text-sm text-destructive">{signupError}</div>}
            <button type="submit" disabled={signupLoading} className="w-full rounded-xl bg-primary py-3.5 font-bold text-primary-foreground hover:bg-primary/85 disabled:opacity-50">{signupLoading ? "Criando cadastro..." : "Criar conta e gerar Pix"}</button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="grid min-h-[100dvh] place-items-center bg-background px-4 py-8 text-foreground md:px-8 md:py-10">
      <style>{`input.field, input.field[type="password"], input.field[type="text"] { background-color: #fff !important; color: #0f172a !important; -webkit-text-fill-color: #0f172a !important; color-scheme: light; } input.field:-webkit-autofill, input.field:-webkit-autofill:hover, input.field:-webkit-autofill:focus, input.field:-webkit-autofill:active { -webkit-text-fill-color: #0f172a !important; -webkit-box-shadow: 0 0 0 1000px #fff inset !important; box-shadow: 0 0 0 1000px #fff inset !important; background-color: #fff !important; caret-color: #0f172a !important; color-scheme: light; } @keyframes mobflowLoginReveal { 0% { opacity: 0; transform: translateX(26px) scale(.975); filter: blur(7px); } 65% { opacity: 1; filter: blur(0); } 100% { opacity: 1; transform: translateX(0) scale(1); filter: blur(0); } } @media (prefers-reduced-motion: reduce) { .mobflow-login-reveal { animation: none !important; } }`}</style>
      <div className={`mobflow-login-reveal relative w-full rounded-2xl border border-border bg-surface p-6 text-foreground shadow-xl shadow-black/10 sm:p-8 ${mode === "empresa" ? "max-w-xl lg:max-w-3xl lg:p-12" : "max-w-xl lg:max-w-2xl lg:p-12"}`} style={{ animation: "mobflowLoginReveal 850ms cubic-bezier(0.22, 1, 0.36, 1) both" }}>
        {mode === "empresa" && showLocationNotice && (
          <div role="status" aria-live="polite" className="absolute left-3 right-3 top-3 z-20 mx-auto max-w-2xl rounded-xl border border-primary/20 bg-background/95 px-4 py-3 text-center text-sm text-foreground shadow-lg backdrop-blur-sm sm:left-5 sm:right-5">
            <span className="font-semibold">Mais segurança para sua empresa.</span>{" "}
            Se permitir, aguardaremos alguns segundos para confirmar uma posição GPS precisa. A localização é opcional e você pode recusar e continuar normalmente.
          </div>
        )}
        {mode === "pdv" && !onClose && (
          <button type="button" onClick={() => setShowAccountLogoutConfirm(true)} className="absolute right-4 top-4 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-200 hover:text-slate-900" aria-label="Sair da conta" title="Sair da conta">
            <LogOut className="h-4 w-4" /><span>Sair da conta</span>
          </button>
        )}
        {mode === "pdv" && onClose && <button type="button" onClick={onClose} aria-label="Fechar login do PDV" title="Fechar" className="absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900"><span aria-hidden="true" className="text-2xl leading-none">×</span></button>}
        {showAccountLogoutConfirm && mode === "pdv" && !onClose && (
          <div className="fixed inset-0 z-[120] grid place-items-center bg-black/45 p-4 backdrop-blur-sm" onClick={() => setShowAccountLogoutConfirm(false)}>
            <div className="w-full max-w-sm rounded-2xl bg-popover p-6 text-center shadow-2xl ring-1 ring-border" onClick={(e) => e.stopPropagation()}>
              <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-secondary text-foreground ring-1 ring-border"><LogOut className="h-6 w-6" /></div>
              <h2 className="mt-3 font-display text-2xl tracking-[.08em] text-heading">SAIR DA CONTA?</h2>
              <p className="mt-2 text-sm text-muted-foreground">Você voltará ao login da empresa. Os dados salvos não serão apagados.</p>
              <div className="mt-5 grid grid-cols-2 gap-2">
                <button type="button" onClick={() => setShowAccountLogoutConfirm(false)} className="rounded-xl bg-secondary py-3 font-semibold text-secondary-foreground ring-1 ring-border hover:bg-accent">Cancelar</button>
                <button type="button" onClick={logoutAccount} className="rounded-xl bg-red-600 py-3 font-bold text-white hover:bg-red-700">Sair da conta</button>
              </div>
            </div>
          </div>
        )}
        <div className={`mx-auto w-full rounded-xl bg-white px-3 py-2.5 text-center ${mode === "empresa" ? "max-w-[360px] lg:max-w-[520px]" : "max-w-[360px] lg:max-w-[480px]"}`}>
          <img src="/mobflow-logo.svg" alt="MobFlow — PDV e estoque" className={`mx-auto block h-auto w-full object-contain ${mode === "empresa" ? "max-w-[320px] lg:max-w-[480px]" : "max-w-[320px] lg:max-w-[440px]"}`} />
        </div>

        {mode === "pdv" && (
          <div className="mt-6 text-center">
            {companySettings.companyLogo ? (
              <img src={companySettings.companyLogo} alt={companySettings.companyName || "Logo da empresa"} className="mx-auto h-24 w-24 rounded-full border border-border bg-background object-contain p-1 shadow-sm" />
            ) : (
              <div className="mx-auto grid h-24 w-24 place-items-center rounded-full border border-border bg-secondary font-display text-3xl text-primary">
                {(companySettings.companyName || "M").trim().charAt(0).toUpperCase()}
              </div>
            )}
            <h2 className="mt-4 font-display text-2xl lg:text-3xl tracking-[.06em] text-slate-900">{companySettings.companyName || "Sua empresa"}</h2>
            <p className="mt-1 text-sm lg:text-base text-slate-500">Acesso de usuário</p>
          </div>
        )}

        <div className="mt-8 text-center">
          <h1 className={`font-display tracking-[.1em] text-heading ${mode === "empresa" ? "text-2xl lg:text-4xl" : "text-2xl lg:text-4xl"}`}>{mode === "pdv" ? "LOGIN DO USUÁRIO" : "LOGIN DA EMPRESA"}</h1>
          <p className={`mt-1 text-muted-foreground ${mode === "empresa" ? "text-base lg:text-lg" : "text-base lg:text-lg"}`}>{mode === "pdv" ? "Informe seu usuário e senha para continuar." : "Informe os dados da empresa para entrar."}</p>
        </div>

        <form onSubmit={submit} className={`mt-5 space-y-4 ${mode === "empresa" ? "lg:mt-8 lg:space-y-5" : ""}`} autoComplete="on">
          <div>
            <label className="label-mono mb-1.5 block !text-muted-foreground">Usuário</label>
            <input value={username} onChange={(e) => { setUsername(e.target.value); setLockoutRemaining(0); }} onBlur={checkExistingLockout} autoComplete="username" name={mode === "pdv" ? "operator-login-field" : "company-login"} placeholder="Nome de usuário" className="field w-full border border-border bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-primary lg:py-3.5 lg:text-base" autoFocus />
          </div>

          <div>
            <label className="label-mono block mb-1.5 !text-slate-600">Senha</label>
            <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete={mode === "pdv" ? "new-password" : "current-password"} name={mode === "pdv" ? "operator-password-field" : "company-password"} placeholder="Senha" className="field w-full !border-slate-300 !bg-white !text-slate-900 placeholder:!text-slate-400 focus:!border-primary lg:py-3.5 lg:text-base" />
          </div>

          {captchaRequired && (
            <div className="rounded-xl border border-border bg-background p-3">
              <p className="mb-2 text-sm font-medium text-foreground">Verificação adicional de segurança</p>
              <div ref={captchaContainerRef} className="flex min-h-[65px] justify-center" />
              {!captchaToken && <p className="mt-1 text-center text-xs text-muted-foreground">Conclua a verificação para liberar o acesso.</p>}
            </div>
          )}

          {error && <div className="rounded-lg bg-destructive/10 ring-1 ring-destructive/30 px-3 py-2 text-center text-sm text-destructive">{error}</div>}
          {lockoutRemaining > 0 && <p className="text-center text-xs font-medium text-destructive">Nova tentativa liberada em {`${String(Math.floor(lockoutRemaining / 60)).padStart(2, "0")}:${String(lockoutRemaining % 60).padStart(2, "0")}`}.</p>}

          {mode !== "pdv" && (
            <div>
              <label className="label-mono block mb-1.5">CNPJ</label>
              <input value={cnpj} onChange={(e) => setCnpj(formatCnpj(e.target.value))} inputMode="numeric" autoComplete="on" name="cnpj" placeholder="00.000.000/0000-00" className="field w-full border border-border bg-background text-foreground focus-visible:ring-2 focus-visible:ring-primary lg:py-3.5 lg:text-base" required />
            </div>
          )}

          <label className="flex cursor-pointer select-none items-center gap-2 text-sm lg:text-base text-muted-foreground">
            <input type="checkbox" checked={rememberLogin} onChange={(e) => {
              const checked = e.target.checked;
              setRememberLogin(checked);
              localStorage.setItem(REMEMBER_KEY, checked ? "1" : "0");
              if (!checked) {
                const companyUsername = localStorage.getItem("mobflow-saved-company-username") || (mode === "empresa" ? username.trim() : "");
                const operatorUsername = localStorage.getItem("mobflow-saved-operator-username") || (mode === "pdv" ? username.trim() : "");
                const savedCnpj = (mode === "pdv" ? localStorage.getItem("mobflow-company-cnpj") || "" : cnpj).replace(/\D/g, "");
                localStorage.removeItem("mobflow-saved-company-username");
                localStorage.removeItem("mobflow-saved-operator-username");
                if (window.mobflowDesktop?.clearLoginSecret && savedCnpj.length === 14) {
                  void Promise.all([
                    companyUsername ? window.mobflowDesktop.clearLoginSecret({ cnpj: savedCnpj, role: "manager", username: companyUsername }) : Promise.resolve(false),
                    operatorUsername ? window.mobflowDesktop.clearLoginSecret({ cnpj: savedCnpj, role: "pdv", username: operatorUsername }) : Promise.resolve(false),
                  ]);
                }
                setPassword("");
              }
            }} className="h-4 w-4 accent-primary" />
            <span>Salvar login</span>
          </label>

          <button type="submit" disabled={loading || lockoutRemaining > 0 || (captchaRequired && !captchaToken)} className="w-full rounded-xl bg-primary py-3.5 font-bold text-primary-foreground hover:bg-primary/85 transition-colors disabled:opacity-50">
            {loading ? "Validando..." : "Entrar"}
          </button>
          {mode === "empresa" && !onClose && (
            <>
              <button type="button" onClick={() => { setShowSignup(true); setSignupError(""); }} className="w-full rounded-xl border border-slate-300 bg-white py-3.5 lg:py-4 font-bold text-slate-700 transition-colors hover:bg-slate-50">
                Criar conta
              </button>
              <a href="/saiba-mais" className="inline-flex w-full items-center justify-center rounded-xl border border-primary/40 bg-primary/10 py-3.5 font-bold text-primary transition-colors hover:bg-primary/20">
                Saiba mais sobre o MobFlow
              </a>
            </>
          )}
          {mode === "pdv" && onClose && (
            <button type="button" onClick={onClose} className="w-full rounded-xl border border-slate-300 bg-white py-3 font-semibold text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900">
              Cancelar
            </button>
          )}
        </form>

        <p className="mt-6 text-center font-mono text-xs text-muted-foreground">Acesso restrito · informe as credenciais cadastradas</p>



      </div>
    </div>
  );
}

// Build trigger: validate queued desktop login lock fix (2026-12-03).

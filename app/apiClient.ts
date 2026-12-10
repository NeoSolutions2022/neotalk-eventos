export const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";

export type SessionUser = {
  id: string;
  name: string;
  email: string | null;
  whatsapp_phone?: string | null;
  role: "user" | "admin";
  csrf_token: string;
  onboarding_version: number;
  onboarding_step: number;
  onboarding_status: "pending" | "completed" | "skipped";
  password_set: boolean;
};

export class ApiError extends Error {
  constructor(public status: number, message: string, public retryAfterMs?: number) { super(message); }
}

let csrfToken = "";
const API_REQUEST_TIMEOUT_MS = 60000;

function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function setSession(user: SessionUser | null) {
  csrfToken = user?.csrf_token || "";
}

export async function apiRequest<T>(path: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const { timeoutMs = API_REQUEST_TIMEOUT_MS, ...init } = options;
  const method = (options.method || "GET").toUpperCase();
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken) headers.set("X-CSRF-Token", csrfToken);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abortFromCaller();
  else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(new DOMException("A API excedeu o tempo de resposta.", "TimeoutError")), timeoutMs);
  try {
    const response = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: "include", signal: controller.signal });
    if (!response.ok) {
      const payload = await response.json().catch((reason: unknown) => {
        controller.signal.throwIfAborted();
        if (!(reason instanceof SyntaxError)) throw reason;
        return {};
      });
      controller.signal.throwIfAborted();
      throw new ApiError(response.status, typeof payload?.detail === 'string' ? payload.detail : `Falha da API (${response.status})`, retryAfterMs(response.headers?.get("Retry-After")));
    }
    if (response.status === 204) return undefined as T;
    try {
      const payload = await response.json();
      controller.signal.throwIfAborted();
      return payload as T;
    } catch (reason) {
      controller.signal.throwIfAborted();
      if (reason instanceof SyntaxError) throw new ApiError(502, 'A API retornou uma resposta inválida.');
      throw reason;
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export async function loadSession(): Promise<SessionUser> {
  const user = await apiRequest<SessionUser>("/auth/me");
  setSession(user);
  return user;
}

export async function authenticate(kind: "login" | "register", data: Record<string, string>) {
  const user = await apiRequest<SessionUser>(`/auth/${kind}`, { method: "POST", body: JSON.stringify(data) });
  setSession(user);
  return user;
}

export async function consumeLeadAccess(code: string) {
  const user = await apiRequest<SessionUser>("/auth/lead-access/consume", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  setSession(user);
  return user;
}

export async function quickAccess(data: { name: string; whatsapp_phone?: string; source?: "platform" | "acesso" }) {
  const user = await apiRequest<SessionUser>("/auth/quick-access", { method: "POST", body: JSON.stringify(data) });
  setSession(user);
  return user;
}

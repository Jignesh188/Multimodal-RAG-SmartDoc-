import type { UserProfile } from "@/types";

const TOKEN_KEY = "smartdoc_token";
const USER_KEY = "smartdoc_user";

export function getApiUrl(): string {
  if (typeof window === "undefined") {
    return process.env.BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";
  }
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL.replace(/\/$/, "");
  }
  const { hostname, port } = window.location;
  if ((hostname === "localhost" || hostname === "127.0.0.1") && port === "3000") {
    return "http://127.0.0.1:8000";
  }
  return "";
}

function purgeLegacyLocalAuth(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch {
    // A blocked legacy storage area must not prevent session logout.
  }
}

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  purgeLegacyLocalAuth();
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getStoredUser(): UserProfile | null {
  if (typeof window === "undefined") return null;
  purgeLegacyLocalAuth();
  try {
    const raw = sessionStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) as UserProfile : null;
  } catch {
    return null;
  }
}

export function setAuth(token: string, user: UserProfile): void {
  if (typeof window === "undefined") return;
  purgeLegacyLocalAuth();
  try {
    sessionStorage.setItem(USER_KEY, JSON.stringify(user));
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    clearAuth();
    throw new Error("Enable browser session storage to sign in.");
  }
}

export function clearAuth(): void {
  if (typeof window === "undefined") return;
  purgeLegacyLocalAuth();
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
  } catch {
    // Storage may be disabled by browser privacy settings.
  }
}

export function passwordTooLong(password: string): boolean {
  return new TextEncoder().encode(password).length > 72;
}

export async function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers });
  if (token !== getToken()) throw new DOMException("Session changed", "AbortError");
  if ((res.status === 401 || res.status === 403) && token) {
    clearAuth();
    window.dispatchEvent(new Event("smartdoc-session-ended"));
  }
  return res;
}

export async function logoutSession(): Promise<boolean> {
  const token = getToken();
  clearAuth();
  if (!token) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${getApiUrl()}/api/v1/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      keepalive: true,
      signal: controller.signal,
    });
    return res.ok || res.status === 401;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

import { queryClient } from "./query-client";

export type AuthSession = {
  token: string;
  name: string;
  email: string;
  userId?: number;
  /** True when the session belongs to the shared public demo account. */
  demo?: boolean;
};

const AUTH_STORAGE_KEY = "crm-auth";
const AUTH_API_BASE_URL = process.env.NEXT_PUBLIC_AUTH_API_URL ?? "http://localhost:8080/api/auth";

/**
 * Local storage keys that hold data belonging to the signed-in user. Theme and
 * locale keys are deliberately excluded so they survive logout.
 */
export const USER_SCOPED_STORAGE_KEYS = [
  "crm-cache",
  "crm_session",
  "crm-notifications",
  "crm-avatar",
] as const;

export function isDemoSession(session: AuthSession | null = getAuthSession()): boolean {
  return Boolean(session?.demo);
}

/**
 * Turns an API error response into a message that is safe and readable to
 * show to a person. Understands the backend's error shapes:
 *   {"error": "message"}
 *   {"error": "Validation failed", "fields": {"name": "Name is required"}}
 * and falls back to the raw body only when it is not JSON, so users never see
 * a raw `{"error": ...}` blob in the UI.
 */
export async function apiErrorMessage(response: Response, fallback: string): Promise<string> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return fallback;
  }
  if (!text) return fallback;

  try {
    const parsed = JSON.parse(text) as { error?: unknown; fields?: Record<string, unknown> };
    const fieldMessages = parsed.fields
      ? Object.values(parsed.fields).filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
    if (fieldMessages.length > 0) return fieldMessages.join(", ");
    if (typeof parsed.error === "string" && parsed.error.length > 0) return parsed.error;
  } catch {
    // Not a JSON body — use it as-is below.
  }
  return text;
}

/**
 * Removes every piece of user-scoped client state: persisted React Query data,
 * the legacy session copy, notifications, avatar and any service-worker cached
 * responses (including old cached API payloads).
 */
export async function clearUserScopedState(): Promise<void> {
  if (typeof window === "undefined") return;

  for (const key of USER_SCOPED_STORAGE_KEYS) {
    window.localStorage.removeItem(key);
  }
  queryClient.clear();

  if (typeof caches !== "undefined") {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    } catch (error) {
      console.warn("Could not clear service worker caches", error);
    }
  }
}

/**
 * Starts a session for a freshly authenticated user after wiping any state
 * left behind by a previous account (login and logout both funnel through
 * here, so account switching can never show another user's data).
 */
export async function startSession(session: AuthSession): Promise<void> {
  await clearUserScopedState();
  setAuthSession(session);
}

/**
 * Full logout: clears the session token and all user-scoped client state.
 */
export async function endSession(): Promise<void> {
  clearAuthSession();
  await clearUserScopedState();
}

/** Ensures parallel 401 responses only trigger a single redirect to /login. */
let redirectingToLogin = false;

export async function authFetch(url: string, options: RequestInit = {}) {
  const session = getAuthSession();
  const headers = new Headers(options.headers || {});

  if (session?.token) {
    headers.set("Authorization", `Bearer ${session.token}`);
  }

  const response = await fetch(url, { ...options, headers });

  if (response.status === 401 && session?.token) {
    // The token expired or was revoked: drop the session exactly once and
    // return to the login screen (several parallel queries may 401 together).
    await endSession();
    if (
      typeof window !== "undefined" &&
      !redirectingToLogin &&
      !window.location.pathname.startsWith("/login")
    ) {
      redirectingToLogin = true;
      window.location.assign("/login");
    }
  }

  return response;
}

export function getAuthSession(): AuthSession | null {
  if (typeof window === "undefined") return null;

  const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as AuthSession;
  } catch {
    return null;
  }
}

export function setAuthSession(session: AuthSession) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
}

export function clearAuthSession() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(AUTH_STORAGE_KEY);
}

export function isAuthenticated() {
  return Boolean(getAuthSession()?.token);
}

export async function registerUser(payload: { name: string; email: string; password: string }) {
  const response = await fetch(`${AUTH_API_BASE_URL}/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(await apiErrorMessage(response, "Registration failed"));
  }

  return (await response.json()) as AuthSession;
}

export async function loginUser(payload: { email: string; password: string }) {
  const response = await fetch(`${AUTH_API_BASE_URL}/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(await apiErrorMessage(response, "Login failed"));
  }

  return (await response.json()) as AuthSession;
}

export async function googleLogin(idToken: string): Promise<AuthSession> {
  const response = await fetch(`${AUTH_API_BASE_URL}/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  if (!response.ok) {
    throw new Error(await apiErrorMessage(response, "Google login failed"));
  }
  return (await response.json()) as AuthSession;
}

/**
 * How long the public demo waits for the backend before giving up.
 *
 * <p>Long enough to ride out a cold start of the hosted backend (the Render
 * free plan spins down when idle), but bounded so the button can never spin
 * forever when the backend is unreachable.</p>
 */
const DEMO_REQUEST_TIMEOUT_MS = 45_000;

/**
 * Enters the public demo. The backend owns the demo account: it creates the
 * account and its sample dataset on first use and returns a normal session,
 * so no credentials are ever shipped in the frontend bundle.
 *
 * <p>The request is aborted after {@link DEMO_REQUEST_TIMEOUT_MS} and any
 * transport failure is turned into a readable message, so the button's
 * loading state always settles — a dead or cold backend shows an error the
 * visitor can retry instead of an endless spinner.</p>
 */
export async function demoLogin(): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEMO_REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${AUTH_API_BASE_URL}/demo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
  } catch {
    // Never surface a raw "Failed to fetch" to a visitor.
    throw new Error(
      controller.signal.aborted
        ? "The demo is taking longer than expected to start. Please try again."
        : "Could not reach the demo server. Please try again in a moment."
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(await apiErrorMessage(response, "Demo login failed"));
  }

  const session = (await response.json()) as AuthSession;
  await startSession(session);
}

/**
 * Restores the demo to its pristine seeded dataset. Only the demo session
 * itself may call this; a real account receives a 403 from the backend.
 */
export async function resetDemo(): Promise<void> {
  const response = await authFetch(`${AUTH_API_BASE_URL}/demo/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });

  if (!response.ok) {
    throw new Error(await apiErrorMessage(response, "Could not reset the demo"));
  }

  const session = (await response.json()) as AuthSession;
  await startSession(session);
}

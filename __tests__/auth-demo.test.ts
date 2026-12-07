/**
 * @jest-environment jsdom
 */
import { apiErrorMessage, demoLogin, resetDemo, getAuthSession, setAuthSession } from "@/lib/auth";
import { queryClient } from "@/lib/query-client";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => body,
  } as unknown as Response;
}

describe("apiErrorMessage", () => {
  test("extracts the error field from a backend error body", async () => {
    const response = jsonResponse({ error: "Invalid email or password" }, 401);
    await expect(apiErrorMessage(response, "fallback")).resolves.toBe("Invalid email or password");
  });

  test("joins validation field messages", async () => {
    const response = jsonResponse(
      { error: "Validation failed", fields: { name: "Name is required", email: "Email should be valid" } },
      400
    );
    await expect(apiErrorMessage(response, "fallback")).resolves.toBe(
      "Name is required, Email should be valid"
    );
  });

  test("falls back to the raw body when it is not JSON", async () => {
    const response = jsonResponse("<html>Bad Gateway</html>", 502);
    await expect(apiErrorMessage(response, "fallback")).resolves.toBe("<html>Bad Gateway</html>");
  });

  test("uses the fallback for an empty body", async () => {
    const response = jsonResponse("", 500);
    await expect(apiErrorMessage(response, "Something went wrong")).resolves.toBe("Something went wrong");
  });
});

describe("demo session", () => {
  beforeEach(() => {
    window.localStorage.clear();
    queryClient.clear();
    jest.restoreAllMocks();
  });

  test("demoLogin requests a session from the backend and stores it", async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({ token: "demo-token", name: "Demo User", email: "demo@example.com", demo: true })
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await demoLogin();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toContain("/api/auth/demo");
    expect(options.method).toBe("POST");

    // No credentials are ever sent — the backend owns the demo account.
    expect(JSON.parse(options.body)).toEqual({});

    const session = getAuthSession();
    expect(session?.token).toBe("demo-token");
    expect(session?.demo).toBe(true);
    expect(session?.email).toBe("demo@example.com");
  });

  test("demoLogin surfaces the backend error message on failure", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      jsonResponse({ error: "Authentication failed" }, 401)
    ) as unknown as typeof fetch;

    await expect(demoLogin()).rejects.toThrow("Authentication failed");
    expect(getAuthSession()).toBeNull();
  });

  test("demoLogin reports a friendly error when the backend cannot be reached", async () => {
    // Simulates a dead/hostile network: fetch rejects instead of answering.
    global.fetch = jest.fn().mockRejectedValue(new TypeError("Failed to fetch")) as unknown as typeof fetch;

    await expect(demoLogin()).rejects.toThrow("Could not reach the demo server");
    expect(getAuthSession()).toBeNull();
  });

  test("demoLogin aborts a request that never answers so the spinner stops", async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = jest.fn((_url: string, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          // A backend that accepts the connection but never responds.
          options.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError"))
          );
        })
      );
      global.fetch = fetchMock as unknown as typeof fetch;

      const pending = demoLogin();
      const assertion = expect(pending).rejects.toThrow("taking longer than expected");

      // Reach past DEMO_REQUEST_TIMEOUT_MS so the abort fires.
      await jest.advanceTimersByTimeAsync(45_000);
      await assertion;

      // The request must carry an abort signal at all times.
      expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
      expect(getAuthSession()).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("resetDemo sends the bearer token and stores the fresh session", async () => {
    setAuthSession({ token: "demo-token", name: "Demo User", email: "demo@example.com", demo: true });
    const fetchMock = jest.fn().mockResolvedValue(
      jsonResponse({ token: "fresh-token", name: "Demo User", email: "demo@example.com", demo: true })
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await resetDemo();

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toContain("/api/auth/demo/reset");
    expect(options.method).toBe("POST");
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer demo-token");
    expect(getAuthSession()?.token).toBe("fresh-token");
  });
});

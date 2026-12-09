// cinatra#5169 — the host Google request helper takes an optional abort signal,
// so a caller that limits its own work in time can cancel the host's request.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_id: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => {},
  deleteConnectorConfig: () => {},
}));

const { getNangoConnection } = vi.hoisted(() => ({
  getNangoConnection: vi.fn(),
}));
vi.mock("@/lib/nango-system", () => ({
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS: { googleOAuth: "google-oauth" },
  ensureNangoIntegration: vi.fn(),
  getNangoConnection,
  getNangoOAuthCallbackUrl: vi.fn(),
  getNangoSystem: vi.fn(),
  getPrimarySavedNangoConnection: () => ({
    providerConfigKey: "google-oauth",
    connectionId: "synthetic-connection",
    email: "synthetic@example.test",
  }),
}));

import { googleApiFetch } from "@cinatra-ai/google-oauth-connection";

const originalFetch = globalThis.fetch;

describe("googleApiFetch abort signal (cinatra#5169)", () => {
  beforeEach(() => {
    getNangoConnection.mockReset();
    getNangoConnection.mockResolvedValue({
      credentials: { type: "OAUTH2", access_token: "SYNTHETIC_TOKEN" },
    });
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // red-first-pin: googleApiFetch without a signal sends the same request as before
  it("googleApiFetch without a signal sends the same request as before", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: 1 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await googleApiFetch({ url: "https://example.test/x" });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeUndefined();
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
  });

  it("googleApiFetch hands the caller's signal to the underlying request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: 1 })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    await googleApiFetch(
      { url: "https://example.test/x" },
      { signal: controller.signal },
    );
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBe(controller.signal);
  });

  it("googleApiFetch rejects when the signal aborts while the request is in flight", async () => {
    globalThis.fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = googleApiFetch(
      { url: "https://example.test/x" },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
  });

  it("googleApiFetch rejects when the signal aborts while the response body is being read", async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => {
        controller.abort(new Error("gave up reading"));
        throw controller.signal.reason;
      },
    })) as unknown as typeof fetch;
    await expect(
      googleApiFetch({ url: "https://example.test/x" }, { signal: controller.signal }),
    ).rejects.toThrow("gave up reading");
  });

  it("googleApiFetch with an already aborted signal starts no token refresh and no request", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const controller = new AbortController();
    controller.abort(new Error("already gone"));
    await expect(
      googleApiFetch({ url: "https://example.test/x" }, { signal: controller.signal }),
    ).rejects.toThrow("already gone");
    expect(getNangoConnection).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

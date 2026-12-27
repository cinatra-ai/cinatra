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
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS: { googleOAuth: "oauth" },
  ensureNangoIntegration: vi.fn(),
  getNangoConnection,
  getNangoOAuthCallbackUrl: vi.fn(),
  getNangoSystem: vi.fn(),
  getPrimarySavedNangoConnection: () => ({
    providerConfigKey: "oauth",
    connectionId: "synthetic-connection",
    email: "synthetic@example.test",
  }),
}));

import { googleApiFetch } from "@cinatra-ai/google-oauth-connection";

const originalFetch = globalThis.fetch;
const input = { url: "https://example.test/items" };
const fetchMock = vi.fn<typeof fetch>();

describe("googleApiFetch error status", () => {
  beforeEach(() => {
    getNangoConnection.mockReset().mockResolvedValue({
      credentials: { type: "OAUTH2", access_token: "SYNTHETIC_TOKEN" },
    });
    globalThis.fetch = fetchMock.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each([400, 403, 409, 503])("keeps the message and status for HTTP %i", async (status) => {
    const message = "Request refused.";
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message } }, { status }));

    const error = await googleApiFetch(input).catch((reason: unknown) => reason);
    if (!(error instanceof Error)) throw new Error("Expected an error.");
    expect(error).toMatchObject({ message, status });
    expect(Object.keys(error)).toEqual(["status"]);
  });

  it("keeps the status with the fallback message for a non-JSON response", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Unavailable", { status: 502 }));

    await expect(googleApiFetch(input)).rejects.toMatchObject({
      message: "Google API request failed.",
      status: 502,
    });
  });

  // red-first-pin: passes through the fetch error without adding a status
  it("passes through the fetch error without adding a status", async () => {
    const error = new TypeError("Connection lost.");
    fetchMock.mockRejectedValueOnce(error);

    await expect(googleApiFetch(input)).rejects.toBe(error);
    expect(error).not.toHaveProperty("status");
  });

  // red-first-pin: fails without a status or a request when the token is missing
  it("fails without a status or a request when the token is missing", async () => {
    getNangoConnection.mockResolvedValueOnce(null);

    const pending = googleApiFetch(input);
    await expect(pending).rejects.toBeInstanceOf(Error);
    await expect(pending).rejects.not.toHaveProperty("status");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

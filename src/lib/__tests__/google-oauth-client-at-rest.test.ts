// The stored Google OAuth client at rest: the secret is sealed in its row, the
// connection reads it as before, and a disconnect removes the row. The real
// sealing code runs; the rows are in memory, written and read as
// `@/lib/database` does it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows } = vi.hoisted(() => ({ rows: new Map<string, string>() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", async () => {
  const { prepareSealedWrite, unsealSecretFields } = await import("@/lib/connector-config-secret-fields");
  const raw = (id: string) => (rows.has(id) ? JSON.parse(rows.get(id) as string) : null);
  return {
    readConnectorConfigFromDatabase: (id: string, fallback: unknown) =>
      rows.has(id) ? unsealSecretFields(id, raw(id)).value : fallback,
    writeConnectorConfigToDatabase: (id: string, value: unknown) =>
      void rows.set(id, JSON.stringify(prepareSealedWrite(id, value, raw(id)))),
    deleteConnectorConfig: (id: string) => void rows.delete(id),
  };
});
// No connection service: this test is about the stored row.
vi.mock("@/lib/nango-system", () => ({
  CINATRA_NANGO_PROVIDER_CONFIG_KEYS: { googleOAuth: "google-oauth" },
  getNangoSystem: () => null,
  getNangoOAuthCallbackUrl: () => "https://service.example.test/oauth/callback",
  ensureNangoIntegration: async () => null,
  getPrimarySavedNangoConnection: () => null,
  deleteNangoConnection: async () => {},
  clearNangoConnectionRecords: async () => {},
}));
vi.mock("@/lib/connection-identity-seam", () => ({ requireConnectionKeyOwner: async () => {}, revokeConnection: async () => {} }));

import { getGoogleOAuthSettings, saveGoogleOAuthSettings } from "@cinatra-ai/google-oauth-connection";
import { clearGoogleOAuthConnection } from "@cinatra-ai/google-oauth-connection/disconnect";

const CLIENT = { clientId: "id-1", clientSecret: "SYNTHETIC_CLIENT_SECRET" };

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
  rows.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the stored Google OAuth client", () => {
  // Breaks when the secret is not sealed on its way to the row.
  it("is saved with a sealed secret and read as it was typed", async () => {
    await saveGoogleOAuthSettings(CLIENT);

    expect(rows.get("google_oauth")).toContain("id-1");
    expect(rows.get("google_oauth")).not.toContain(CLIENT.clientSecret);
    expect(await getGoogleOAuthSettings()).toMatchObject(CLIENT);
  });

  // Breaks when a disconnect only blanks the row: a write without a secret keeps the sealed one.
  it("is gone after a disconnect", async () => {
    await saveGoogleOAuthSettings(CLIENT);

    await clearGoogleOAuthConnection();

    expect(rows.has("google_oauth")).toBe(false);
    const { clientId, clientSecret } = await getGoogleOAuthSettings();
    expect([clientId, clientSecret]).toEqual([undefined, undefined]);
  });
});

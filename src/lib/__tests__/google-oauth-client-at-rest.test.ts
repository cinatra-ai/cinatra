// The stored Google OAuth client at rest: the secret is sealed in its row, the
// connection reads it as before, and a disconnect removes the row.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows, compareAndSwap, afterRead, declared } = vi.hoisted(() => ({
  // What a connector of the image declares for the Google sign-in row: nothing, but for one case.
  declared: [] as string[],
  rows: new Map<string, string>(),
  compareAndSwap: vi.fn(),
  // Runs once after the next read of a row: another writer's change.
  afterRead: { run: undefined as (() => void) | undefined },
}));
const readRow = (key: string) => {
  const raw = rows.get(key) ?? null;
  const run = afterRead.run;
  afterRead.run = undefined;
  run?.();
  return raw;
};

vi.mock("server-only", () => ({}));
vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Invented connectors; the two settings of core below find no declaration, but for one case.
  GENERATED_SECRET_SETTINGS: { folio: ["ink"], quill: ["ink"], rack: ["slots[].code"], google_oauth: declared },
}));
vi.mock("@/lib/objects-dual-write", () => ({}));
vi.mock("@/lib/drizzle-store", () => ({}));
vi.mock("@/lib/postgres-schema-init", () => ({}));
vi.mock("@/lib/skill-lifecycle-store", () => ({}));
vi.mock("@/lib/skill-bundle-store", () => ({}));
vi.mock("@/lib/database-metadata", () => ({
  compareAndSwapMetadataValueInternal: compareAndSwap,
  readRawMetadataStringInternal: (key: string) => readRow(key),
  writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => {
    if (rows.has(key)) return false;
    rows.set(key, JSON.stringify(value));
    return true;
  },
  writeMetadataValueIfGuardTokenHeldInternal: vi.fn(),
  safeParseJson: JSON.parse,
  readMetadataValueInternal: (key: string, fallback: unknown) => {
    const raw = readRow(key);
    return raw === null ? fallback : JSON.parse(raw);
  },
  writeMetadataValueInternal: (key: string, value: unknown) => rows.set(key, JSON.stringify(value)),
  deleteMetadataValueInternal: (key: string) => rows.delete(key),
}));
// The test config replaces `@/lib/database` with a stub; load the real module by its path.
vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<typeof import("../database")>("../database");
  return {
    readConnectorConfigFromDatabase: db.readConnectorConfigFromDatabase,
    writeConnectorConfigToDatabase: vi.fn(db.writeConnectorConfigToDatabase),
    deleteConnectorConfig: db.deleteConnectorConfig,
  };
});
import { encryptSecret } from "@/lib/instance-secrets";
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
vi.mock("@/lib/connection-identity-seam", () => ({ requireConnectionKeyOwner: async () => {} }));

import { getGoogleOAuthSettings, saveGoogleOAuthSettings } from "@cinatra-ai/google-oauth-connection";
import { clearGoogleOAuthConnection } from "@cinatra-ai/google-oauth-connection/disconnect";

import { readConnectorConfigFromDatabase as read, writeConnectorConfigToDatabase as write } from "@/lib/database";
import { updateConnectorConfigInDatabase } from "@/lib/connector-config-update";
import { provisionConnectorServiceSecret } from "@/lib/dev-instance-provisioning/provision-connector-service-secret";

const CLIENT = { clientId: "id-1", clientSecret: "SYNTHETIC_CLIENT_SECRET" };

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
  rows.clear();
  globalThis.__cinatraConnectorConfigCache?.clear();
  vi.clearAllMocks();
  compareAndSwap.mockImplementation((key: string, next: string, expected: string) =>
    rows.get(key) === expected ? Boolean(rows.set(key, next)) : false,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("reads a plain stored value as it is, and the next save encrypts it even with the field blank", () => {
  const key = "connector_config:folio";
  const raw = '{ "ink": "black" }';
  for (const next of [{}, { ink: "" }]) {
    rows.set(key, raw);
    globalThis.__cinatraConnectorConfigCache?.clear();
    expect(read("folio", {})).toEqual({ ink: "black" });
    expect(read("folio", {})).toEqual({ ink: "black" });
    expect(compareAndSwap).not.toHaveBeenCalled();
    expect(rows.get(key)).toBe(raw);
    write("folio", next);
    expect(rows.get(key)).not.toContain("black");
    expect(JSON.parse(rows.get(key)!)).toMatchObject({ ink: { __enc: 1 } });
    expect(read("folio", {})).toEqual({ ink: "black" });
    compareAndSwap.mockClear();
  }
  // The other write road refuses a row with declared fields.
  const stored = rows.get(key);
  expect(() => updateConnectorConfigInDatabase("folio", () => ({ ink: "black" }))).toThrow("secret fields");
  expect(rows.get(key)).toBe(stored);
});

// red-first-expect: null removes the stored value
it("removes a stored value on null and keeps it on a blank or missing field", () => {
  const stored = () => JSON.parse(rows.get("connector_config:google_oauth")!);
  write("google_oauth", { clientId: "dummy-id", clientSecret: "dummy" });
  for (const next of [{}, { clientSecret: "" }, { clientSecret: undefined }]) {
    write("google_oauth", next);
    expect(stored().clientSecret.__enc).toBe(1);
  }
  write("google_oauth", { clientSecret: null });
  expect(stored(), "null removes the stored value").toEqual({});
});

it("does not bring back a value removed while a blank field was being saved", () => {
  const key = "connector_config:google_oauth";
  write(
    "google_oauth", { clientId: "dummy-id", clientSecret: "dummy" },
  );
  afterRead.run = () => rows.set(key, "{}");
  write("google_oauth", { clientId: "next-id", clientSecret: "" });
  expect(JSON.parse(rows.get(key)!)).toEqual({ clientId: "next-id", clientSecret: "" });
});

it("keeps the secret of a row that another writer created during a blank save", () => {
  const key = "connector_config:google_oauth";
  write("google_oauth", { clientSecret: "dummy" });
  const created = rows.get(key)!;
  rows.clear();
  afterRead.run = () => rows.set(key, created);
  write("google_oauth", { clientId: "next-id", clientSecret: "" });
  expect(JSON.parse(rows.get(key)!)).toEqual({ clientId: "next-id", clientSecret: JSON.parse(created).clientSecret });
});

it("refuses the save and leaves the row when it changes at each of five tries", () => {
  const key = "connector_config:google_oauth";
  write("google_oauth", { clientId: "dummy-id" });
  const before = rows.get(key);
  compareAndSwap.mockReturnValue(false);
  expect(() => write("google_oauth", { clientId: "next-id" })).toThrow("changed while it was being saved");
  expect(compareAndSwap).toHaveBeenCalledTimes(5);
  expect(rows.get(key)).toBe(before);
  expect(read("google_oauth", {})).toEqual({ clientId: "dummy-id" });
});

it("encrypts the Google sign-in secret when no connector of the image declares it, also on a save that names no field", async () => {
  const stored = () => rows.get("connector_config:google_oauth")!;
  await saveGoogleOAuthSettings(CLIENT);
  expect(JSON.parse(stored()).clientSecret.__enc).toBe(1);
  // A connector that is not in the image saves its row without naming a field.
  write("google_oauth", { ...CLIENT, clientSecret: "SYNTHETIC_NEXT_SECRET" });
  expect(JSON.parse(stored()).clientSecret.__enc).toBe(1);
  expect(stored()).not.toContain("SYNTHETIC");
  expect(JSON.stringify(globalThis.__cinatraConnectorConfigCache?.get("connector_config:google_oauth"))).not.toContain("SYNTHETIC");
  expect(read("google_oauth", {})).toEqual({ ...CLIENT, clientSecret: "SYNTHETIC_NEXT_SECRET" });
  expect(() => updateConnectorConfigInDatabase("google_oauth", () => CLIENT)).toThrow("secret fields");
});

// red-first-expect: core and the declaration add up
it("encrypts what core names and what a connector declares for the Google sign-in row", () => {
  declared.push("other");
  try {
    write("google_oauth", { clientId: "id-1", clientSecret: "SYNTHETIC_ONE", other: "SYNTHETIC_TWO" });
    expect(rows.get("connector_config:google_oauth"), "core and the declaration add up").not.toContain("SYNTHETIC");
    expect(read("google_oauth", {})).toEqual({ clientId: "id-1", clientSecret: "SYNTHETIC_ONE", other: "SYNTHETIC_TWO" });
  } finally {
    declared.length = 0;
  }
});

// red-first-expect: the entries of a list are encrypted
it("encrypts the entries of a list, and a blank save keeps their values", () => {
  const key = "connector_config:rack";
  write("rack", { slots: [{ id: "a", code: "black" }, { id: "b", code: "blue" }] });
  expect(rows.get(key), "the entries of a list are encrypted").not.toMatch(/black|blue/);
  write("rack", { slots: [{ id: "b", code: "" }, { id: "a" }] });
  expect(rows.get(key)).not.toMatch(/black|blue/);
  expect(read("rack", {})).toEqual({ slots: [{ id: "b", code: "blue" }, { id: "a", code: "black" }] });
});

// red-first-expect: provisioner names secretKey
it("seals the provisioned service secret with an empty image", () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  const input = { secretKey: "dummy" };
  provisionConnectorServiceSecret(input);
  expect(write, "provisioner names secretKey").toHaveBeenCalledWith(
    "nango", expect.objectContaining(input), { secretFields: ["secretKey"] },
  );
  expect(JSON.parse(rows.get("connector_config:nango")!).secretKey.__enc).toBe(1);
  expect(read("nango", {})).toMatchObject(input);
});

describe("the stored Google OAuth client", () => {
  // Breaks when the secret is not sealed on its way to the row.
  it("is saved with a sealed secret and read as it was typed", async () => {
    await saveGoogleOAuthSettings(CLIENT);

    expect(rows.get("connector_config:google_oauth")).toContain("id-1");
    expect(rows.get("connector_config:google_oauth")).not.toContain(CLIENT.clientSecret);
    expect(await getGoogleOAuthSettings()).toMatchObject(CLIENT);
  });

  // Breaks when a disconnect only blanks the row: a write without a secret keeps the sealed one.
  it("is gone after a disconnect", async () => {
    await saveGoogleOAuthSettings(CLIENT);

    await clearGoogleOAuthConnection();

    expect(rows.has("connector_config:google_oauth")).toBe(false);
    const { clientId, clientSecret } = await getGoogleOAuthSettings();
    expect([clientId, clientSecret]).toEqual([undefined, undefined]);
  });
});

// red-first-expect: plain read opens a sealed field
it("opens a stored field and keeps it across replacements, omissions and blanks", () => {
  const key = "connector_config:quill";
  const sealed = { __enc: 1, ...encryptSecret("dummy", key + ".ink") };
  rows.set(key, JSON.stringify({ ink: sealed }));
  expect(read("quill", {}), "plain read opens a sealed field").toEqual({ ink: "dummy" });
  expect(globalThis.__cinatraConnectorConfigCache?.get(key)?.value).toEqual({ ink: sealed });
  write("quill", { ink: "dummy2" });
  const replacement = JSON.parse(rows.get(key)!).ink;
  expect(replacement.__enc).toBe(1);
  for (const update of [{}, { ink: "" }]) {
    write("quill", update);
    expect(JSON.parse(rows.get(key)!).ink).toEqual(replacement);
    expect(read("quill", {})).toEqual({ ink: "dummy2" });
  }
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "abcdef0123456789".repeat(4));
  expect(read("quill", {})).toEqual({});
});

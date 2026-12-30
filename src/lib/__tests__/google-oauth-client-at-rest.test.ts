// The stored Google OAuth client at rest: the secret is sealed in its row, the
// connection reads it as before, and a disconnect removes the row.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows, compareAndSwap, afterRead } = vi.hoisted(() => ({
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
  // Invented connectors and the row of core's own Google sign-in; the connection service has no declaration.
  GENERATED_SECRET_SETTINGS: { folio: ["ink"], quill: ["ink"], rack: ["slots[].code"], google_oauth: ["clientSecret"] },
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

import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { getGoogleOAuthSettings, getGoogleOAuthStatus, saveGoogleOAuthSettings } from "@cinatra-ai/google-oauth-connection";
import { clearGoogleOAuthConnection } from "@cinatra-ai/google-oauth-connection/disconnect";

import { readConnectorConfigFromDatabase as read, writeConnectorConfigToDatabase as write } from "@/lib/database";
import { updateConnectorConfigInDatabase } from "@/lib/connector-config-update";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import "@/lib/register-google-oauth-provider";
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

it("asks the object of the caller once, and keeps the secret of the row that came in between", () => {
  const key = "connector_config:google_oauth";
  const sealed = (text: string) => ({ __enc: 1, ...encryptSecret(text, `${key}.clientSecret`) });
  const between = sealed("dummy2");
  rows.set(key, JSON.stringify({ clientId: "dummy-id", clientSecret: sealed("dummy") }));
  afterRead.run = () => rows.set(key, JSON.stringify({ clientId: "between-id", clientSecret: between }));
  let asked = 0;
  // Blank keeps the stored secret, null removes it.
  write("google_oauth", { clientId: "next-id", get clientSecret() { return (asked += 1) === 1 ? "" : null; } });
  expect(compareAndSwap).toHaveBeenCalledTimes(2);
  expect(asked).toBe(1);
  expect(JSON.parse(rows.get(key)!)).toEqual({ clientId: "next-id", clientSecret: between });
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

it("encrypts the Google sign-in secret, also on a save that names no field", async () => {
  const stored = () => rows.get("connector_config:google_oauth")!;
  await saveGoogleOAuthSettings(CLIENT);
  expect(JSON.parse(stored()).clientSecret.__enc).toBe(1);
  // A connector saves this row without naming a field.
  write("google_oauth", { ...CLIENT, clientSecret: "SYNTHETIC_NEXT_SECRET" });
  expect(JSON.parse(stored()).clientSecret.__enc).toBe(1);
  expect(stored()).not.toContain("SYNTHETIC");
  expect(JSON.stringify(globalThis.__cinatraConnectorConfigCache?.get("connector_config:google_oauth"))).not.toContain("SYNTHETIC");
  expect(read("google_oauth", {})).toEqual({ ...CLIENT, clientSecret: "SYNTHETIC_NEXT_SECRET" });
  expect(() => updateConnectorConfigInDatabase("google_oauth", () => CLIENT)).toThrow("secret fields");
});

// red-first-expect: kept in the cache
it("keeps a row in the cache only when its declared fields are encrypted, blank or missing", () => {
  const sealedInk = () => ({ __enc: 1, ...encryptSecret("black", "connector_config:folio.ink") });
  const sealedCode = () => ({ __enc: 1, ...encryptSecret("blue", 'connector_config_entry:["rack","slots","code"]') });
  const cases: Array<[id: string, row: unknown, kept: boolean]> = [
    ["folio", { ink: "black" }, false],
    ["folio", { ink: 7 }, false],
    ["folio", { ink: { ...sealedInk(), note: "black" } }, false],
    ["folio", { ink: sealedInk(), size: 1 }, true],
    ["folio", { ink: "", size: 1 }, true],
    ["folio", { size: 1 }, true],
    ["rack", { slots: [{ code: "blue" }] }, false],
    ["rack", { slots: [{ code: sealedCode() }, { code: "blue" }] }, false],
    ["rack", { slots: ["blue"] }, false],
    ["rack", { slots: "blue" }, false],
    ["rack", { slots: [{ code: sealedCode() }, { id: "a" }, { code: "" }, null] }, true],
    ["rack", { slots: null }, true],
    ["rack", { size: 1 }, true],
    ["other", { ink: "black" }, true],
    ...["folio", "rack"].flatMap((id) => [["black"], 7, "black", true].map((row): [string, unknown, boolean] => [id, row, false])),
    ["folio", null, true],
    ["other", "black", true],
  ];
  for (const [id, row, kept] of cases) {
    const key = `connector_config:${id}`;
    rows.set(key, JSON.stringify(row));
    globalThis.__cinatraConnectorConfigCache?.clear();
    const first = read(id, {});
    const cached = globalThis.__cinatraConnectorConfigCache?.get(key)?.value;
    expect(cached, `kept in the cache: ${id} ${Object.keys(row ?? {})}`).toEqual(kept ? row : undefined);
    expect(read(id, {})).toEqual(first);
    // A row that is not kept is read again.
    rows.set(key, JSON.stringify({ size: 2 }));
    expect(read(id, {})).toEqual(kept ? first : { size: 2 });
  }
});

it("refuses an encrypted value in settings that declare no secret field, on both write roads", () => {
  const key = "connector_config:other";
  const ink = { __enc: 1, ...encryptSecret("black", key + ".ink") };
  write("other", { ink: "old" });
  const before = rows.get(key);
  expect(() => write("other", { ink })).toThrow("connector_config:other.ink was not accepted");
  expect(() => updateConnectorConfigInDatabase("other", () => ({ ink }))).toThrow("connector_config:other.ink was not accepted");
  expect(rows.get(key)).toBe(before);
  expect(read("other", {})).toEqual({ ink: "old" });
  // A row that holds one already is not updated in place.
  const change = vi.fn(() => ({ size: 1 }));
  for (const stored of [{ ink }, { pages: [null, { ink }] }]) {
    rows.set(key, JSON.stringify(stored));
    expect(() => updateConnectorConfigInDatabase("other", change)).toThrow("secret fields");
    expect(change).not.toHaveBeenCalled();
    expect(rows.get(key)).toBe(JSON.stringify(stored));
  }
});

it("stores the entry that was judged when an object answers for itself what is written of it", () => {
  const entry = { id: "a", code: "black", toJSON: () => ({ id: "a", code: "blue" }) };
  write("rack", { slots: [entry] });
  expect(rows.get("connector_config:rack")).not.toMatch(/black|blue/);
  expect(read("rack", {})).toEqual({ slots: [{ id: "a", code: "blue" }] });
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
it("seals the provisioned service secret when no connector of the image declares it", () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  const input = { secretKey: "dummy" };
  provisionConnectorServiceSecret(input);
  expect(write, "provisioner names secretKey").toHaveBeenCalledWith(
    "nango", expect.objectContaining(input), { secretFields: ["secretKey"] },
  );
  expect(JSON.parse(rows.get("connector_config:nango")!).secretKey.__enc).toBe(1);
  expect(read("nango", {})).toMatchObject(input);
});

describe("what a save does with a secret", () => {
  type Part = { code?: string | null };
  const GIVEN: Array<[string, Part]> = [["given", { code: "next" }], ["left out", {}], ["blank", { code: "" }], ["null", { code: null }]];
  const field = (part: Part) => ("code" in part ? { ink: part.code } : {});
  const entries = (...ids: object[]) => (part: Part) => ({ slots: ids.map((entry, at) => (at === 0 ? { ...entry, ...part } : entry)) });
  it.each<[string, string, (part: Part) => object, boolean]>([
    ["a field", "folio", field, true],
    ["an entry with a unique id", "rack", entries({ id: "a" }, { id: "b" }), true],
    ["an entry with an empty id", "rack", entries({ id: "" }, { id: "b" }, {}), true],
    ["an entry with an id that another has too", "rack", entries({ id: "a" }, { id: "a" }), false],
    ["an entry with an empty id that another has too", "rack", entries({ id: "" }, { id: "" }), false],
    ["an entry without an id", "rack", entries({}, { id: "b" }), false],
  ])("%s", (_name, id, row, isSame) => {
    const key = `connector_config:${id}`;
    for (const [what, part] of GIVEN) {
      const none = what === "blank" ? { code: "" } : {};
      for (const removed of [false, true]) {
        rows.delete(key);
        write(id, row({ code: "old" }));
        // Another writer removes the secret after this save has read the row.
        if (removed) afterRead.run = () => rows.set(key, JSON.stringify(row({})));
        compareAndSwap.mockClear();
        write(id, row(part));
        expect(compareAndSwap).toHaveBeenCalledTimes(removed ? 2 : 1);
        const kept = isSame && !removed && (what === "left out" || what === "blank");
        const expected = row(what === "given" ? { code: "next" } : kept ? { code: "old" } : none);
        expect(read(id, {}), `when it is ${what}${removed ? " and removed meanwhile" : ""}`).toEqual(expected);
        expect(rows.get(key)).not.toMatch(/old|next/);
      }
    }
  });
});

// red-first-expect: keeps what is stored at the save
it("a blank provisioned secret keeps what is stored at the save", () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  const key = "connector_config:nango";
  const stored = (text: string) => ({ secretKey: { __enc: 1, ...encryptSecret(text, `${key}.secretKey`) }, serverUrl: "https://one.example" });
  const cases: Array<[object, object]> = [
    [stored("dummy-1"), { secretKey: "dummy-1" }],
    [stored("dummy-2"), { secretKey: "dummy-2" }],
    [{ serverUrl: "https://one.example" }, {}],
  ];
  for (const secretKey of [undefined, "", "  "]) {
    for (const [meanwhile, secret] of cases) {
      rows.set(key, JSON.stringify(stored("dummy-1")));
      globalThis.__cinatraConnectorConfigCache?.clear();
      afterRead.run = () => rows.set(key, JSON.stringify(meanwhile));
      const outcome = provisionConnectorServiceSecret({ secretKey, serverUrl: "https://two.example" });
      expect(read("nango", {}), "keeps what is stored at the save").toEqual({ ...secret, serverUrl: "https://two.example" });
      expect(outcome).toEqual({ written: true, secretKeyOnFile: "secretKey" in secret, serverUrl: "https://two.example" });
    }
  }
});

it("a provisioning that changes nothing does not write", () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  const settings = { secretKey: "dummy", serverUrl: "https://one.example" };
  expect(provisionConnectorServiceSecret(settings).written).toBe(true);
  const stored = rows.get("connector_config:nango");
  for (const input of [settings, { serverUrl: settings.serverUrl }, { secretKey: "" }, {}]) {
    expect(provisionConnectorServiceSecret(input)).toEqual({ written: false, secretKeyOnFile: true, serverUrl: settings.serverUrl });
    expect(rows.get("connector_config:nango")).toBe(stored);
  }
  expect(provisionConnectorServiceSecret({ secretKey: "dummy-next" }).written).toBe(true);
  expect(read("nango", {})).toMatchObject({ ...settings, secretKey: "dummy-next" });
});

describe("the stored Google OAuth client", () => {
  // Breaks when the secret is not sealed on its way to the row.
  it("is saved with a sealed secret and read as it was typed", async () => {
    await saveGoogleOAuthSettings(CLIENT);

    expect(rows.get("connector_config:google_oauth")).toContain("id-1");
    expect(rows.get("connector_config:google_oauth")).not.toContain(CLIENT.clientSecret);
    expect(await getGoogleOAuthSettings()).toMatchObject(CLIENT);
  });

  it("is not configured and no sign-in client while the stored secret is no text", async () => {
    const signIn = resolveCapabilityProviders(SIGN_IN_CLIENT_CAPABILITY).map(({ impl }) => impl as { readClient: () => Promise<unknown> });
    expect(signIn).toHaveLength(1);
    const answers = async (clientSecret: unknown) => {
      rows.set("connector_config:google_oauth", JSON.stringify({ clientId: "id-1", clientSecret }));
      globalThis.__cinatraConnectorConfigCache?.clear();
      const settings = await getGoogleOAuthSettings();
      return [settings.clientId, settings.clientSecret, (await getGoogleOAuthStatus()).status, await signIn[0].readClient()];
    };
    expect(await answers(CLIENT.clientSecret)).toEqual(["id-1", CLIENT.clientSecret, "connected", CLIENT]);
    for (const clientSecret of [7, true, {}, [CLIENT.clientSecret], { nested: CLIENT.clientSecret }]) {
      expect(await answers(clientSecret), JSON.stringify(clientSecret)).toEqual(["id-1", undefined, "incomplete", null]);
    }
  });

  it("a blank secret does not bring back one that was removed since it was read", async () => {
    await saveGoogleOAuthSettings(CLIENT);
    globalThis.__cinatraConnectorConfigCache?.clear();
    afterRead.run = () => rows.delete("connector_config:google_oauth");
    const saved = await saveGoogleOAuthSettings({ clientId: "id-2" });
    expect([saved.clientId, saved.clientSecret]).toEqual(["id-2", undefined]);
    expect(await getGoogleOAuthSettings()).toMatchObject({ clientId: "id-2", clientSecret: undefined });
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

// The saves of connector settings by the real functions of `database.ts`, over a stand-in for the
// table: what is stored, what a read answers, and a row that changes while a save runs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows, compareAndSwap, afterRead, declared } = vi.hoisted(() => ({
  rows: new Map<string, string>(),
  compareAndSwap: vi.fn(),
  // Runs once after the next read of a row: another writer's change.
  afterRead: { run: undefined as (() => void) | undefined },
  // Invented connectors.
  declared: { folio: ["ink"] } as Record<string, string[]>,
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
  GENERATED_SECRET_SETTINGS: declared,
}));
vi.mock("@/lib/objects-dual-write", () => ({}));
vi.mock("@/lib/drizzle-store", () => ({}));
vi.mock("@/lib/postgres-schema-init", () => ({}));
vi.mock("@/lib/skill-lifecycle-store", () => ({}));
vi.mock("@/lib/skill-bundle-store", () => ({}));
vi.mock("@/lib/database-metadata", () => {
  const safeParseJson = (raw: string, fallback: unknown) => {
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  return {
    safeParseJson,
    compareAndSwapMetadataValueInternal: compareAndSwap,
    readRawMetadataStringInternal: (key: string) => readRow(key),
    readMetadataValueInternal: (key: string, fallback: unknown) => {
      const raw = readRow(key);
      return raw === null ? fallback : safeParseJson(raw, fallback);
    },
    writeMetadataValueInternal: (key: string, value: unknown) => rows.set(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => {
      if (rows.has(key)) return false;
      rows.set(key, JSON.stringify(value));
      return true;
    },
    writeMetadataValueIfGuardTokenHeldInternal: vi.fn(),
  };
});
// The test config replaces `@/lib/database` with a stub; load the real module by its path.
vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<typeof import("../database")>("../database");
  return {
    readConnectorConfigFromDatabase: db.readConnectorConfigFromDatabase,
    writeConnectorConfigToDatabase: db.writeConnectorConfigToDatabase,
    deleteConnectorConfig: vi.fn(),
  };
});

import { deleteExtensionConnectorConfig, getExtensionConnectorConfig, setExtensionConnectorConfig } from "@cinatra-ai/sdk-extensions";
import { updateConnectorConfigInDatabase as update } from "@/lib/connector-config-update";
import { readConnectorConfigFromDatabase as read, writeConnectorConfigToDatabase as write } from "@/lib/database";
import { encryptSecret } from "@/lib/instance-secrets";
import "@/lib/register-extension-connector-config-store";

/** The form of a stored encrypted value. Its text is random, so a test asks its form and what it opens to. */
const SEALED = { __enc: 1, ciphertext: expect.any(String), iv: expect.any(String) };
const sealedInk = (id: string, text: string) => ({ __enc: 1, ...encryptSecret(text, `connector_config:${id}.ink`) });
const stored = (id: string): unknown => JSON.parse(rows.get(`connector_config:${id}`)!);
const cache = () => globalThis.__cinatraConnectorConfigCache;

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
  rows.clear();
  cache()?.clear();
  compareAndSwap.mockReset();
  compareAndSwap.mockImplementation((key: string, next: string, expected: string) =>
    rows.get(key) === expected ? Boolean(rows.set(key, next)) : false,
  );
});

afterEach(() => {
  afterRead.run = undefined;
  vi.unstubAllEnvs();
});

describe("a declared secret field", () => {
  const key = "connector_config:folio";

  // red-first-expect: stored encrypted
  it("is stored and kept in the cache encrypted, and a read opens it", () => {
    write("folio", { ink: "black", size: 1 });
    expect(stored("folio"), "stored encrypted").toEqual({ ink: SEALED, size: 1 });
    expect(cache()?.get(key)?.value).toEqual(stored("folio"));
    expect(read("folio", {})).toEqual({ ink: "black", size: 1 });
    cache()?.clear();
    expect(read("folio", {})).toEqual({ ink: "black", size: 1 });
  });

  it.each<[string, object, unknown, unknown]>([
    ["given", { ink: "red" }, "red", "red"],
    ["left out", {}, "black", undefined],
    ["blank", { ink: "" }, "black", ""],
    ["null", { ink: null }, undefined, undefined],
  ])("%s in a save, also when another writer removes the stored one meanwhile", (_what, given, ink, inkWhenRemoved) => {
    for (const isRemoved of [false, true]) {
      rows.clear();
      write("folio", { ink: "black", size: 1 });
      if (isRemoved) afterRead.run = () => rows.set(key, JSON.stringify({ size: 1 }));
      compareAndSwap.mockClear();
      write("folio", { ...given, size: 2 });
      expect(compareAndSwap).toHaveBeenCalledTimes(isRemoved ? 2 : 1);
      const expected = isRemoved ? inkWhenRemoved : ink;
      expect(read("folio", {})).toEqual({ ...(expected === undefined ? {} : { ink: expected }), size: 2 });
      expect(stored("folio")).toEqual({ ...(expected === undefined ? {} : { ink: expected && SEALED }), size: 2 });
    }
  });

  it("that is stored plain is encrypted by a save that leaves it out or blank", () => {
    for (const given of [{}, { ink: "" }]) {
      rows.set(key, JSON.stringify({ ink: "black" }));
      write("folio", given);
      expect(stored("folio")).toEqual({ ink: SEALED });
      expect(read("folio", {})).toEqual({ ink: "black" });
    }
  });

  it("is kept from a row that another writer created during a save that leaves it out", () => {
    const created = JSON.stringify({ ink: sealedInk("folio", "black") });
    afterRead.run = () => rows.set(key, created);
    write("folio", { size: 2 });
    expect(stored("folio")).toEqual({ ...JSON.parse(created), size: 2 });
  });

  it("that a change of the encryption key made unreadable stays as it is stored when what was read is saved", () => {
    write("folio", { ink: "black", size: 1 });
    const before = stored("folio") as object;
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "abcdef0123456789".repeat(4));
    expect(read("folio", {})).toEqual({ size: 1 });
    write("folio", { ...read("folio", {}), size: 2 });
    expect(stored("folio")).toEqual({ ...before, size: 2 });
  });

  it("cannot be saved without a usable encryption key, and row and answer stay", () => {
    write("folio", { ink: "black" });
    const before = rows.get(key);
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "too-short");
    expect(() => write("folio", { ink: "red" })).toThrow("CINATRA_ENCRYPTION_KEY");
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
    expect(rows.get(key)).toBe(before);
    expect(read("folio", {})).toEqual({ ink: "black" });
  });

  it("is not changed by the update in place, which refuses these settings", () => {
    write("folio", { ink: "black" });
    const before = rows.get(key);
    expect(() => update("folio", () => ({ ink: "red" }))).toThrow("secret fields");
    expect(rows.get(key)).toBe(before);
  });
});

it("asks the settings of a caller once, and stores what it judged", () => {
  write("folio", { toJSON: () => ({ ink: "black" }) });
  expect(stored("folio")).toEqual({ ink: SEALED });
  let asked = 0;
  // The first answer is blank, which keeps the stored value; null would remove it.
  afterRead.run = () => rows.set("connector_config:folio", JSON.stringify({ ink: sealedInk("folio", "green") }));
  write("folio", { get ink() { return (asked += 1) === 1 ? "" : null; } });
  expect(asked).toBe(1);
  expect(read("folio", {})).toEqual({ ink: "green" });
});

it("refuses settings that JSON cannot write, on both write roads, without what their error held", () => {
  const failing = { toJSON: () => { throw new Error("made-up-secret"); } };
  const cases: Array<[string, (settings: unknown) => void]> = [
    ["folio", (settings) => write("folio", settings)],
    ["other", (settings) => write("other", settings)],
    ["other", (settings) => update("other", () => settings as never)],
  ];
  for (const [id, save] of cases) {
    rows.set(`connector_config:${id}`, '{"size":1}');
    for (const settings of [undefined, () => 1, failing]) {
      const message = `[connector-config-secret] the settings connector_config:${id} were not saved: they cannot be turned into plain JSON`;
      expect(() => save(settings)).toThrow(new Error(message));
      expect(stored(id)).toEqual({ size: 1 });
    }
  }
});

it("refuses a save when the row changes at each of five tries, and row and answer stay", () => {
  for (const id of ["folio", "other"]) {
    write(id, { size: 1 });
    compareAndSwap.mockClear();
    compareAndSwap.mockReturnValue(false);
    expect(() => write(id, { size: 2 })).toThrow("they kept changing");
    expect(compareAndSwap).toHaveBeenCalledTimes(5);
    expect(stored(id)).toEqual({ size: 1 });
    expect(read(id, {})).toEqual({ size: 1 });
  }
});

describe("a field that is stored encrypted and that no declaration names", () => {
  const key = "connector_config:other";
  const roads: Array<[string, (settings: object) => void]> = [
    ["a save", (settings) => write("other", settings)],
    ["an update", (settings) => update("other", () => ({ ...settings }))],
    // The change writes into the settings that it was given.
    ["an update in place", (settings) => update("other", (given) => {
      for (const field of Object.keys(given)) delete given[field];
      return Object.assign(given, settings);
    })],
  ];

  it.each(roads)("stays as it is stored or is removed by %s, and another value for it is refused", (_road, save) => {
    const row = { ink: sealedInk("other", "black"), size: 1 };
    rows.set(key, JSON.stringify(row));
    save({ ...read("other", {}), size: 2 });
    expect(stored("other")).toEqual({ ...row, size: 2 });
    // The order of the properties does not matter.
    save({ ink: Object.fromEntries(Object.entries(row.ink).reverse()), size: 3 });
    expect(stored("other")).toEqual({ ...row, size: 3 });
    const before = rows.get(key);
    const { iv, ...withoutIv } = row.ink;
    const others = [
      "red", "", 7, [{ code: "red" }], sealedInk("other", "red"),
      { ...row.ink, note: "red" }, withoutIv, { ...withoutIv, iv: `${iv}A` }, { ...row.ink, ciphertext: "red" },
    ];
    for (const ink of others) {
      expect(() => save({ ink })).toThrow("connector_config:other were not saved: the field ink is stored encrypted");
      expect(rows.get(key)).toBe(before);
      expect(read("other", {})).toEqual({ ...row, size: 3 });
    }
    for (const given of [{ size: 3 }, { size: 3, ink: null }]) {
      rows.set(key, JSON.stringify(row));
      cache()?.clear();
      save(given);
      expect(stored("other")).toEqual(given);
    }
  });

  it("is judged by the row as it is when the save writes", () => {
    const sealedRow = JSON.stringify({ ink: sealedInk("other", "black") });
    rows.set(key, '{"ink":"plain"}');
    afterRead.run = () => rows.set(key, sealedRow);
    expect(() => write("other", { ink: "red" })).toThrow("the field ink is stored encrypted");
    expect(rows.get(key)).toBe(sealedRow);
  });

  it("opens again once an image declares it", () => {
    declared.other = ["ink"];
    write("other", { ink: "black" });
    delete declared.other;
    cache()?.clear();
    write("other", { ...read("other", {}), size: 2 });
    expect(stored("other")).toEqual({ ink: SEALED, size: 2 });
    declared.other = ["ink"];
    expect(read("other", {})).toEqual({ ink: "black", size: 2 });
    delete declared.other;
  });
});

it("the settings service of extensions takes only a string as the settings id", () => {
  const ids = ["folio", "other"];
  const id = { toString: () => ids.shift() ?? "other" } as never;
  const sentence = "take a string as their id";
  expect(() => setExtensionConnectorConfig("@made-up/pack", id, { ink: "black" })).toThrow(sentence);
  expect(() => getExtensionConnectorConfig("@made-up/pack", id, {})).toThrow(sentence);
  expect(() => deleteExtensionConnectorConfig("@made-up/pack", id)).toThrow(sentence);
  expect([...rows]).toEqual([]);
  setExtensionConnectorConfig("@made-up/pack", "folio", { ink: "black" });
  expect(stored("folio")).toEqual({ ink: SEALED });
  expect(getExtensionConnectorConfig("@made-up/pack", "folio", {})).toEqual({ ink: "black" });
});

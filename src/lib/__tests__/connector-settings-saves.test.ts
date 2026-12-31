// The saves of connector settings by the real functions of `database.ts`, over a stand-in for the
// table: what is stored, what a read answers, and a row that changes while a save runs.
//
// These hold without the change too:
// red-first-pin: is stored and kept in the cache encrypted, and a read opens it
// red-first-pin: that a change of the encryption key made unreadable stays as it is stored when what was read is saved
// red-first-pin: cannot be saved without a usable encryption key, and row and answer stay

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
import { deleteConnectorConfig, readConnectorConfigFromDatabase as read, writeConnectorConfigToDatabase as write } from "@/lib/database";
import { encryptSecret } from "@/lib/instance-secrets";
import "@/lib/register-extension-connector-config-store";

/** A settings id with a secret field in core's table, and one without. */
const SIGN_IN = "google_oauth";
const PLAIN = "folio";
const key = `connector_config:${SIGN_IN}`;

/** The form of a stored encrypted value. Its text is random, so a test asks its form and what it opens to. */
const SEALED = { __enc: 1, ciphertext: expect.any(String), iv: expect.any(String) };
const sealed = (text: string) => ({ __enc: 1, ...encryptSecret(text, `${key}.clientSecret`) });
const stored = (id: string): unknown => JSON.parse(rows.get(`connector_config:${id}`)!);
const cache = () => globalThis.__cinatraConnectorConfigCache;
/** What the stored row opens to, past the cache. */
const opened = (id: string): unknown => {
  cache()?.clear();
  return read(id, {});
};

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
  rows.clear();
  cache()?.clear();
  vi.mocked(deleteConnectorConfig).mockClear();
  compareAndSwap.mockReset();
  compareAndSwap.mockImplementation((rowKey: string, next: string, expected: string) =>
    rows.get(rowKey) === expected ? Boolean(rows.set(rowKey, next)) : false,
  );
});

afterEach(() => {
  afterRead.run = undefined;
  vi.unstubAllEnvs();
});

describe("a secret field", () => {
  it("is stored and kept in the cache encrypted, and a read opens it", () => {
    write(SIGN_IN, { clientSecret: "black", size: 1 });
    expect(stored(SIGN_IN)).toEqual({ clientSecret: SEALED, size: 1 });
    expect(cache()?.get(key)?.value).toEqual(stored(SIGN_IN));
    expect(read(SIGN_IN, {})).toEqual({ clientSecret: "black", size: 1 });
    expect(opened(SIGN_IN)).toEqual({ clientSecret: "black", size: 1 });
  });

  it.each<[string, object, unknown, unknown]>([
    ["given", { clientSecret: "red" }, "red", "red"],
    ["left out", {}, "black", undefined],
    ["blank", { clientSecret: "" }, "black", ""],
    ["null", { clientSecret: null }, undefined, undefined],
  ])("%s in a save, also when another writer removes the stored one meanwhile", (_what, given, secret, secretWhenRemoved) => {
    for (const isRemoved of [false, true]) {
      rows.clear();
      write(SIGN_IN, { clientSecret: "black", size: 1 });
      if (isRemoved) afterRead.run = () => rows.set(key, JSON.stringify({ size: 1 }));
      compareAndSwap.mockClear();
      write(SIGN_IN, { ...given, size: 2 });
      expect(compareAndSwap).toHaveBeenCalledTimes(isRemoved ? 2 : 1);
      const expected = isRemoved ? secretWhenRemoved : secret;
      const others = { size: 2 };
      const answer = expected === undefined ? others : { clientSecret: expected, ...others };
      expect(read(SIGN_IN, {})).toEqual(answer);
      expect(stored(SIGN_IN)).toEqual(expected === undefined ? others : { clientSecret: expected && SEALED, ...others });
      expect(opened(SIGN_IN)).toEqual(answer);
    }
  });

  it("that is stored plain is encrypted by a save that leaves it out or blank", () => {
    for (const given of [{}, { clientSecret: "" }]) {
      rows.set(key, JSON.stringify({ clientSecret: "black" }));
      write(SIGN_IN, given);
      expect(stored(SIGN_IN)).toEqual({ clientSecret: SEALED });
      expect(opened(SIGN_IN)).toEqual({ clientSecret: "black" });
    }
  });

  it("that is stored plain is removed by null, and stays without a usable encryption key when a save leaves it out", () => {
    const row = JSON.stringify({ clientSecret: "black" });
    rows.set(key, row);
    write(SIGN_IN, { clientSecret: null });
    expect(stored(SIGN_IN)).toEqual({});
    rows.set(key, row);
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "too-short");
    expect(() => write(SIGN_IN, { size: 2 })).toThrow("CINATRA_ENCRYPTION_KEY");
    expect(rows.get(key)).toBe(row);
  });

  it("is stored again only when it is given, when another writer deletes the row meanwhile", () => {
    for (const given of [{}, { clientSecret: "red" }]) {
      write(SIGN_IN, { clientSecret: "black" });
      afterRead.run = () => rows.delete(key);
      write(SIGN_IN, { ...given, size: 2 });
      expect(stored(SIGN_IN)).toEqual({ ...("clientSecret" in given ? { clientSecret: SEALED } : {}), size: 2 });
      expect(opened(SIGN_IN)).toEqual({ ...given, size: 2 });
    }
  });

  it("is removed by null, also when another writer stores a new one meanwhile", () => {
    write(SIGN_IN, { clientSecret: "black" });
    afterRead.run = () => rows.set(key, JSON.stringify({ clientSecret: sealed("green") }));
    write(SIGN_IN, { clientSecret: null, size: 2 });
    expect(stored(SIGN_IN)).toEqual({ size: 2 });
    expect(opened(SIGN_IN)).toEqual({ size: 2 });
  });

  it("is kept from a row that another writer created during a save that leaves it out", () => {
    const created = JSON.stringify({ clientSecret: sealed("black") });
    afterRead.run = () => rows.set(key, created);
    write(SIGN_IN, { size: 2 });
    expect(stored(SIGN_IN)).toEqual({ ...JSON.parse(created), size: 2 });
  });

  it("that a change of the encryption key made unreadable stays as it is stored when what was read is saved", () => {
    write(SIGN_IN, { clientSecret: "black", size: 1 });
    const before = stored(SIGN_IN) as object;
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "abcdef0123456789".repeat(4));
    expect(read(SIGN_IN, {})).toEqual({ size: 1 });
    write(SIGN_IN, { ...read(SIGN_IN, {}), size: 2 });
    expect(stored(SIGN_IN)).toEqual({ ...before, size: 2 });
  });

  it("cannot be saved without a usable encryption key, and row and answer stay", () => {
    write(SIGN_IN, { clientSecret: "black" });
    const before = rows.get(key);
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "too-short");
    expect(() => write(SIGN_IN, { clientSecret: "red" })).toThrow("CINATRA_ENCRYPTION_KEY");
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
    expect(rows.get(key)).toBe(before);
    expect(read(SIGN_IN, {})).toEqual({ clientSecret: "black" });
    expect(opened(SIGN_IN)).toEqual({ clientSecret: "black" });
  });
});

it("asks the settings of a caller once, and stores what it judged", () => {
  write(SIGN_IN, { toJSON: () => ({ clientSecret: "black" }) });
  expect(stored(SIGN_IN)).toEqual({ clientSecret: SEALED });
  expect(opened(SIGN_IN)).toEqual({ clientSecret: "black" });
  let asked = 0;
  // The first answer is blank, which keeps the stored value; null would remove it.
  afterRead.run = () => rows.set(key, JSON.stringify({ clientSecret: sealed("green") }));
  write(SIGN_IN, { get clientSecret() { return (asked += 1) === 1 ? "" : null; } });
  expect(asked).toBe(1);
  expect(stored(SIGN_IN)).toEqual({ clientSecret: SEALED });
  expect(opened(SIGN_IN)).toEqual({ clientSecret: "green" });
});

it("refuses settings that JSON cannot write, without what their error held, and the row stays", () => {
  const failing = { toJSON: () => { throw new Error("made-up-secret"); } };
  for (const id of [SIGN_IN, PLAIN]) {
    const row = JSON.stringify(id === SIGN_IN ? { clientSecret: sealed("black"), size: 1 } : { size: 1 });
    rows.set(`connector_config:${id}`, row);
    for (const settings of [undefined, () => 1, failing]) {
      const message = `[connector-config-secret] the settings connector_config:${id} were not saved: they cannot be turned into plain JSON`;
      expect(() => write(id, settings)).toThrow(new Error(message));
      expect(rows.get(`connector_config:${id}`)).toBe(row);
    }
  }
});

it("refuses a save when another writer changes the row at each of five tries, and the next read answers that row", () => {
  for (const id of [SIGN_IN, PLAIN]) {
    write(id, { size: 1 });
    compareAndSwap.mockClear();
    compareAndSwap.mockImplementation((rowKey: string) => {
      rows.set(rowKey, JSON.stringify({ size: 10 + compareAndSwap.mock.calls.length }));
      return false;
    });
    // red-first-expect: they kept changing
    expect(() => write(id, { size: 2 }), "they kept changing").toThrow("they kept changing");
    expect(compareAndSwap).toHaveBeenCalledTimes(5);
    expect(stored(id)).toEqual({ size: 15 });
    expect(read(id, {})).toEqual({ size: 15 });
  }
});

it("the settings service of extensions takes only a string as the settings id", () => {
  const ids = [PLAIN, SIGN_IN];
  const sentence = "take a string as their id";
  for (const id of [{ toString: () => ids.shift() ?? SIGN_IN }, 7, [SIGN_IN], undefined] as never[]) {
    expect(() => setExtensionConnectorConfig("@made-up/pack", id, { clientSecret: "black" })).toThrow(sentence);
    expect(() => getExtensionConnectorConfig("@made-up/pack", id, {})).toThrow(sentence);
    expect(() => deleteExtensionConnectorConfig("@made-up/pack", id)).toThrow(sentence);
  }
  expect(deleteConnectorConfig).not.toHaveBeenCalled();
  expect([...rows]).toEqual([]);
  setExtensionConnectorConfig("@made-up/pack", SIGN_IN, { clientSecret: "black" });
  expect(stored(SIGN_IN)).toEqual({ clientSecret: SEALED });
  cache()?.clear();
  expect(getExtensionConnectorConfig("@made-up/pack", SIGN_IN, {})).toEqual({ clientSecret: "black" });
  deleteExtensionConnectorConfig("@made-up/pack", SIGN_IN);
  expect(vi.mocked(deleteConnectorConfig).mock.calls).toEqual([[SIGN_IN]]);
});

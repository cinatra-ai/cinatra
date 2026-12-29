// Connector settings transforms and cache behavior over an in-memory store.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  canonicalizeSealedFields,
  isSealed,
  prepareSealedWrite,
  registerSecretSettings,
  sealSecretFields,
  secretFieldsFor,
  unsealSecretFields,
} from "@/lib/connector-config-secret-fields";

import { decryptSecret } from "@/lib/instance-secrets";

// Read by a name held in a constant, so this file also loads on a tree without the module.
const GENERATED_MODULE = "@/lib/generated/connector-secret-settings";
type Generated = typeof import("@/lib/generated/connector-secret-settings");

vi.mock("@/lib/generated/connector-secret-settings", () => ({
  GENERATED_SECRET_SETTINGS: {
    nango: ["secretKey"],
    palette: ["colors[].tint"],
    case: ["pens[].ink"],
  },
}));

const VALID_KEY_HEX =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ROTATED_KEY_HEX =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const ORIGINAL_KEY = process.env.CINATRA_ENCRYPTION_KEY;

beforeEach(() => {
  process.env.CINATRA_ENCRYPTION_KEY = VALID_KEY_HEX;
});

afterEach(() => {
  if (ORIGINAL_KEY === undefined) {
    delete process.env.CINATRA_ENCRYPTION_KEY;
  } else {
    process.env.CINATRA_ENCRYPTION_KEY = ORIGINAL_KEY;
  }
  vi.restoreAllMocks();
});

// =============================================================================
// 1. Transform-primitive coverage
// =============================================================================

describe("connector-config-secret-fields — transform primitives", () => {
  it("image: nango has secretKey; an arbitrary connector has none", () => {
    expect(secretFieldsFor("nango")).toEqual(["secretKey"]);
    expect(secretFieldsFor("anthropic_connection")).toEqual([]);
  });

  it("seal replaces a non-empty plaintext secretKey with a sealed object; serverUrl untouched", () => {
    const sealed = sealSecretFields("nango", {
      secretKey: "nango_sk_live_value",
      serverUrl: "https://nango.example.com",
    }) as Record<string, unknown>;
    expect(isSealed(sealed.secretKey)).toBe(true);
    expect(sealed.serverUrl).toBe("https://nango.example.com");
    // No plaintext substring of the secret survives in the serialized row.
    expect(JSON.stringify(sealed)).not.toContain("nango_sk_live_value");
  });

  it("round-trip: unseal returns the original plaintext secretKey", () => {
    const sealed = sealSecretFields("nango", { secretKey: "round_trip_secret" });
    const { value, decryptFailed } = unsealSecretFields("nango", sealed);
    expect((value as Record<string, unknown>).secretKey).toBe("round_trip_secret");
    expect(decryptFailed).toBe(false);
  });

  it("idempotent: sealing an already-sealed value does not double-seal", () => {
    const once = sealSecretFields("nango", { secretKey: "abc" }) as Record<string, unknown>;
    const twice = sealSecretFields("nango", once) as Record<string, unknown>;
    expect(twice.secretKey).toEqual(once.secretKey);
    expect((unsealSecretFields("nango", twice).value as Record<string, unknown>).secretKey).toBe("abc");
  });

  it("AAD scoping: a tampered iv breaks the auth-tag/aad binding → field absent", () => {
    const sealed = sealSecretFields("nango", { secretKey: "scoped" }) as Record<string, unknown>;
    const tampered = {
      secretKey: {
        ...(sealed.secretKey as Record<string, unknown>),
        iv: Buffer.from("000000000000", "utf8").toString("base64"),
      },
    };
    const { value, decryptFailed } = unsealSecretFields("nango", tampered);
    expect(decryptFailed).toBe(true);
    expect("secretKey" in (value as Record<string, unknown>)).toBe(false);
  });

  it("reads a plain secretKey as it is", () => {
    const { value, decryptFailed } = unsealSecretFields("nango", { secretKey: "plain_value_secret" });
    expect(value).toEqual({ secretKey: "plain_value_secret" });
    expect(decryptFailed).toBe(false);
  });

  it("fail-closed on corrupted ciphertext: field absent, no throw, redacted log carries no secret", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sealed = sealSecretFields("nango", { secretKey: "to_be_corrupted" }) as Record<string, unknown>;
    const corrupted = {
      secretKey: {
        ...(sealed.secretKey as Record<string, unknown>),
        ciphertext: Buffer.from("garbage-ciphertext-bytes").toString("base64"),
      },
    };
    const { value, decryptFailed } = unsealSecretFields("nango", corrupted);
    expect(decryptFailed).toBe(true);
    expect("secretKey" in (value as Record<string, unknown>)).toBe(false);
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("to_be_corrupted");
    expect(logged).not.toContain((corrupted.secretKey as Record<string, unknown>).ciphertext as string);
  });

  it("malformed at write: a non-string/non-sealed secret field refuses the save", () => {
    expect(() => sealSecretFields("nango", { secretKey: { raw: "typed_value" }, serverUrl: "u" }))
      .toThrow("connector_config:nango.secretKey was not accepted");
    expect(() => sealSecretFields("nango", { secretKey: 7 })).toThrow("was not accepted");
  });

  it("sealed-shaped value with a sidecar plaintext property is canonicalized (extras stripped, no plaintext at rest)", () => {
    // An externally-crafted value that passes the syntactic sealed-shape guard
    // but smuggles a plaintext sidecar must NOT be persisted/cached verbatim.
    const real = sealSecretFields("nango", { secretKey: "canon_secret" }) as Record<string, unknown>;
    const realSealed = real.secretKey as Record<string, unknown>;
    const smuggled = {
      secretKey: { ...realSealed, plaintext: "nango_sk_smuggled_value", extra: 42 },
    };
    const out = sealSecretFields("nango", smuggled) as Record<string, unknown>;
    expect(Object.keys(out.secretKey as Record<string, unknown>).sort()).toEqual([
      "__enc",
      "ciphertext",
      "iv",
    ]);
    expect(JSON.stringify(out)).not.toContain("nango_sk_smuggled_value");
    // Still a valid sealed blob that round-trips.
    expect((unsealSecretFields("nango", out).value as Record<string, unknown>).secretKey).toBe(
      "canon_secret",
    );
  });

  it("preserve-on-blank canonicalizes the preserved at-rest secret (no sidecar plaintext survives)", () => {
    const real = sealSecretFields("nango", { secretKey: "preserved_secret" }) as Record<string, unknown>;
    const currentRaw = {
      secretKey: { ...(real.secretKey as Record<string, unknown>), plaintext: "leak_via_preserve" },
      serverUrl: "https://nango.example.com",
    };
    // Incoming write omits the secret → preserve the existing sealed value.
    const out = prepareSealedWrite("nango", { serverUrl: "https://nango.example.com" }, currentRaw) as Record<
      string,
      unknown
    >;
    expect(Object.keys(out.secretKey as Record<string, unknown>).sort()).toEqual([
      "__enc",
      "ciphertext",
      "iv",
    ]);
    expect(JSON.stringify(out)).not.toContain("leak_via_preserve");
    expect((unsealSecretFields("nango", out).value as Record<string, unknown>).secretKey).toBe(
      "preserved_secret",
    );
  });

  it("empty/undefined secret fields are left as-is (no seal)", () => {
    const emptyStr = sealSecretFields("nango", { secretKey: "" }) as Record<string, unknown>;
    expect(emptyStr.secretKey).toBe("");
    const undef = sealSecretFields("nango", { secretKey: undefined, serverUrl: "x" }) as Record<string, unknown>;
    expect(undef.secretKey).toBeUndefined();
    expect(undef.serverUrl).toBe("x");
  });

  it("non-secret connector value passes through seal/unseal unchanged", () => {
    const v = { provider: "openai" };
    expect(sealSecretFields("llm_default_provider", v)).toEqual(v);
    expect(unsealSecretFields("llm_default_provider", v).value).toEqual(v);
  });

  it("seal throws fail-closed when the encryption key is missing (no plaintext persisted)", () => {
    delete process.env.CINATRA_ENCRYPTION_KEY;
    expect(() => sealSecretFields("nango", { secretKey: "x" })).toThrow(/CINATRA_ENCRYPTION_KEY/);
  });
});

// =============================================================================
// 2. At-rest write/read orchestration over an in-memory KV
//
// Mirror the database cache and save paths.
function makeFakeDb() {
  const kv = new Map<string, string>(); // at-rest store (sealed JSON)
  const cache = new Map<string, unknown>(); // mirrors the connector-config cache

  function rawString(connectorId: string): string | null {
    return kv.get(`connector_config:${connectorId}`) ?? null;
  }

  function rawRow(connectorId: string): unknown {
    const raw = rawString(connectorId);
    return raw === null ? null : JSON.parse(raw);
  }

  function write(connectorId: string, value: unknown): void {
    const toPersist = prepareSealedWrite(connectorId, value, rawRow(connectorId));
    kv.set(`connector_config:${connectorId}`, JSON.stringify(toPersist));
    cache.set(connectorId, structuredClone(toPersist)); // cache the SEALED value
  }

  function read<T>(connectorId: string, fallback: T): T {
    if (cache.has(connectorId)) {
      return unsealSecretFields(connectorId, structuredClone(cache.get(connectorId))).value as T;
    }
    const raw = rawString(connectorId);
    const value = raw === null ? fallback : JSON.parse(raw);
    cache.set(connectorId, canonicalizeSealedFields(connectorId, structuredClone(value)));
    const { value: unsealed } = unsealSecretFields(connectorId, structuredClone(value));
    return unsealed as T;
  }

  return { kv, cache, rawRow, write, read };
}

describe("settings paths", () => {
  it("reads a plain value as it is and encrypts it at the next save, blank and missing fields too", async () => {
    await registerSecretSettings({ packageName: "@example/journal", secretSettingsFields: { journal: ["ink"] } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    const raw = '{ "ink": "blue", "label": "kept" }';
    const plain = { ink: "blue", label: "kept" };
    db.kv.set("connector_config:journal", raw);
    expect(db.read("journal", {})).toEqual(plain);
    expect(db.read("journal", {})).toEqual(plain);
    expect(db.kv.get("connector_config:journal")).toBe(raw);
    expect(warn).not.toHaveBeenCalled();
    for (const next of [{ label: "kept" }, { ink: "", label: "kept" }, { ink: undefined, label: "kept" }, plain]) {
      db.kv.set("connector_config:journal", raw);
      db.cache.clear();
      db.write("journal", next);
      expect(db.rawRow("journal"), JSON.stringify(next)).toMatchObject({ ink: { __enc: 1 } });
      expect(db.kv.get("connector_config:journal")).not.toContain("blue");
      expect(JSON.stringify([...db.cache])).not.toContain("blue");
      expect(db.read("journal", {})).toEqual(plain);
    }
    db.kv.set("connector_config:journal", raw);
    db.write("journal", { ink: null, label: "kept" });
    expect(db.rawRow("journal")).toEqual({ label: "kept" });
  });

  it("encrypts a plain value of a list entry at the next save", () => {
    const db = makeFakeDb();
    db.kv.set("connector_config:palette", JSON.stringify({ colors: [{ id: "a", tint: "blue" }, { id: "b", tint: "red" }] }));
    db.write("palette", { colors: [{ id: "a", tint: "" }, { id: "b" }] });
    expect(db.rawRow("palette")).toMatchObject({ colors: [{ tint: { __enc: 1 } }, { tint: { __enc: 1 } }] });
    expect(db.read("palette", {})).toEqual({ colors: [{ id: "a", tint: "blue" }, { id: "b", tint: "red" }] });
  });

  it("lets the current declaration win over a position the row still holds sealed", async () => {
    await registerSecretSettings({ packageName: "@example/shape", secretSettingsFields: { drawer: ["shape[].ink"], shelf: ["box"] } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    const old = (sealSecretFields("nango", { secretKey: "old" }) as { secretKey: unknown }).secretKey;
    db.kv.set("connector_config:drawer", JSON.stringify({ shape: old }));
    expect(() => db.write("drawer", { shape: "text" })).toThrow("was not accepted");
    expect(db.read("drawer", {})).toEqual({});
    db.write("drawer", { shape: [{ id: "a", ink: "blue" }] });
    expect(db.rawRow("drawer")).toMatchObject({ shape: [{ ink: { __enc: 1 } }] });
    db.kv.set("connector_config:shelf", JSON.stringify({ box: [{ lid: old }] }));
    expect(() => db.write("shelf", { box: [{ lid: "text" }] })).toThrow("was not accepted");
    expect(db.read("shelf", {})).toEqual({});
    db.write("shelf", { box: "text" });
    expect(db.rawRow("shelf")).toMatchObject({ box: { __enc: 1 } });
  });

  it("binds each seal in a list to the path without an index", () => {
    const db = makeFakeDb();
    const colors = [{ tint: "blue" }, { tint: "red" }, { size: 2 }, null];
    db.write("palette", { colors });
    const row = db.rawRow("palette") as { colors: unknown[] };
    expect(row.colors.slice(2)).toEqual(colors.slice(2));
    const first = row.colors.slice(0, 2) as Array<{ tint: { ciphertext: string; iv: string } }>;
    expect(first.map(({ tint }) => decryptSecret(tint, "connector_config:palette.colors[].tint")))
      .toEqual(["blue", "red"]);
    db.cache.clear();
    expect(db.read("palette", {})).toEqual({ colors });
    expect(db.cache.get("palette")).toEqual(row);
    expect(db.read("palette", {})).toEqual({ colors });
  });

  it("keeps the stored value of a list entry with the same id on a blank or missing field", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }, { id: "b", tint: "red" }] });
    db.write("palette", { colors: [{ id: "b", tint: "" }, { id: "a" }, { id: "c", tint: "" }] });
    expect(db.read("palette", {})).toEqual({
      colors: [{ id: "b", tint: "red" }, { id: "a", tint: "blue" }, { id: "c", tint: "" }],
    });
    db.write("palette", { colors: [{ id: "a", tint: null }, { id: "b" }] });
    expect(db.read("palette", {})).toEqual({ colors: [{ id: "a" }, { id: "b", tint: "red" }] });
    expect(db.rawRow("palette")).toMatchObject({ colors: [{ id: "a" }, { id: "b", tint: { __enc: 1 } }] });
  });

  it("keeps nothing for an id that two stored entries share", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }, { id: "a", tint: "red" }] });
    db.write("palette", { colors: [{ id: "a", tint: "" }] });
    expect(db.read("palette", {})).toEqual({ colors: [{ id: "a", tint: "" }] });
  });

  it("removes the values of a list that is left out", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }] });
    db.write("palette", { label: "kept" });
    expect(db.rawRow("palette")).toEqual({ label: "kept" });
  });

  it("refuses a blank list entry that is not an object", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }] });
    const before = db.kv.get("connector_config:palette");
    for (const next of [[""], ""]) {
      expect(() => db.write("palette", { colors: next })).toThrow("was not accepted");
    }
    expect(db.kv.get("connector_config:palette")).toBe(before);
  });

  it("refuses a name declared both as a field and as the head of a list", async () => {
    await expect(
      registerSecretSettings({ packageName: "@example/both", secretSettingsFields: { both: ["seal", "seal[].wax"] } }),
    ).rejects.toThrow("both a field and the head of a list");
    await expect(
      registerSecretSettings({ packageName: "@example/late", secretSettingsFields: { spare: ["ink"], nango: ["secretKey[].part"] } }),
    ).rejects.toThrow("both a field and the head of a list");
    expect(secretFieldsFor("both")).toEqual([]);
    expect(secretFieldsFor("spare")).toEqual([]);
    expect(secretFieldsFor("nango")).toEqual(["secretKey"]);
  });

  it("reads plain text in a list as it is and stores no value of the wrong form", () => {
    const db = makeFakeDb();
    db.kv.set("connector_config:case", JSON.stringify({ pens: [{ ink: "blue", cap: 1 }] }));
    expect(db.read("case", {})).toEqual({ pens: [{ ink: "blue", cap: 1 }] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = db.kv.get("connector_config:case");
    for (const pens of [{ ink: "green" }, "green", ["green"]]) {
      expect(() => db.write("case", { pens }), "a value of the wrong form is not stored").toThrow("was not accepted");
    }
    expect(db.kv.get("connector_config:case")).toBe(before);
    for (const pens of [{ ink: "green" }, "green", ["green", { cap: 1 }]]) {
      db.kv.set("connector_config:case", JSON.stringify({ pens }));
      db.cache.clear();
      expect(JSON.stringify(db.read("case", {}))).not.toMatch(/green/);
      expect(JSON.stringify([...db.cache])).not.toMatch(/green/);
    }
  });

  it("opens and reseals stored positions after the declaration disappears", async () => {
    const { GENERATED_SECRET_SETTINGS }: Generated = await import(/* @vite-ignore */ GENERATED_MODULE);
    const db = makeFakeDb();
    const value = { ink: "black", pens: [{}, { ink: "green" }] };
    GENERATED_SECRET_SETTINGS.sketch = ["ink", "pens[].ink"];
    try {
      db.write("sketch", value);
    } finally {
      delete GENERATED_SECRET_SETTINGS.sketch;
    }
    const sealed = { __enc: 1 };
    expect(db.rawRow("sketch")).toMatchObject({ ink: sealed, pens: [{}, { ink: sealed }] });
    db.cache.clear();
    expect(db.read("sketch", {})).toEqual(value);
    expect(db.cache.get("sketch")).toEqual(db.rawRow("sketch"));
    expect(db.read("sketch", {})).toEqual(value);
    const next = { ink: "red", pens: [{ ink: "silver" }, { ink: "gold" }] };
    db.write("sketch", next);
    expect(db.rawRow("sketch")).toMatchObject({ ink: sealed, pens: [{ ink: sealed }, { ink: sealed }] });
    expect(db.read("sketch", {})).toEqual(next);
  });
});

describe("a declared field", () => {
  it("is not stored when it holds a list and no path declares its entries", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    for (const secretKey of [["first", "second"], [{ inner: "third" }], [], {}]) {
      expect(() => db.write("nango", { secretKey, serverUrl: "u" })).toThrow("was not accepted");
      expect(db.kv.has("connector_config:nango")).toBe(false);
      db.kv.set("connector_config:nango", JSON.stringify({ secretKey, serverUrl: "u" }));
      db.cache.clear();
      expect(db.read("nango", {})).toEqual({ serverUrl: "u" });
      expect(JSON.stringify([...db.cache])).not.toMatch(/first|third/);
      db.kv.clear();
      db.cache.clear();
    }
  });

  it("is removed by null and kept by a blank or missing value", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "stored", serverUrl: "u" });
    for (const next of [{ serverUrl: "u" }, { secretKey: undefined, serverUrl: "u" }, { secretKey: "", serverUrl: "u" }]) {
      db.write("nango", next);
      expect(db.read("nango", {})).toEqual({ secretKey: "stored", serverUrl: "u" });
    }
    db.write("nango", { secretKey: null, serverUrl: "u" });
    expect(db.rawRow("nango")).toEqual({ serverUrl: "u" });
  });
});

describe("connector-config at-rest orchestration — nango secretKey", () => {
  it("(a) encrypt-on-write: at-rest row holds a sealed secretKey, no plaintext; serverUrl stays plaintext", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "atrest_secret_value", serverUrl: "https://nango.example.com" });
    const row = db.rawRow("nango") as Record<string, unknown>;
    expect(isSealed(row.secretKey)).toBe(true);
    expect(row.serverUrl).toBe("https://nango.example.com");
    expect(db.kv.get("connector_config:nango")).not.toContain("atrest_secret_value");
  });

  it("(b) decrypt-on-read round-trip (cache MISS) returns the plaintext secretKey", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "roundtrip_atrest", serverUrl: "u" });
    db.cache.clear(); // force a cache MISS / raw read
    const read = db.read<Record<string, unknown>>("nango", {});
    expect(read.secretKey).toBe("roundtrip_atrest");
    expect(read.serverUrl).toBe("u");
  });

  it("(h) cache holds ciphertext, not plaintext; a cache HIT still returns plaintext", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "cache_secret", serverUrl: "u" });
    const entry = db.cache.get("nango") as Record<string, unknown>;
    expect(isSealed(entry.secretKey)).toBe(true);
    const read = db.read<Record<string, unknown>>("nango", {}); // cache HIT
    expect(read.secretKey).toBe("cache_secret");
    expect(isSealed((db.cache.get("nango") as Record<string, unknown>).secretKey)).toBe(true);
  });

  it("(h2) read of a sealed-shaped at-rest row with a sidecar plaintext never seeds that plaintext into the cache", () => {
    const db = makeFakeDb();
    const real = sealSecretFields("nango", { secretKey: "real_secret" }) as Record<string, unknown>;
    const contaminated = {
      secretKey: { ...(real.secretKey as Record<string, unknown>), plaintext: "sidecar_leak_value" },
      serverUrl: "u",
    };
    // Simulate a contaminated row arriving via a lower-level metadata write.
    db.kv.set("connector_config:nango", JSON.stringify(contaminated));
    const read = db.read<Record<string, unknown>>("nango", {}); // cache MISS → populates cache
    expect(read.secretKey).toBe("real_secret");
    const cached = db.cache.get("nango") as Record<string, unknown>;
    expect(Object.keys(cached.secretKey as Record<string, unknown>).sort()).toEqual([
      "__enc",
      "ciphertext",
      "iv",
    ]);
    expect(JSON.stringify(cached)).not.toContain("sidecar_leak_value");
  });

  it("(h3) read of a malformed non-sealed secretKey object never caches the raw value (dropped fail-closed)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    // A non-sealed object that smuggles plaintext but is NOT a legacy plaintext
    // string and NOT sealed-shaped (no __enc/ciphertext/iv).
    const malformed = { secretKey: { not_sealed: true, plaintext: "malformed_leak" }, serverUrl: "u" };
    db.kv.set("connector_config:nango", JSON.stringify(malformed));
    const read = db.read<Record<string, unknown>>("nango", {}); // cache MISS
    expect("secretKey" in read).toBe(false); // fail-closed for the caller
    const cached = db.cache.get("nango") as Record<string, unknown>;
    expect("secretKey" in cached).toBe(false); // and dropped from cache
    expect(JSON.stringify(cached)).not.toContain("malformed_leak");
  });

  it("(c) AAD scoping at the DB layer: a tampered sealed blob fails closed on read", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    const foreign = sealSecretFields("nango", { secretKey: "x" }) as Record<string, unknown>;
    const swapped = {
      secretKey: { ...(foreign.secretKey as Record<string, unknown>), iv: Buffer.from("1".repeat(12)).toString("base64") },
    };
    db.kv.set("connector_config:nango", JSON.stringify(swapped));
    const read = db.read<Record<string, unknown>>("nango", {});
    expect("secretKey" in read).toBe(false); // fail-closed → Nango unconfigured
  });

  it("(d) a plaintext row reads as it is until a save encrypts it", () => {
    const db = makeFakeDb();
    db.kv.set("connector_config:nango", JSON.stringify({ secretKey: "plain_db_value", serverUrl: "u" }));
    expect(db.read("nango", {})).toEqual({ secretKey: "plain_db_value", serverUrl: "u" });
    db.write("nango", { serverUrl: "u" });
    expect(db.kv.get("connector_config:nango")).not.toContain("plain_db_value");
    expect(db.read("nango", {})).toEqual({ secretKey: "plain_db_value", serverUrl: "u" });
  });

  it("(g) non-secret keys are untouched: plaintext stored as before", () => {
    const db = makeFakeDb();
    db.write("llm_default_provider", "openai");
    expect(db.kv.get("connector_config:llm_default_provider")).toBe(JSON.stringify("openai"));
    expect(db.read<string>("llm_default_provider", "openai")).toBe("openai");
  });

  it("(i) idempotent write: re-writing a read (plaintext) value keeps a single seal that still decrypts", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "idem_secret", serverUrl: "u" });
    db.cache.clear();
    const read = db.read<Record<string, unknown>>("nango", {});
    db.write("nango", read); // re-write the unsealed clone
    const row = db.rawRow("nango") as Record<string, unknown>;
    expect(isSealed(row.secretKey)).toBe(true);
    db.cache.clear();
    expect(db.read<Record<string, unknown>>("nango", {}).secretKey).toBe("idem_secret");
  });

  it("(j) preserve-on-blank-save: a serverUrl-only write keeps the existing sealed secret", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "preserve_me", serverUrl: "old" });
    const sealedBefore = (db.rawRow("nango") as Record<string, unknown>).secretKey;
    db.write("nango", { serverUrl: "new" }); // wizard re-saves serverUrl only
    const row = db.rawRow("nango") as Record<string, unknown>;
    expect(row.serverUrl).toBe("new");
    expect(isSealed(row.secretKey)).toBe(true);
    expect(row.secretKey).toEqual(sealedBefore); // same sealed blob preserved
    db.cache.clear();
    const read = db.read<Record<string, unknown>>("nango", {});
    expect(read.secretKey).toBe("preserve_me");
    expect(read.serverUrl).toBe("new");
  });

  it("(k) env-override-equivalent: a DB decrypt-failure (key rotation) leaves secretKey absent so env override can win", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    db.write("nango", { secretKey: "rotated_out", serverUrl: "u" });
    db.cache.clear();
    process.env.CINATRA_ENCRYPTION_KEY = ROTATED_KEY_HEX; // rotate → decrypt fails
    const read = db.read<Record<string, unknown>>("nango", {});
    // secretKey absent → the connector's `NANGO_SECRET_KEY || stored.secretKey`
    // env-override path supplies the value; the host never persisted the env
    // value.
    expect("secretKey" in read).toBe(false);
    expect(read.serverUrl).toBe("u");
  });
});

// The rows and paths the connectors declare, and one invented declaration.
const DECLARED: Array<[string, string]> = [
  ["nango", "secretKey"],
  ["github_oauth", "personalAccessToken"],
  ["google_oauth", "clientSecret"],
  ["linkedin", "clientSecret"],
  ["wordpress", "instances[].applicationPassword"],
  ["wordpress_widget_auth", "apiKey"],
  ["wordpress_widget_auth", "webhookSecret"],
  ["drupal_widget_auth", "apiKey"],
  ["notebook", "pages[].passphrase"],
];

function rowWith(path: string, secret: unknown): Record<string, unknown> {
  const [head, leaf] = path.split("[].");
  return leaf ? { [head]: [{ [leaf]: secret, label: "kept" }] } : { [head]: secret, label: "kept" };
}

describe("declared fields are encrypted and never printed", () => {
  it("the image declarations hold every declared field of a connector", async () => {
    const { GENERATED_SECRET_SETTINGS: image } = await vi.importActual<Generated>(GENERATED_MODULE);
    for (const [id, path] of DECLARED.filter(([id]) => id !== "notebook")) {
      expect(image[id] ?? [], id).toContain(path);
    }
  });

  it.each(DECLARED)("%s %s: stored sealed, and no log or error carries the value", async (id, path) => {
    await registerSecretSettings({ packageName: "@example/declarer", secretSettingsFields: { [id]: [path] } });
    const printed: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(...args));
    }
    const secret = `value-that-must-not-show-${id}`;
    const db = makeFakeDb();

    db.write(id, rowWith(path, secret));
    expect(db.kv.get(`connector_config:${id}`)).not.toContain(secret);
    expect(JSON.stringify([...db.cache])).not.toContain(secret);
    expect(db.read(id, {})).toEqual(rowWith(path, secret));
    expect(JSON.stringify([...db.cache])).not.toContain(secret);

    // A value of the wrong form refuses the save, and a seal nobody can open reads as absent.
    const stored = db.kv.get(`connector_config:${id}`);
    let refused: unknown;
    try {
      db.write(id, rowWith(path, { nested: secret }));
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toContain("was not accepted");
    expect(String(refused)).not.toContain(secret);
    expect(db.kv.get(`connector_config:${id}`)).toBe(stored);
    process.env.CINATRA_ENCRYPTION_KEY = ROTATED_KEY_HEX;
    db.cache.clear();
    expect(JSON.stringify(db.read(id, {}))).not.toContain(secret);

    // Without a key the save fails and leaves the row as it was.
    delete process.env.CINATRA_ENCRYPTION_KEY;
    const before = db.kv.get(`connector_config:${id}`);
    let thrown: unknown;
    try {
      db.write(id, rowWith(path, `${secret}-next`));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message) + String((thrown as Error).stack)).not.toContain(secret);
    expect(db.kv.get(`connector_config:${id}`)).toBe(before);
    expect(printed.map(String).join(" ")).not.toContain(secret);
  });

  it("lets a package add a field to a row and never take one away", async () => {
    await registerSecretSettings({ packageName: "@example/first", secretSettingsFields: { nango: ["token"], binder: ["ink"] } });
    await registerSecretSettings({ packageName: "@example/second", secretSettingsFields: { nango: ["other"], binder: ["clip"] } });
    await registerSecretSettings({ packageName: "@example/first", secretSettingsFields: { binder: ["tab"] } });
    expect(secretFieldsFor("nango")).toEqual(expect.arrayContaining(["secretKey", "token", "other"]));
    expect(secretFieldsFor("binder")).toEqual(["clip", "ink", "tab"]);
    await expect(
      registerSecretSettings({ packageName: "@example/third", secretSettingsFields: { binder: [] } }),
    ).rejects.toThrow("cinatra.secretSettingsFields.binder");
    expect(secretFieldsFor("binder")).toEqual(["clip", "ink", "tab"]);
  });
});

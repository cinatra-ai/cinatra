// Connector settings transforms and cache behavior over an in-memory store.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";

import {
  isSealed,
  isSealedRow,
  prepareSealedWrite,
  secretFieldsFor,
  unsealSecretFields,
} from "@/lib/connector-config-secret-fields";

import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";

const { inTree } = vi.hoisted(() => ({
  inTree: (map: Record<string, string[]> = {}) => ({ nango: map.nango ?? [], google_oauth: map.google_oauth ?? [] }),
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  GENERATED_SECRET_SETTINGS: {
    // The connection service and core's own Google row are in every image: their paths are the real ones of this tree.
    ...inTree(((await importOriginal<object>()) as { GENERATED_SECRET_SETTINGS?: Record<string, string[]> }).GENERATED_SECRET_SETTINGS),
    github_oauth: ["personalAccessToken"],
    linkedin: ["clientSecret"],
    wordpress: ["instances[].applicationPassword"],
    wordpress_widget_auth: ["apiKey", "webhookSecret"],
    drupal_widget_auth: ["apiKey"],
    // Invented connectors.
    notebook: ["pages[].passphrase"],
    journal: ["ink"],
    shelf: ["box"],
    palette: ["colors[].tint"],
    case: ["pens[].ink", "pens[].cap", "lock"],
    odd: ["constructor", "entries[].toString"],
  },
}));

/** The text that binds an encrypted value to its row and its place. */
const bound = (id: string, field: string, inEntry?: string) =>
  inEntry ? `connector_config_entry:["${id}","${field}","${inEntry}"]` : `connector_config:${id}.${field}`;

/** The form of a stored encrypted value. Its text is random, so a test asks its form and what it opens to. */
const SEALED = { __enc: 1, ciphertext: expect.any(String), iv: expect.any(String) };

/** What a first save of the value stores. */
const seal = (id: string, value: unknown) => prepareSealedWrite(id, value, null);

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
  it("this tree declares the secrets of nango and google_oauth; an arbitrary connector has none", () => {
    expect(secretFieldsFor("nango")).toEqual(["secretKey"]);
    expect(secretFieldsFor("google_oauth")).toEqual(["clientSecret"]);
    expect(secretFieldsFor("anthropic_connection")).toEqual([]);
  });

  it("seal replaces a non-empty plaintext secretKey with a sealed object; serverUrl untouched", () => {
    const sealed = seal("nango", {
      secretKey: "nango_sk_live_value",
      serverUrl: "https://nango.example.com",
    }) as Record<string, unknown>;
    expect(isSealed(sealed.secretKey)).toBe(true);
    expect(sealed.serverUrl).toBe("https://nango.example.com");
    // No plaintext substring of the secret survives in the serialized row.
    expect(JSON.stringify(sealed)).not.toContain("nango_sk_live_value");
  });

  it("round-trip: unseal returns the original plaintext secretKey", () => {
    const sealed = seal("nango", { secretKey: "round_trip_secret" });
    const { value, decryptFailed } = unsealSecretFields("nango", sealed);
    expect((value as Record<string, unknown>).secretKey).toBe("round_trip_secret");
    expect(decryptFailed).toBe(false);
  });

  it("idempotent: sealing an already-sealed value does not double-seal", () => {
    const once = seal("nango", { secretKey: "abc" }) as Record<string, unknown>;
    const twice = seal("nango", once) as Record<string, unknown>;
    expect(twice.secretKey).toEqual(once.secretKey);
    expect((unsealSecretFields("nango", twice).value as Record<string, unknown>).secretKey).toBe("abc");
  });

  it("a value moved to another row or field is not opened", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { secretKey } = seal("nango", { secretKey: "scoped" }) as Record<string, unknown>;
    const { colors: [{ tint }] } = seal("palette", { colors: [{ tint: "scoped" }] }) as { colors: [{ tint: unknown }] };
    expect(unsealSecretFields("palette", { colors: [{ tint }] }).value).toEqual({ colors: [{ tint: "scoped" }] });
    expect(unsealSecretFields("nango", { secretKey }).value).toEqual({ secretKey: "scoped" });
    for (const [id, row, left] of [
      ["palette", { secretKey }, {}],
      ["nango", { other: secretKey }, {}],
      ["nango", { list: [{ secretKey }] }, { list: [{}] }],
      ["palette", { "colors[].tint": tint }, {}],
      ["palette", { tint }, {}],
      ["palette", { other: [{ tint }] }, { other: [{}] }],
      ["palette", { [JSON.stringify(["colors", "tint"])]: tint }, {}],
    ] as const) {
      expect(unsealSecretFields(id, row)).toEqual({ value: left, decryptFailed: true });
    }
    expect(warn).toHaveBeenCalledTimes(7);
  });

  it("a tampered iv → field absent", () => {
    const sealed = seal("nango", { secretKey: "scoped" }) as Record<string, unknown>;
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
    const sealed = seal("nango", { secretKey: "to_be_corrupted" }) as Record<string, unknown>;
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
    expect(() => seal("nango", { secretKey: { raw: "typed_value" }, serverUrl: "u" }))
      .toThrow("connector_config:nango.secretKey was not accepted");
    expect(() => seal("nango", { secretKey: 7 })).toThrow("was not accepted");
  });

  it("sealed-shaped value with a sidecar plaintext property is canonicalized (extras stripped, no plaintext at rest)", () => {
    // An externally-crafted value that passes the syntactic sealed-shape guard
    // but smuggles a plaintext sidecar must NOT be persisted/cached verbatim.
    const real = seal("nango", { secretKey: "canon_secret" }) as Record<string, unknown>;
    const realSealed = real.secretKey as Record<string, unknown>;
    const smuggled = {
      secretKey: { ...realSealed, plaintext: "nango_sk_smuggled_value", extra: 42 },
    };
    const out = seal("nango", smuggled) as Record<string, unknown>;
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
    const real = seal("nango", { secretKey: "preserved_secret" }) as Record<string, unknown>;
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
    const emptyStr = seal("nango", { secretKey: "" }) as Record<string, unknown>;
    expect(emptyStr.secretKey).toBe("");
    const undef = seal("nango", { secretKey: undefined, serverUrl: "x" }) as Record<string, unknown>;
    expect(undef.secretKey).toBeUndefined();
    expect(undef.serverUrl).toBe("x");
  });

  it("non-secret connector value passes through seal/unseal unchanged", () => {
    const v = { provider: "openai" };
    expect(seal("llm_default_provider", v)).toEqual(v);
    expect(unsealSecretFields("llm_default_provider", v).value).toEqual(v);
  });

  it("seal throws fail-closed when the encryption key is missing (no plaintext persisted)", () => {
    delete process.env.CINATRA_ENCRYPTION_KEY;
    expect(() => seal("nango", { secretKey: "x" })).toThrow(/CINATRA_ENCRYPTION_KEY/);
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
    if (isSealedRow(connectorId, value)) cache.set(connectorId, structuredClone(value)); // as it is stored
    const { value: unsealed } = unsealSecretFields(connectorId, structuredClone(value));
    return unsealed as T;
  }

  return { kv, cache, rawRow, write, read };
}

describe("settings paths", () => {
  it("reads a plain value as it is and encrypts it at the next save, blank and missing fields too", () => {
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
      expect(db.rawRow("journal")).toEqual({ ink: SEALED, label: "kept" });
      expect([...db.cache]).toEqual([["journal", { ink: SEALED, label: "kept" }]]);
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

  it.each([
    ["sketch", { box: [{ lid: "text" }, "text", null], label: 1 }],
    ["sketch", { box: { part: "text" } }],
    ["shelf", { lid: true, tint: 7 }],
    ["shelf", { box: null }],
    ["palette", { colors: "text", tint: 7, other: [{ tint: 7, colors: true }] }],
    ["palette", { colors: ["text", { shade: 7, tint: null }, { tint: "" }] }],
  ])("a read of %s answers what is not encrypted and no declared secret as it is stored: %j", (id, stored) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    db.kv.set(`connector_config:${id}`, JSON.stringify(stored));
    expect(db.read(id, {})).toEqual(stored);
    expect(db.read(id, {})).toEqual(stored);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a read opens what is stored encrypted where no declaration names it", () => {
    const id = "sketch";
    const at = (text: string, field: string, inEntry?: string) => ({ __enc: 1, ...encryptSecret(text, bound(id, field, inEntry)) });
    const db = makeFakeDb();
    const row = { ink: at("black", "ink"), box: [{}, null, { lid: at("green", "box", "lid"), size: 2 }], label: "kept" };
    db.kv.set(`connector_config:${id}`, JSON.stringify(row));
    const opened = { ink: "black", box: [{}, null, { lid: "green", size: 2 }], label: "kept" };
    expect(db.read(id, {})).toEqual(opened);
    expect(db.cache.get(id)).toEqual(row);
    expect(db.read(id, {})).toEqual(opened);
  });

  it("encrypts the fields that a save names beside the declared ones, and no other", () => {
    const value = { ink: "blue", clip: "red", label: "plain", pages: [{ note: "green", label: "plain" }] };
    const sealed = { __enc: 1, ciphertext: expect.any(String), iv: expect.any(String) };
    const row = prepareSealedWrite("journal", value, null, ["clip", "pages[].note"]);
    expect(row).toEqual({ ink: sealed, clip: sealed, label: "plain", pages: [{ note: sealed, label: "plain" }] });
    expect(unsealSecretFields("journal", row).value).toEqual(value);
    expect(prepareSealedWrite("journal", value, null)).toEqual({ ...value, ink: sealed });
    expect(prepareSealedWrite("sketch", value, null)).toEqual(value);
  });

  it("encrypts several fields of one list, and a field beside it", () => {
    const db = makeFakeDb();
    const value = { pens: [{ id: "a", ink: "blue", cap: "red" }], lock: "green" };
    db.write("case", value);
    expect(db.rawRow("case")).toMatchObject({ pens: [{ id: "a", ink: { __enc: 1 }, cap: { __enc: 1 } }], lock: { __enc: 1 } });
    db.write("case", { pens: [{ id: "a", cap: "" }] });
    expect(db.read("case", {})).toEqual(value);
  });

  it("takes a declared name that every object inherits for missing", () => {
    const value = { entries: [{ id: "a" }], label: "kept" };
    expect(prepareSealedWrite("odd", value, null)).toEqual(value);
  });

  it("binds a plain field to its settings id and its name", () => {
    const { secretKey } = seal("nango", { secretKey: "blue" }) as { secretKey: { ciphertext: string; iv: string } };
    expect(decryptSecret(secretKey, "connector_config:nango.secretKey")).toBe("blue");
  });

  it("binds each seal in a list to the path without an index", () => {
    const db = makeFakeDb();
    const colors = [{ tint: "blue" }, { tint: "red" }, { size: 2 }, null];
    db.write("palette", { colors });
    const row = db.rawRow("palette") as { colors: unknown[] };
    expect(row.colors.slice(2)).toEqual(colors.slice(2));
    const first = row.colors.slice(0, 2) as Array<{ tint: { ciphertext: string; iv: string } }>;
    expect(first.map(({ tint }) => decryptSecret(tint, bound("palette", "colors", "tint"))))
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

  it("keeps nothing for an id that two entries of a save share", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }, { id: "b", tint: "red" }] });
    db.write("palette", { colors: [{ id: "a", tint: "" }, { id: "a" }, { id: "a", tint: "green" }, { id: "b" }] });
    expect(db.read("palette", {})).toEqual({ colors: [{ id: "a", tint: "" }, { id: "a" }, { id: "a", tint: "green" }, { id: "b", tint: "red" }] });
    expect(db.rawRow("palette")).toEqual({ colors: [{ id: "a", tint: "" }, { id: "a" }, { id: "a", tint: SEALED }, { id: "b", tint: SEALED }] });
  });

  it("removes the values of a list that is left out", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }] });
    db.write("palette", { label: "kept" });
    expect(db.rawRow("palette")).toEqual({ label: "kept" });
  });

  it("refuses a value of the wrong form in a list and leaves the row", () => {
    const db = makeFakeDb();
    db.write("palette", { colors: [{ id: "a", tint: "blue" }] });
    const before = db.kv.get("connector_config:palette");
    for (const colors of ["", "green", 7, { tint: "green" }, [""], ["green"], [[]], [{ tint: "green" }, 7], [{ tint: 7 }], [{ tint: ["green"] }]]) {
      expect(() => db.write("palette", { colors }), JSON.stringify(colors)).toThrow("was not accepted");
    }
    expect(db.kv.get("connector_config:palette")).toBe(before);
  });
});

describe("a declared field", () => {
  it("is not stored when it holds anything but text", () => {
    const db = makeFakeDb();
    for (const secretKey of [["first", "second"], [{ inner: "third" }], [], {}, 7, false]) {
      expect(() => db.write("nango", { secretKey, serverUrl: "u" }), JSON.stringify(secretKey)).toThrow("was not accepted");
      expect(db.kv.has("connector_config:nango")).toBe(false);
    }
  });

  it("refuses settings that are no object, and leaves the row", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "stored" });
    const before = db.kv.get("connector_config:nango");
    for (const settings of ["made-up-text", ["made-up-text"], 7, true]) {
      let thrown: unknown;
      try {
        db.write("nango", settings);
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown), JSON.stringify(settings)).toContain("connector_config:nango were not accepted");
      expect(inspect(thrown, { depth: null })).not.toContain("made-up-text");
      expect(db.kv.get("connector_config:nango")).toBe(before);
    }
    db.write("nango", null);
    expect(db.rawRow("nango")).toBeNull();
  });

  it("refuses a given encrypted value that does not open there, and leaves the row", () => {
    const db = makeFakeDb();
    const first = { nango: { secretKey: "stored" }, palette: { colors: [{ id: "a", tint: "blue" }] } };
    const row = (id: string, given: unknown) => (id === "nango" ? { secretKey: given } : { colors: [{ id: "a", tint: given }] });
    const elsewhere = { __enc: 1, ...encryptSecret("other", bound("journal", "ink")) };
    process.env.CINATRA_ENCRYPTION_KEY = ROTATED_KEY_HEX;
    const oldKey = { nango: seal("nango", first.nango), palette: seal("palette", first.palette) } as {
      nango: { secretKey: unknown }; palette: { colors: [{ tint: unknown }] };
    };
    process.env.CINATRA_ENCRYPTION_KEY = VALID_KEY_HEX;
    for (const id of ["nango", "palette"] as const) {
      const wrong = [
        { __enc: 1, ciphertext: "made-up-text", iv: "made-up-text" }, { __enc: 1, ciphertext: "", iv: "" },
        elsewhere, id === "nango" ? oldKey.nango.secretKey : oldKey.palette.colors[0].tint,
      ];
      for (const given of wrong) {
        db.kv.delete(`connector_config:${id}`);
        expect(() => db.write(id, row(id, given))).toThrow("was not accepted, it cannot be opened");
        expect(db.kv.has(`connector_config:${id}`)).toBe(false);
        db.write(id, first[id]);
        const before = db.kv.get(`connector_config:${id}`);
        let thrown: unknown;
        try {
          db.write(id, row(id, given));
        } catch (error) {
          thrown = error;
        }
        expect(String(thrown)).toContain(id === "nango" ? "connector_config:nango.secretKey was" : "connector_config:palette.colors[].tint was");
        expect(inspect(thrown, { depth: null })).not.toContain("made-up-text");
        expect(db.kv.get(`connector_config:${id}`)).toBe(before);
        expect(db.read(id, {})).toEqual(first[id]);
      }
      // One that opens is stored.
      const own = seal(id, id === "nango" ? { secretKey: "next" } : { colors: [{ id: "a", tint: "next" }] });
      db.write(id, own);
      expect(db.rawRow(id)).toEqual(own);
    }
  });

  it("refuses an encrypted value at a place that no declaration names, and leaves the row", () => {
    const db = makeFakeDb();
    const at = (id: string, field: string, inEntry?: string) => ({ __enc: 1, ...encryptSecret("made-up-text", bound(id, field, inEntry)) });
    const first = { sketch: { ink: "old" }, journal: { ink: "old", label: "old" }, palette: { colors: [{ id: "a", tint: "old" }] } };
    const cases: Array<[id: keyof typeof first, given: unknown, path: string]> = [
      ["sketch", { ink: at("sketch", "ink") }, "ink"],
      ["sketch", { ink: at("journal", "ink") }, "ink"],
      ["sketch", { pages: [null, {}, { note: at("sketch", "pages", "note") }] }, "pages[].note"],
      ["sketch", JSON.parse(`{"__proto__":${JSON.stringify(at("sketch", "__proto__"))}}`), "__proto__"],
      ["journal", { ink: "new", label: at("journal", "label") }, "label"],
      ["journal", { label: at("journal", "ink") }, "label"],
      ["palette", { colors: [{ id: "a", size: at("palette", "colors", "size") }] }, "colors[].size"],
      ["palette", { colors: at("palette", "colors") }, "colors"],
      ["palette", { "colors[].tint": at("palette", "colors[].tint") }, "colors[].tint"],
    ];
    for (const [id, given, path] of cases) {
      db.write(id, first[id]);
      const before = db.kv.get(`connector_config:${id}`);
      let thrown: unknown;
      try {
        db.write(id, given);
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown), `${id} ${path}`).toContain(`the value at connector_config:${id}.${path} was not accepted`);
      expect(db.kv.get(`connector_config:${id}`)).toBe(before);
      expect(db.read(id, {})).toEqual(first[id]);
    }
  });

  it("stores what was judged when an object answers for itself what is written of it", () => {
    const answers = (value: unknown, shown: object = {}) => ({ ...shown, toJSON: () => value });
    const twice = (first: unknown, then: unknown) => {
      let reads = 0;
      return Object.defineProperty({ id: "a" }, "tint", { enumerable: true, get: () => ((reads += 1) === 1 ? first : then) });
    };
    const entry = { id: "a", tint: "made-up-blue" };
    for (const colors of [
      () => [answers(entry, { id: "a", tint: "shown" })],
      () => [answers(entry, { id: "a" })],
      () => [{ id: "a", tint: answers("made-up-blue") }],
      () => [twice("made-up-blue", "made-up-red")],
      () => answers([entry], { box: 1 }),
    ]) {
      for (const settings of [() => ({ colors: colors() }), () => answers({ colors: colors() }, { colors: [] })]) {
        const db = makeFakeDb();
        db.write("palette", settings());
        expect(db.kv.get("connector_config:palette")).not.toContain("made-up");
        expect(JSON.stringify([...db.cache])).not.toContain("made-up");
        expect(db.read("palette", {})).toEqual({ colors: [entry] });
        db.cache.clear();
        expect(db.read("palette", {})).toEqual({ colors: [entry] });
      }
    }
    for (const colors of [[answers(7, entry)], answers("made-up-blue", [entry]), [{ id: "a", tint: answers({ made: "up" }) }]]) {
      expect(() => makeFakeDb().write("palette", { colors })).toThrow("was not accepted");
    }
  });

  // red-first-expect: names the settings and the field
  it("refuses settings that cannot be turned into plain JSON, and names the settings and the field alone", () => {
    const fail = (): never => {
      throw new Error("made-up-secret", { cause: "made-up-secret" });
    };
    const getter = (name: string, rest: object = {}) => Object.defineProperty({ ...rest }, name, { enumerable: true, get: fail });
    const circle: Record<string, unknown> = {};
    circle["made-up-secret"] = circle;
    const cases: Array<[string, () => unknown, string]> = [
      ["nango", () => getter("secretKey", { serverUrl: "u" }), "the value at connector_config:nango.secretKey"],
      ["nango", () => ({ serverUrl: "u", secretKey: { toJSON: fail }, next: 1 }), "the value at connector_config:nango.secretKey"],
      ["nango", () => ({ secretKey: "x", serverUrl: BigInt(1) }), "the value at connector_config:nango.serverUrl"],
      ["palette", () => ({ box: 1, colors: [{ id: "a" }, getter("tint")] }), "the value at connector_config:palette.colors"],
      ["palette", () => ({ colors: [{ id: "a", tint: { toJSON: fail } }] }), "the value at connector_config:palette.colors"],
      ["sketch", () => ({ box: circle }), "the value at connector_config:sketch.box"],
      ["sketch", () => ({ toJSON: () => getter("ink") }), "the value at connector_config:sketch.ink"],
      ["nango", () => ({ secretKey: "x", toJSON: fail }), "the settings connector_config:nango"],
      ...["nango", "palette", "sketch"].flatMap((id) =>
        [undefined, () => 1, Symbol("made-up-secret"), { secretKey: "x", toJSON: () => undefined }].map(
          (nothing): [string, () => unknown, string] => [id, () => nothing, `the settings connector_config:${id}`],
        ),
      ),
    ];
    for (const [id, settings, place] of cases) {
      const db = makeFakeDb();
      db.kv.set(`connector_config:${id}`, "{}");
      let thrown: unknown;
      try {
        db.write(id, settings());
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown), `names the settings and the field: ${place}`).toBe(
        `Error: [connector-config-secret] not saved: ${place} cannot be turned into plain JSON`,
      );
      expect(inspect(thrown, { depth: null, showHidden: true })).not.toContain("made-up-secret");
      expect(thrown).not.toHaveProperty("cause");
      expect(db.kv.get(`connector_config:${id}`)).toBe("{}");
    }
  });

  it("stores the text that JSON makes of the settings", () => {
    const odd = JSON.parse('{ "b": 1, "2": [null], "__proto__": { "a": 1 }, "": "x", "toString": 3 }');
    const values = [odd, { d: new Date(0), u: undefined, f: () => 1, n: NaN, l: [undefined] }, [1, { a: 1 }], new Map([[1, 2]]),
      new String("text"), new Number(7), new Boolean(false), "text", 7, null];
    for (const value of values) expect(JSON.stringify(seal("sketch", value))).toBe(JSON.stringify(value));
  });

  it("keeps a stored value that no longer opens when the field is blank or missing", () => {
    const db = makeFakeDb();
    db.write("nango", { secretKey: "stored" });
    db.write("palette", { colors: [{ id: "a", tint: "blue" }] });
    const before = [db.rawRow("nango"), db.rawRow("palette")];
    process.env.CINATRA_ENCRYPTION_KEY = ROTATED_KEY_HEX;
    for (const blank of [{}, { secretKey: "" }]) {
      db.write("nango", blank);
      db.write("palette", { colors: [{ id: "a", ...("secretKey" in blank && { tint: "" }) }] });
      expect([db.rawRow("nango"), db.rawRow("palette")]).toEqual(before);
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

  it("(c) a tampered sealed blob fails closed on read at the DB layer", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = makeFakeDb();
    const foreign = seal("nango", { secretKey: "x" }) as Record<string, unknown>;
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

describe("a declared field that holds no text", () => {
  // red-first-expect: counts as missing
  it.each(DECLARED)("%s %s: counts as missing at a read, and the read says so without the value", (id, path) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [head, leaf] = path.split("[].");
    const without = leaf ? { [head]: [{ label: "kept" }] } : { label: "kept" };
    for (const value of [7, true, false, 0, {}, [], ["no-text"], { nested: "no-text" }, [{ [head]: "no-text" }], { __enc: 1, iv: "no-text" }]) {
      warn.mockClear();
      const stored = rowWith(path, value);
      expect(unsealSecretFields(id, stored), `counts as missing: ${JSON.stringify(value)}`).toEqual({ value: without, decryptFailed: true });
      expect(warn.mock.calls).toEqual([[expect.stringContaining(`connector_config:${id}.${path}`)]]);
      expect(inspect(warn.mock.calls, { depth: null })).not.toContain("no-text");
      const db = makeFakeDb();
      db.kv.set(`connector_config:${id}`, JSON.stringify(stored));
      expect([db.read(id, {}), db.read(id, {})]).toEqual([without, without]);
    }
  });
});

describe("declared fields are encrypted and never printed", () => {
  it.each(DECLARED)("%s %s: stored sealed, and no log or error carries the value", (id, path) => {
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
    expect(inspect(refused, { depth: null })).not.toContain(secret);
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
    expect(inspect(thrown, { depth: null })).not.toContain(secret);
    expect(db.kv.get(`connector_config:${id}`)).toBe(before);
    expect(inspect(printed, { depth: null, maxStringLength: null })).toContain("dropping unreadable secret");
    expect(inspect(printed, { depth: null, maxStringLength: null })).not.toContain(secret);
  });
});

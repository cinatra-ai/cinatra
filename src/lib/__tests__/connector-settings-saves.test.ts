// The saves and reads of connector settings by the real functions of `database.ts`, over a
// stand-in for the table: what is stored, what a read answers, and a row that changes meanwhile.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { rows, compareAndSwap, afterRead, declared } = vi.hoisted(() => ({
  rows: new Map<string, string>(),
  compareAndSwap: vi.fn(),
  // Runs once after the next read of a row: another writer's change.
  afterRead: { run: undefined as (() => void) | undefined },
  // Invented connectors; the connection service has no declaration.
  declared: { folio: ["ink"], quill: ["ink"], rack: ["slots[].code"], badge: ["phrase"] } as Record<string, string[]>,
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
vi.mock("@/lib/database-metadata", () => ({
  compareAndSwapMetadataValueInternal: compareAndSwap,
  readRawMetadataStringInternal: (key: string) => readRow(key),
  writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => {
    if (rows.has(key)) return false;
    rows.set(key, JSON.stringify(value));
    return true;
  },
  writeMetadataValueIfGuardTokenHeldInternal: vi.fn(),
  safeParseJson: (raw: string, fallback: unknown) => {
    try {
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  readMetadataValueInternal: (key: string, fallback: unknown) => {
    const raw = readRow(key);
    return raw === null ? fallback : JSON.parse(raw);
  },
  writeMetadataValueInternal: (key: string, value: unknown) => rows.set(key, JSON.stringify(value)),
}));
// The test config replaces `@/lib/database` with a stub; load the real module by its path.
vi.mock("@/lib/database", async () => {
  const db = await vi.importActual<typeof import("../database")>("../database");
  return {
    readConnectorConfigFromDatabase: db.readConnectorConfigFromDatabase,
    writeConnectorConfigToDatabase: vi.fn(db.writeConnectorConfigToDatabase),
  };
});
import { encryptSecret } from "@/lib/instance-secrets";

import { readConnectorConfigFromDatabase as read, writeConnectorConfigToDatabase as write } from "@/lib/database";
import { updateConnectorConfigInDatabase } from "@/lib/connector-config-update";
import { provisionConnectorServiceSecret } from "@/lib/dev-instance-provisioning/provision-connector-service-secret";

/** The form of a stored encrypted value. Its text is random, so a test asks its form and what it opens to. */
const SEALED = { __enc: 1, ciphertext: expect.any(String), iv: expect.any(String) };
const stored = (id: string): unknown => JSON.parse(rows.get(`connector_config:${id}`)!);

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
    expect(stored("folio")).toEqual({ ink: SEALED });
    expect(read("folio", {})).toEqual({ ink: "black" });
    compareAndSwap.mockClear();
  }
  // The other write road refuses a row with declared fields.
  const before = rows.get(key);
  expect(() => updateConnectorConfigInDatabase("folio", () => ({ ink: "black" }))).toThrow("secret fields");
  expect(rows.get(key)).toBe(before);
});

it("removes a stored value on null and keeps it on a blank or missing field", () => {
  write("badge", { owner: "dummy-id", phrase: "dummy" });
  for (const next of [{}, { phrase: "" }, { phrase: undefined }]) {
    write("badge", next);
    expect(stored("badge")).toEqual({ phrase: SEALED });
    expect(read("badge", {})).toEqual({ phrase: "dummy" });
  }
  write("badge", { phrase: null });
  expect(stored("badge"), "null removes the stored value").toEqual({});
});

it("does not bring back a value removed while a blank field was being saved", () => {
  const key = "connector_config:badge";
  write("badge", { owner: "dummy-id", phrase: "dummy" });
  afterRead.run = () => rows.set(key, "{}");
  write("badge", { owner: "next-id", phrase: "" });
  expect(JSON.parse(rows.get(key)!)).toEqual({ owner: "next-id", phrase: "" });
});

it("keeps the secret of a row that another writer created during a blank save", () => {
  const key = "connector_config:badge";
  write("badge", { phrase: "dummy" });
  const created = rows.get(key)!;
  rows.clear();
  afterRead.run = () => rows.set(key, created);
  write("badge", { owner: "next-id", phrase: "" });
  expect(JSON.parse(rows.get(key)!)).toEqual({ owner: "next-id", phrase: JSON.parse(created).phrase });
});

it("asks the object of the caller once, and keeps the secret of the row that came in between", () => {
  const key = "connector_config:badge";
  const sealed = (text: string) => ({ __enc: 1, ...encryptSecret(text, `${key}.phrase`) });
  const between = sealed("dummy2");
  rows.set(key, JSON.stringify({ owner: "dummy-id", phrase: sealed("dummy") }));
  afterRead.run = () => rows.set(key, JSON.stringify({ owner: "between-id", phrase: between }));
  let asked = 0;
  // Blank keeps the stored secret, null removes it.
  write("badge", { owner: "next-id", get phrase() { return (asked += 1) === 1 ? "" : null; } });
  expect(compareAndSwap).toHaveBeenCalledTimes(2);
  expect(asked).toBe(1);
  expect(JSON.parse(rows.get(key)!)).toEqual({ owner: "next-id", phrase: between });
});

it("refuses the save and leaves the row when it changes at each of five tries", () => {
  const key = "connector_config:badge";
  write("badge", { owner: "dummy-id" });
  const before = rows.get(key);
  compareAndSwap.mockReturnValue(false);
  expect(() => write("badge", { owner: "next-id" })).toThrow("changed while it was being saved");
  expect(compareAndSwap).toHaveBeenCalledTimes(5);
  expect(rows.get(key)).toBe(before);
  expect(read("badge", {})).toEqual({ owner: "dummy-id" });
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

// red-first-expect: no fallback is kept
it.each(["folio", "other"])("keeps that no row is stored, and never the fallback of a caller: %s", (id) => {
  const key = `connector_config:${id}`;
  let asked = 0;
  const fallbacks: Array<[object, object]> = [
    [{ ink: "black" }, { ink: "black" }],
    [{ toJSON: () => ({ ink: "black" }) }, { ink: "black" }],
    [{ get ink() { return (asked += 1) === 1 ? "" : "black"; } }, { ink: expect.any(String) }],
    [{ size: 1 }, { size: 1 }],
  ];
  for (const [fallback, answer] of fallbacks) {
    rows.clear();
    globalThis.__cinatraConnectorConfigCache?.clear();
    expect(read(id, fallback)).toEqual(answer);
    expect(globalThis.__cinatraConnectorConfigCache?.get(key), "no fallback is kept").toEqual({ value: undefined, expiresAt: expect.any(Number) });
    // The table is not asked again, and another caller gets its own fallback.
    rows.set(key, JSON.stringify({ size: 9 }));
    expect(read(id, { size: 2 })).toEqual({ size: 2 });
  }
});

it("encrypts the fields that a save names as they were named when it was called", () => {
  const secretFields = ["ink"];
  write("other", { toJSON: () => { secretFields.length = 0; return { ink: "black" }; } }, { secretFields });
  expect(stored("other")).toEqual({ ink: SEALED });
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
  // Nor does the change get one in through the settings it is given.
  const ownNote = { __enc: 1, ...encryptSecret("black", 'connector_config_entry:["other","pages","note"]') };
  rows.set(key, JSON.stringify({ ink: "old", pages: [{ id: "a", note: "old" }] }));
  const unchanged = rows.get(key);
  type Given = { ink?: unknown; pages: Array<{ note?: unknown }> };
  const inPlace: Array<[(given: Given) => void, string]> = [
    [(given) => { given.ink = ink; }, "ink"],
    [(given) => { given.pages[0].note = ownNote; }, "pages[].note"],
    [(given) => { given.pages.push({ note: ownNote }); }, "pages[].note"],
  ];
  for (const [put, path] of inPlace) {
    const answer = (given: object) => { put(given as Given); return given as Record<string, unknown>; };
    expect(() => updateConnectorConfigInDatabase("other", answer)).toThrow(`connector_config:other.${path} was not accepted`);
    expect(rows.get(key)).toBe(unchanged);
  }
  // A change that has to run again gets the row as it is then, not what it wrote into the first one.
  const sizes: unknown[] = [];
  rows.set(key, JSON.stringify({ size: 1 }));
  afterRead.run = () => rows.set(key, JSON.stringify({ size: 5 }));
  updateConnectorConfigInDatabase("other", (given) => {
    sizes.push(given.size);
    given.size = Number(given.size) + 1;
    return given;
  });
  expect(sizes).toEqual([1, 5]);
  expect(stored("other")).toEqual({ size: 6 });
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
  expect(stored("rack")).toEqual({ slots: [{ id: "a", code: SEALED }] });
  expect(read("rack", {})).toEqual({ slots: [{ id: "a", code: "blue" }] });
});

// red-first-expect: the entries of a list are encrypted
it("encrypts the entries of a list, and a blank save keeps their values", () => {
  write("rack", { slots: [{ id: "a", code: "black" }, { id: "b", code: "blue" }] });
  expect(stored("rack"), "the entries of a list are encrypted").toEqual({ slots: [{ id: "a", code: SEALED }, { id: "b", code: SEALED }] });
  write("rack", { slots: [{ id: "b", code: "" }, { id: "a" }] });
  expect(stored("rack")).toEqual({ slots: [{ id: "b", code: SEALED }, { id: "a", code: SEALED }] });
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
  // A later save of the settings that names no field keeps it encrypted.
  write("nango", { ...read("nango", {}), serverUrl: "https://two.example" });
  expect(stored("nango")).toMatchObject({ secretKey: SEALED, serverUrl: "https://two.example" });
  expect(read("nango", {})).toMatchObject({ ...input, serverUrl: "https://two.example" });
});

describe("settings without a declaration", () => {
  const key = "connector_config:other";
  const secretFields = ["ink", "pages[].note"];
  const row = { ink: "black", size: 1, pages: [{ id: "a", note: "blue" }, { id: "b", note: "green" }] };
  const sealedRow = { ink: SEALED, size: 1, pages: [{ id: "a", note: SEALED }, { id: "b", note: SEALED }] };
  const forget = () => globalThis.__cinatraConnectorConfigCache?.clear();
  const cached = () => globalThis.__cinatraConnectorConfigCache?.get(key)?.value;
  const first: Array<[string, () => void]> = [
    ["an earlier save named the fields", () => write("other", row, { secretFields })],
    ["an earlier image declared the fields", () => {
      declared.other = secretFields;
      write("other", row);
      delete declared.other;
    }],
  ];
  afterEach(() => void delete declared.other);

  it.each(first)("a save of what was read keeps them encrypted: %s", (_name, save) => {
    for (const isKept of [true, false]) {
      rows.clear();
      save();
      expect(stored("other")).toEqual(sealedRow);
      const settings = read("other", {});
      expect(settings).toEqual(row);
      if (!isKept) forget();
      write("other", { ...(settings as typeof row), size: 2 });
      expect(stored("other"), "what was encrypted stays encrypted").toEqual({ ...sealedRow, size: 2 });
      expect(cached()).toEqual(stored("other"));
      expect(read("other", {})).toEqual({ ...row, size: 2 });
    }
  });

  // red-first-expect: a new value there is encrypted too
  it("a save treats such a field, and the field in each entry of such a list, like a declared one", () => {
    write("other", row, { secretFields });
    write("other", { ink: "red", pages: [{ id: "b" }, { id: "c", note: "grey" }, { id: "a", note: "" }] });
    expect(stored("other"), "a new value there is encrypted too").toEqual({ ink: SEALED, pages: [{ id: "b", note: SEALED }, { id: "c", note: SEALED }, { id: "a", note: SEALED }] });
    expect(read("other", {})).toEqual({ ink: "red", pages: [{ id: "b", note: "green" }, { id: "c", note: "grey" }, { id: "a", note: "blue" }] });
    // null removes the values; the row then holds none, and the next save stores what it is given.
    write("other", { ink: null, pages: [{ id: "b", note: null }] });
    expect(stored("other")).toEqual({ pages: [{ id: "b" }] });
    write("other", { ink: "white" });
    expect(stored("other")).toEqual({ ink: "white" });
  });

  it("a value that cannot be opened stays as it is stored when the settings that were read are saved", () => {
    write("other", row, { secretFields });
    const before = stored("other") as object;
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "abcdef0123456789".repeat(4));
    const settings = read("other", {});
    expect(settings).toEqual({ size: 1, pages: [{ id: "a" }, { id: "b" }] });
    write("other", { ...settings, size: 2 });
    expect(stored("other")).toEqual({ ...before, size: 2 });
  });

  it("a save with a wrong form there is refused and leaves the row and what a read answers", () => {
    write("other", row, { secretFields });
    const before = rows.get(key);
    const cases: Array<[unknown, string]> = [
      [{ ...row, ink: 7 }, `at ${key}.ink was not accepted`],
      [{ ...row, pages: [{ id: "a", note: ["blue"] }] }, `at ${key}.pages[].note was not accepted`],
      [{ ...row, pages: "blue" }, `at ${key}.pages was not accepted`],
      [{ ...row, pages: ["blue"] }, `at ${key}.pages was not accepted`],
      ["black", `the settings ${key} were not accepted`],
      [["black"], `the settings ${key} were not accepted`],
    ];
    for (const [settings, message] of cases) {
      expect(() => write("other", settings)).toThrow(message);
      expect(rows.get(key)).toBe(before);
      expect(read("other", {})).toEqual(row);
    }
    // null as a whole has no wrong form.
    write("other", null);
    expect(rows.get(key)).toBe("null");
  });

  it("an entry without an id, or with one that another has too, brings its values again", () => {
    write("other", row, { secretFields });
    write("other", { pages: [{ note: "red" }, { id: "a" }, { id: "a", note: "grey" }] });
    expect(stored("other")).toEqual({ ink: SEALED, pages: [{ note: SEALED }, { id: "a" }, { id: "a", note: SEALED }] });
    expect(read("other", {})).toEqual({ ink: "black", pages: [{ note: "red" }, { id: "a" }, { id: "a", note: "grey" }] });
  });

  it("a save encrypts a given value also when another writer removed the encrypted one while it ran", () => {
    for (const meanwhile of ["{}", undefined]) {
      write("other", { ink: "black" }, { secretFields });
      afterRead.run = () => void (meanwhile ? rows.set(key, meanwhile) : rows.delete(key));
      write("other", { ink: "red" });
      expect(stored("other")).toEqual({ ink: SEALED });
      expect(cached()).toEqual(stored("other"));
      expect(read("other", {})).toEqual({ ink: "red" });
    }
  });

  it("a save replaces a stored text that is no JSON, and is refused when the row changes at each of five tries", () => {
    rows.set(key, "{");
    write("other", { size: 1 });
    expect(stored("other")).toEqual({ size: 1 });
    compareAndSwap.mockClear();
    compareAndSwap.mockReturnValue(false);
    expect(() => write("other", { size: 2 })).toThrow("changed while it was being saved");
    expect(compareAndSwap).toHaveBeenCalledTimes(5);
    expect(stored("other")).toEqual({ size: 1 });
  });

  // red-first-expect: encrypted as in the row that came in between
  it("a save encrypts a field that another writer stored encrypted while it ran", () => {
    write("other", { ink: "black" }, { secretFields });
    const between = rows.get(key)!;
    for (const before of [JSON.stringify({ ink: "open" }), undefined]) {
      rows.clear();
      forget();
      if (before) rows.set(key, before);
      afterRead.run = () => rows.set(key, between);
      write("other", { ink: "red", size: 2 });
      expect(stored("other"), "encrypted as in the row that came in between").toEqual({ ink: SEALED, size: 2 });
      expect(cached()).toEqual(stored("other"));
      expect(read("other", {})).toEqual({ ink: "red", size: 2 });
    }
  });
});

describe("what a save does with a secret", () => {
  type Part = { code?: unknown };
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
        expect(stored(id)).toEqual(row(what === "given" || kept ? { code: SEALED } : none));
      }
    }
  });
});

// red-first-expect: keeps what is stored at the save
it("a blank provisioned secret keeps what is stored at the save", () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  const key = "connector_config:nango";
  const row = (text: string) => ({ secretKey: { __enc: 1, ...encryptSecret(text, `${key}.secretKey`) }, serverUrl: "https://one.example" });
  const cases: Array<[object, object]> = [
    [row("dummy-1"), { secretKey: "dummy-1" }],
    [row("dummy-2"), { secretKey: "dummy-2" }],
    [{ serverUrl: "https://one.example" }, {}],
  ];
  for (const secretKey of [undefined, "", "  "]) {
    for (const [meanwhile, secret] of cases) {
      rows.set(key, JSON.stringify(row("dummy-1")));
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
  const before = rows.get("connector_config:nango");
  for (const input of [settings, { serverUrl: settings.serverUrl }, { secretKey: "" }, {}]) {
    expect(provisionConnectorServiceSecret(input)).toEqual({ written: false, secretKeyOnFile: true, serverUrl: settings.serverUrl });
    expect(rows.get("connector_config:nango")).toBe(before);
  }
  expect(provisionConnectorServiceSecret({ secretKey: "dummy-next" }).written).toBe(true);
  expect(read("nango", {})).toMatchObject({ ...settings, secretKey: "dummy-next" });
});

it("refuses a save without a usable encryption key, and leaves the row and what a read answers", () => {
  write("folio", { ink: "black", size: 1 });
  write("rack", { slots: [{ id: "a", code: "blue" }] });
  const before = new Map(rows);
  for (const key of [undefined, "too-short"]) {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", key);
    expect(() => write("folio", { ink: "red", size: 2 })).toThrow("CINATRA_ENCRYPTION_KEY");
    expect(() => write("rack", { slots: [{ id: "a", code: "red" }] })).toThrow("CINATRA_ENCRYPTION_KEY");
    expect(rows).toEqual(before);
  }
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "0123456789abcdef".repeat(4));
  expect(read("folio", {})).toEqual({ ink: "black", size: 1 });
  expect(read("rack", {})).toEqual({ slots: [{ id: "a", code: "blue" }] });
});

// red-first-expect: nothing is written
it("refuses settings of which JSON makes nothing, on both write roads, and leaves the row", () => {
  for (const id of ["folio", "rack", "other"]) {
    const key = `connector_config:${id}`;
    for (const before of [undefined, JSON.stringify({ size: 1 })]) {
      for (const nothing of [undefined, () => 1, { size: 2, toJSON: () => undefined }]) {
        rows.clear();
        if (before) rows.set(key, before);
        globalThis.__cinatraConnectorConfigCache?.clear();
        let error: unknown;
        try {
          write(id, nothing);
        } catch (thrown) {
          error = thrown;
        }
        expect(String(error), "nothing is written").toBe(`Error: [connector-config-secret] not saved: the settings ${key} cannot be turned into plain JSON`);
        if (id === "other") expect(() => updateConnectorConfigInDatabase(id, () => nothing as never)).toThrow("cannot be turned into plain JSON");
        expect([...rows]).toEqual(before ? [[key, before]] : []);
        expect(compareAndSwap).not.toHaveBeenCalled();
        expect(read(id, "none")).toEqual(before ? { size: 1 } : "none");
      }
    }
  }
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

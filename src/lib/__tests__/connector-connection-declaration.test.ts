// cinatra#5317 — the five optional fields a connector declares about its tools
// and its connection reach core on every road: the manifest generator (a source
// checkout and the packages built into the image), the install road, the runtime
// package store and the reader. Every package here is made up. The generator and
// the install road refuse a wrong value with the same sentence.
//
// The tests that hold without the change too (a connector that declares nothing,
// a sound one, another kind):
// red-first-pin: the generator carries nothing for a connector that declares none of the fields
// red-first-pin: the generator does not read the fields of a package of another kind
// red-first-pin: installs a connector that declares none of the fields
// red-first-pin: installs a connector that declares prefixes, a source and a configuration flag
// red-first-pin: installs a connector that declares no tools
// red-first-pin: installs a package of another kind, whose fields are not read
// red-first-pin: a store record carries no field for a connector that declares none

import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { socialProviders } from "better-auth/social-providers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const BUILT_IN = "@made-up/built-in-connector";
const BUILT_IN_NO_TOOLS = "@made-up/built-in-no-tools-connector";
const BUILT_IN_WRONG = "@made-up/built-in-wrong-connector";

const generatedWrites = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes("/src/lib/generated/")) return generatedWrites(...args);
      return fs.writeFileSync(...args);
    },
  };
});

const inventory = vi.hoisted(() => ({
  extensions: [] as Record<string, unknown>[],
  /** The packages on disk that declare secret fields for this settings id are left out. */
  leaveOut: "",
}));
// The generator refuses a tree without the system extensions, so the made-up package joins the real inventory.
vi.mock("../../../scripts/extensions/inventory.mjs", async (importOriginal) => {
  const actual = await importOriginal<{ buildInventory: () => Promise<{ extensions: unknown[] }> }>();
  return {
    ...actual,
    buildInventory: async () => {
      const real = await actual.buildInventory();
      const kept = (real.extensions as { dir: string }[]).filter(({ dir }) => {
        const { cinatra } = JSON.parse(readFileSync(path.resolve(REPO_ROOT, dir, "package.json"), "utf8"));
        return !inventory.leaveOut || !Object.hasOwn(cinatra?.secretSettingsFields ?? {}, inventory.leaveOut);
      });
      return { ...real, extensions: [...kept, ...inventory.extensions] };
    },
  };
});

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {
    "@made-up/built-in-connector": { mcpPrimitivePrefixes: ["built_in_"], consumesConnectionFrom: "@other-vendor/mail-connector" },
    "@made-up/built-in-no-tools-connector": { mcpPrimitivePrefixes: [] },
    "@made-up/built-in-wrong-connector": { mcpPrimitivePrefixes: "built_in_" },
  },
}));

import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import * as generator from "../../../scripts/extensions/generate-extension-manifest.mjs";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { discoverStoreRecordsV2 } from "@/lib/extension-store-io";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const NAME = "@made-up/probe-connector";
const DECLARED = {
  mcpPrimitivePrefixes: ["probe_", "probe_admin_"],
  consumesConnectionFrom: "@other-vendor/mail-connector",
  connectionConfigurationOnly: false,
};

const KEYS = { connectionKeys: ["probeMail", "probeMailOauth"] };

const WRONG_OUTSIDE_SYSTEMS = [
  "probe", 7, false, null, [], {}, { name: 7 }, { name: "" }, { name: " \t" },
  { name: "probe", ordinaryWord: "false" }, { name: "probe", ordinaryWord: null },
  { name: "probe", extra: true },
].map((outsideSystem) => ({
  what: `cinatra.outsideSystem ${JSON.stringify(outsideSystem)}`,
  cinatra: { outsideSystem },
  sentence: `cinatra.outsideSystem must be {"name": a non-empty string, "ordinaryWord": true or false}, the second optional, such as {"name":"examplecrm"}; it is ${JSON.stringify(outsideSystem)}.`,
}));

const KNOWN = Object.keys(socialProviders)[0];
const UNKNOWN = "probe-unknown";
const METHODS = { signInMethods: [KNOWN] };

const WRONG: { what: string; cinatra: Record<string, unknown>; sentence: string }[] = [
  ...WRONG_OUTSIDE_SYSTEMS,
  ...["probe", [], null, [""], [7], ["Probe"], ["probe id"], ["probe/id"], ["-probe"], ["probe_id"]].map((signInMethods) => ({
    what: `sign-in methods given as ${JSON.stringify(signInMethods)}`,
    cinatra: { signInMethods },
    sentence: `cinatra.signInMethods must be a non-empty list of sign-in method ids in lower-case letters, digits and hyphens, starting with a letter or digit, such as ["example"], but it is ${JSON.stringify(signInMethods)}.`,
  })),
  {
    what: "a sign-in method named twice",
    cinatra: { signInMethods: ["probe", "probe"] },
    sentence: 'cinatra.signInMethods must name each id once, but it is ["probe","probe"].',
  },
  {
    what: "connection keys that are not in a list",
    cinatra: { connectionKeys: "probeMail" },
    sentence: 'cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is "probeMail".',
  },
  {
    what: "an empty connection key",
    cinatra: { connectionKeys: ["probeMail", ""] },
    sentence: 'cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is ["probeMail",""].',
  },
  {
    what: "a connection key that is no string",
    cinatra: { connectionKeys: [7] },
    sentence: 'cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is [7].',
  },
  {
    what: "a connection key named twice",
    cinatra: { connectionKeys: ["probeMail", "probeMail"] },
    sentence: 'cinatra.connectionKeys must name each key once; it is ["probeMail","probeMail"].',
  },
  {
    what: "a prefix that is not in a list",
    cinatra: { mcpPrimitivePrefixes: "probe_" },
    sentence: 'cinatra.mcpPrimitivePrefixes must be a list of non-empty strings, such as ["example_"], or [] for a connector without tools; it is "probe_".',
  },
  {
    what: "an empty prefix",
    cinatra: { mcpPrimitivePrefixes: ["probe_", ""] },
    sentence: 'cinatra.mcpPrimitivePrefixes must be a list of non-empty strings, such as ["example_"], or [] for a connector without tools; it is ["probe_",""].',
  },
  {
    what: "a prefix list of null",
    cinatra: { mcpPrimitivePrefixes: null },
    sentence: 'cinatra.mcpPrimitivePrefixes must be a list of non-empty strings, such as ["example_"], or [] for a connector without tools; it is null.',
  },
  {
    what: "a connection source without its scope",
    cinatra: { consumesConnectionFrom: "mail-connector" },
    sentence: 'cinatra.consumesConnectionFrom must be the full package name of a connector, such as "@example/mail-connector"; it is "mail-connector".',
  },
  {
    what: "itself as the connection source",
    cinatra: { consumesConnectionFrom: NAME },
    sentence: `cinatra.consumesConnectionFrom must name another connector; "${NAME}" is this package itself.`,
  },
  {
    what: "a configuration-only flag that is no boolean",
    cinatra: { connectionConfigurationOnly: "true" },
    sentence: 'cinatra.connectionConfigurationOnly must be true or false; it is "true".',
  },
];

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
afterEach(() => {
  inventory.extensions = [];
  inventory.leaveOut = "";
  generatedWrites.mockClear();
  vi.restoreAllMocks();
});

function manifest(kind: string, cinatra: Record<string, unknown>, name = NAME): string {
  return JSON.stringify({ name, version: "1.0.0", cinatra: { kind, ...cinatra } });
}

function madeUpPackage(kind: string, cinatra: Record<string, unknown>, name = NAME): string {
  const dir = mkdtempSync(path.join(tmpdir(), "connector-connection-"));
  roots.push(dir);
  writeFileSync(path.join(dir, "package.json"), manifest(kind, cinatra, name));
  // cinatra#5421: the install runs the manifest rules, which ask a connector for its access declaration.
  if (kind === "connector") {
    mkdirSync(path.join(dir, "cinatra"));
    writeFileSync(path.join(dir, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }));
  }
  return dir;
}

type GeneratedRecord = { packageName: string; connectorConnectionDeclaration?: unknown };

/** The generator's record of one made-up package on disk. */
async function generate(kind: string, cinatra: Record<string, unknown>): Promise<GeneratedRecord> {
  const dir = path.relative(REPO_ROOT, madeUpPackage(kind, cinatra));
  inventory.extensions = [{ name: NAME, scope: "made-up", kind, version: "1.0.0", dir }];
  const { records } = (await generator.buildManifest()) as unknown as { records: GeneratedRecord[] };
  const own = records.filter((r) => r.packageName === NAME);
  expect(own).toHaveLength(1);
  return own[0];
}

/** Install one made-up package; the error, or null, and the durable steps begun. */
async function install(kind: string, cinatra: Record<string, unknown>) {
  const storeDir = madeUpPackage(kind, cinatra);
  const integrity = sriForBytes(Buffer.from("made-up-tarball"));
  let begun = 0;
  let error: Error | null = null;
  try {
    await installExtensionFromRegistry(
      { packageName: NAME, version: "1.0.0", orgId: null },
      {
        ...makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: async () => ({ storeDir, digest: "dgst", integrity, contentHash: "ch" }),
        beginInstallOp: async () => {
          begun += 1;
        },
      },
    );
  } catch (err) {
    error = err as Error;
  }
  return { begun, error };
}

type Reader = (packageName: string, record?: object) => Promise<unknown>;

async function reader(): Promise<Reader> {
  const readerPath = "@/lib/connector-connection-declaration";
  const loaded = (await import(/* @vite-ignore */ readerPath).catch(() => ({}))) as Record<string, unknown>;
  expect(typeof loaded.readDeclaredConnectorConnection, "core has a reader of the declared fields").toBe("function");
  return loaded.readDeclaredConnectorConnection as Reader;
}

describe("the manifest generator", () => {
  it("the generator carries the three declared fields of a connector", async () => {
    expect((await generate("connector", DECLARED)).connectorConnectionDeclaration).toEqual(DECLARED);
  });

  it("the generator carries an empty prefix list, which is not the same as no field", async () => {
    expect((await generate("connector", { mcpPrimitivePrefixes: [] })).connectorConnectionDeclaration).toEqual({ mcpPrimitivePrefixes: [] });
  });

  it("the generator carries the declared sign-in methods", async () => {
    const fields = { ...DECLARED, ...KEYS, signInMethods: ["probe", "2-example"] };
    expect((await generate("connector", fields)).connectorConnectionDeclaration).toEqual(fields);
  });

  it("the generator carries the connection keys a connector declares", async () => {
    expect((await generate("connector", { ...DECLARED, ...KEYS })).connectorConnectionDeclaration).toEqual({ ...DECLARED, ...KEYS });
  });

  it("the generator carries the outside system with or without ordinaryWord", async () => {
    for (const outsideSystem of [{ name: "examplecrm" }, { name: "probe", ordinaryWord: true }, { name: "probe", ordinaryWord: false }]) {
      expect((await generate("connector", { outsideSystem })).connectorConnectionDeclaration).toEqual({ outsideSystem });
    }
  });

  it("the generator carries nothing for a connector that declares none of the fields", async () => {
    expect((await generate("connector", {})).connectorConnectionDeclaration).toBeUndefined();
  });

  it("the generator does not read the fields of a package of another kind", async () => {
    expect((await generate("skill", { mcpPrimitivePrefixes: "probe_" })).connectorConnectionDeclaration).toBeUndefined();
  });

  it("the generated map lists only the connectors that declare a field", () => {
    const emit = (generator as unknown as Record<string, unknown>).emitConnectorConnectionDeclarations;
    expect(typeof emit).toBe("function");
    const body = (emit as (records: GeneratedRecord[]) => string)([
      { packageName: "@made-up/quiet-connector" },
      { packageName: NAME, connectorConnectionDeclaration: DECLARED },
    ]);
    expect(body).toBe(`  ${JSON.stringify(NAME)}: ${JSON.stringify(DECLARED)},\n`);
    expect((emit as (records: GeneratedRecord[]) => string)([{ packageName: NAME }])).toBe("");
  });
});

describe("the install road", () => {
  it("installs a connector that declares none of the fields", async () => {
    expect(await install("connector", {})).toEqual({ begun: 1, error: null });
  });

  it("installs a connector that declares prefixes, a source and a configuration flag", async () => {
    expect(await install("connector", DECLARED)).toEqual({ begun: 1, error: null });
  });

  it("installs a connector that declares no tools", async () => {
    expect(await install("connector", { mcpPrimitivePrefixes: [] })).toEqual({ begun: 1, error: null });
  });

  it("installs a connector that declares its connection keys", async () => {
    expect(await install("connector", { ...DECLARED, ...KEYS })).toEqual({ begun: 1, error: null });
  });

  // red-first-pin: installs a connector that names its outside system
  it("installs a connector that names its outside system", async () => {
    expect(await install("connector", { outsideSystem: { name: "examplecrm" } })).toEqual({ begun: 1, error: null });
  });

  // red-first-pin: installs a connector that declares a known sign-in method
  it("installs a connector that declares a known sign-in method", async () => {
    expect(await install("connector", METHODS)).toEqual({ begun: 1, error: null });
  });

  it("refuses an unknown sign-in method before installation begins", async () => {
    const installed = await install("connector", { signInMethods: [UNKNOWN] });
    expect(installed.begun).toBe(0);
    expect(installed.error?.message).toContain(
      `[manifest.connector-connection-fields] package.json: "${UNKNOWN}" is not a sign-in method this Cinatra knows.`,
    );
  });

  it("refuses the whole list when one sign-in method is unknown", async () => {
    const installed = await install("connector", { signInMethods: [KNOWN, UNKNOWN] });
    expect(installed.begun).toBe(0);
    expect(installed.error?.message).toContain(UNKNOWN);
  });

  it("installs a package of another kind, whose fields are not read", async () => {
    // A skill: the manifest rules refuse an artifact that carries a key of another kind (cinatra#5421).
    expect(await install("skill", { mcpPrimitivePrefixes: "probe_" })).toEqual({ begun: 1, error: null });
  });

  it("refuses an artifact that carries a field of a connector, by the manifest rules (cinatra#5421)", async () => {
    const installed = await install("artifact", { mcpPrimitivePrefixes: "probe_" });
    expect(installed.error?.message ?? "installed").toContain("manifest.artifact-extraneous-keys");
    expect(installed.begun).toBe(0);
  });
});

describe("a wrong value", () => {
  for (const w of WRONG) {
    it(`the install road and the generator refuse ${w.what} with the same sentence`, async () => {
      const installed = await install("connector", w.cinatra);
      expect(installed.error?.message ?? "installed").toContain(w.sentence);
      expect(installed.error?.message).toContain(NAME);
      expect(installed.error?.message).not.toContain("is not a sign-in method this Cinatra knows");
      expect(installed.begun).toBe(0);
      const generated = await generate("connector", w.cinatra).then(
        () => "generated",
        (err: Error) => err.message,
      );
      expect(generated).toContain(w.sentence);
      expect(generated).toContain(NAME);
    });
  }
});

describe("the runtime package store", () => {
  async function discover(cinatra: Record<string, unknown>) {
    const root = mkdtempSync(path.join(tmpdir(), "connector-connection-store-"));
    roots.push(root);
    const dir = path.join(root, "connector", "@made-up", "probe-connector", "a".repeat(128));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), manifest("connector", cinatra));
    const records = await discoverStoreRecordsV2(root);
    expect(records.map((r) => r.packageName)).toEqual([NAME]);
    return records[0] as (typeof records)[number] & { connectorConnectionDeclaration?: unknown };
  }

  it("a store record carries the declared fields of its own manifest", async () => {
    expect((await discover(DECLARED)).connectorConnectionDeclaration).toEqual(DECLARED);
  });

  it("a store record carries the declared sign-in methods", async () => {
    expect((await discover(METHODS)).connectorConnectionDeclaration).toEqual(METHODS);
  });

  // red-first-pin: the reader does not hand out sign-in methods
  it("the reader does not hand out sign-in methods", async () => {
    const read = await reader();
    const record = await discover({ ...DECLARED, ...METHODS });
    expect(await read(NAME, record)).not.toHaveProperty("signInMethods");
  });

  it("a store record carries the connection keys of its own manifest", async () => {
    expect((await discover(KEYS)).connectorConnectionDeclaration).toEqual(KEYS);
  });

  it("a store record carries the outside system of its own manifest", async () => {
    const outsideSystem = { name: "probe", ordinaryWord: true };
    expect((await discover({ outsideSystem })).connectorConnectionDeclaration).toEqual({ outsideSystem });
  });

  for (const w of WRONG_OUTSIDE_SYSTEMS) {
    it(`the reader refuses a store record declaring ${w.what}`, async () => {
      const read = await reader();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(await read(NAME, await discover({ ...DECLARED, ...w.cinatra }))).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(w.sentence));
    });
  }

  it("the reader does not hand out the connection keys: core does not read them yet", async () => {
    const read = await reader();
    expect(await read(NAME, await discover({ ...DECLARED, ...KEYS }))).toEqual({
      mcpPrimitivePrefixes: ["probe_", "probe_admin_"],
      consumesConnectionFrom: { packageName: "@other-vendor/mail-connector", connectorKey: "mail-connector" },
      connectionConfigurationOnly: false,
    });
  });

  it("a store record carries no field for a connector that declares none", async () => {
    expect("connectorConnectionDeclaration" in (await discover({}))).toBe(false);
  });

  it("the reader reads an installed connector from its store record", async () => {
    const read = await reader();
    expect(await read(NAME, await discover(DECLARED))).toEqual({
      mcpPrimitivePrefixes: ["probe_", "probe_admin_"],
      consumesConnectionFrom: { packageName: "@other-vendor/mail-connector", connectorKey: "mail-connector" },
      connectionConfigurationOnly: false,
    });
  });

  it("the reader tells an empty prefix list from a field that is not declared", async () => {
    const read = await reader();
    expect(await read(NAME, await discover({ mcpPrimitivePrefixes: [] }))).toMatchObject({ mcpPrimitivePrefixes: [] });
    expect(await read(NAME, await discover({ connectionConfigurationOnly: true }))).toEqual({
      mcpPrimitivePrefixes: null,
      consumesConnectionFrom: null,
      connectionConfigurationOnly: true,
    });
  });

  it("the reader hands out a copy of the prefix list, never the list of the record", async () => {
    const read = await reader();
    const record = await discover(DECLARED);
    const handedOut = (await read(NAME, record)) as { mcpPrimitivePrefixes: string[] };
    handedOut.mcpPrimitivePrefixes.push("added_by_a_caller_");
    expect(record.connectorConnectionDeclaration).toEqual(DECLARED);
  });
});

describe("the reader of a connector built into the image", () => {
  it("reads the generated map, and the connector key of a package of any scope", async () => {
    const read = await reader();
    expect(await read(BUILT_IN)).toEqual({
      mcpPrimitivePrefixes: ["built_in_"],
      consumesConnectionFrom: { packageName: "@other-vendor/mail-connector", connectorKey: "mail-connector" },
      connectionConfigurationOnly: null,
    });
    expect(await read("@made-up/unknown-connector")).toBeNull();
  });

  it("reads an empty prefix list from the generated map as no tools, not as not declared", async () => {
    const read = await reader();
    expect(await read(BUILT_IN_NO_TOOLS)).toEqual({
      mcpPrimitivePrefixes: [],
      consumesConnectionFrom: null,
      connectionConfigurationOnly: null,
    });
  });

  it("an installed version that declares nothing is not answered by the built-in one", async () => {
    const read = await reader();
    expect(await read(BUILT_IN, { packageName: BUILT_IN })).toBeNull();
  });

  it("a wrong declaration is reported and read as not declared", async () => {
    const read = await reader();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await read(BUILT_IN_WRONG)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cinatra.mcpPrimitivePrefixes must be a list of non-empty strings"));
  });
});

describe("cinatra.secretSettingsFields", () => {
  // red-first-expect: image settings paths
  it("collects settings from the package manifest before emission", async () => {
    const dir = madeUpPackage("connector", { secretSettingsFields: { quill: ["ink"] } });
    inventory.extensions = [{
      name: NAME, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, dir),
    }];
    const result = await generator.buildManifest();
    expect(Reflect.get(result, "secretSettings"), "image settings paths").toMatchObject({
      quill: ["ink"],
    });
  });

  // red-first-expect: invalid secret declaration reached emission
  it.each([
    null, [], { Bad: ["ink"] }, { quill: [] }, { quill: ["ink", "ink"] },
    { quill: ["ink.dot"] }, { unused: ["ink"], quill: ["tips[].color.more"] },
    { quill: ["tips[0].color"] }, { quill: [1] }, { quill: "ink" },
  ].map(value => ({ value })))(
    "refuses $value", async ({ value }) => {
      const error = await generate("connector", { secretSettingsFields: value }).then(
        () => "generated", (err: Error) => err.message,
      );
      expect(error, "invalid secret declaration reached emission").toContain("secretSettingsFields");
    },
  );

  it.each(["agent", "artifact", "skill"])("is refused in a package of the kind %s", async (kind) => {
    await expect(generate(kind, { secretSettingsFields: { quill: ["ink"] } })).rejects.toThrow(
      `${NAME} cinatra.secretSettingsFields can be declared only by a connector; the kind of this package is "${kind}".`,
    );
  });

  it("combines and sorts the distinct fields from two packages for one id", async () => {
    inventory.extensions = [NAME, "@made-up/second-connector"].map((name, index) => {
      const paths = index === 0 ? ["tips[].color", "ink"] : ["ink", "cap"];
      const dir = madeUpPackage("connector", { secretSettingsFields: { quill: paths, rack: ["slots[].code"] } }, name);
      return { name, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, dir) };
    });
    // A path in the entries of a list is not used yet, so it is not in the map.
    const secretSettings = Reflect.get(await generator.buildManifest(), "secretSettings");
    expect(secretSettings).toMatchObject({ quill: ["cap", "ink"] });
    expect(secretSettings).not.toHaveProperty("rack");
  });

  it("refuses a name that is a field in one package and a list in another", async () => {
    inventory.extensions = [NAME, "@made-up/second-connector"].map((name, index) => {
      const dir = madeUpPackage("connector", { secretSettingsFields: { quill: index === 0 ? ["tips[].color"] : ["tips"] } }, name);
      return { name, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, dir) };
    });
    await expect(generator.buildManifest()).rejects.toThrow("quill: tips is both a field and the head of a list");
  });

  // red-first-expect: the field of core's own row
  it("holds the field of core's own Google sign-in row and judges what a package adds", async () => {
    inventory.leaveOut = "google_oauth";
    inventory.extensions = [];
    const alone = await generator.buildManifest();
    expect(Reflect.get(alone, "secretSettings"), "the field of core's own row").toMatchObject({ google_oauth: ["clientSecret"] });
    const adding = (paths: string[]) => {
      const dir = madeUpPackage("connector", { secretSettingsFields: { google_oauth: paths } });
      inventory.extensions = [{ name: NAME, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, dir) }];
      return generator.buildManifest();
    };
    expect(Reflect.get(await adding(["other"]), "secretSettings")).toMatchObject({ google_oauth: ["clientSecret", "other"] });
    await expect(adding(["clientSecret[].value"])).rejects.toThrow("google_oauth: clientSecret is both a field and the head of a list");
  });

  // red-first-expect: the generated map
  it("the generated map holds what the pinned packages declare", { timeout: 120_000 }, async () => {
    // Read by the shared reader at each pinned commit, without the generator. Core's own row comes first.
    const expected: Record<string, string[]> = { google_oauth: ["clientSecret"] };
    const absent: string[] = [];
    for (const { name, sha } of pinnedPacks(REPO_ROOT)) {
      let dir: string;
      try {
        dir = packCheckout(REPO_ROOT, name, sha).dir;
      } catch (error) {
        if (!String(error).includes("is not checked out at")) throw error;
        absent.push(name);
        continue;
      }
      const entry = packFiles(dir, sha, name).find(({ rel }) => rel === "package.json");
      const declared: Record<string, string[]> = readPinnedJson(dir, sha, entry, name).cinatra?.secretSettingsFields ?? {};
      for (const [id, paths] of Object.entries(declared)) {
        const fields = paths.filter((field) => !field.includes("[]"));
        if (fields.length > 0) expected[id] = [...new Set([...(expected[id] ?? []), ...fields])].sort();
      }
    }
    // Packages are absent only all together: a tree with the required ones alone.
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8"));
    const required = lock.packages.map(({ packageName }: { packageName: string }) => packageName);
    const optional = pinnedPacks(REPO_ROOT).map(({ name }) => name).filter((name) => !required.includes(name));
    expect(absent).toEqual(absent.length > 0 ? optional : []);
    const { GENERATED_SECRET_SETTINGS: map } = await import("@/lib/generated/agent-bindings");
    expect(map, "the generated map").toMatchObject({ nango: ["secretKey"], google_oauth: ["clientSecret"] });
    expect(map).toEqual(expected);
    inventory.extensions = [];
    expect({ ...(Reflect.get(await generator.buildManifest(), "secretSettings") as object) }).toEqual(expected);
  });
});

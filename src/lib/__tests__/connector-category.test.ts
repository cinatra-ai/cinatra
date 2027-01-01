// cinatra#7137 — a connector states its category in its package.json, and core
// reads it from there for a connector built into the image and for one installed
// later: the manifest generator, the install road with its record and the package
// store. The boot registration stamps the generated map as a whole
// (static-bundle-lifecycle-connection-declaration.test.ts). Every package and
// every category here is made up.
//
// The test that holds without the change too (it guards the clearing of a stale category):
// red-first-pin: an update to a version without the field clears it on the record
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// No other connector is installed here: a package that states a category asks the records for one.
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listInstalledExtensions: async () => [],
}));

const inventory = vi.hoisted(() => ({ extensions: [] as Record<string, unknown>[] }));
// The generator refuses a tree without the system extensions, so the made-up package joins the real inventory.
vi.mock("../../../scripts/extensions/inventory.mjs", async (importOriginal) => {
  const actual = await importOriginal<{ buildInventory: () => Promise<{ extensions: unknown[] }> }>();
  return {
    ...actual,
    buildInventory: async () => {
      const real = await actual.buildInventory();
      return { ...real, extensions: [...real.extensions, ...inventory.extensions] };
    },
  };
});

import * as generator from "../../../scripts/extensions/generate-extension-manifest.mjs";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { discoverStoreRecordsV2 } from "@/lib/extension-store-io";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const NAME = "@made-up/parcel-connector";
const PARCEL = { is: "parcel", label: "Parcel" };
const REQUIREMENTS = { capability: "parcel-provider", functions: ["findItem", "saveItem"] };
const CATEGORY_CONNECTOR = { ...PARCEL, providers: REQUIREMENTS };
const NO_PROVIDER_NEEDED = { ...PARCEL, needsProvider: false };
const PROVIDER = { provides: ["parcel", "night-mail"] };
const BOTH = { ...CATEGORY_CONNECTOR, provides: ["night-mail"] };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
beforeEach(() => {
  inventory.extensions = [];
});

const manifest = (category: unknown) =>
  JSON.stringify({ name: NAME, version: "1.0.0", cinatra: { kind: "connector", ...(category === undefined ? {} : { category }) } });

function madeUpConnector(category: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "connector-category-"));
  roots.push(dir);
  writeFileSync(path.join(dir, "package.json"), manifest(category));
  mkdirSync(path.join(dir, "cinatra"));
  writeFileSync(path.join(dir, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }));
  return dir;
}

async function generate(category: unknown): Promise<unknown> {
  const dir = path.relative(REPO_ROOT, madeUpConnector(category));
  inventory.extensions = [{ name: NAME, scope: "made-up", kind: "connector", version: "1.0.0", dir }];
  const { records } = (await generator.buildManifest()) as unknown as {
    records: { packageName: string; connectorConnectionDeclaration?: unknown }[];
  };
  const own = records.filter((r) => r.packageName === NAME);
  expect(own).toHaveLength(1);
  return own[0].connectorConnectionDeclaration;
}

/** Install the made-up connector: the refusal, or null, and what its record was given. */
async function install(category: unknown, held?: { category: unknown }) {
  const storeDir = madeUpConnector(category);
  const integrity = sriForBytes(Buffer.from("made-up-tarball"));
  const recorded: unknown[] = [];
  // An installation that is already there and finished: its record holds `held`.
  const before = held === undefined ? {} : {
    readInstallOp: async () => ({ phase: "finalized", digest: "earlier-digest" }),
    readCurrentConnectorConnectionDeclaration: async () => {
      recorded.push(held);
      return held;
    },
  };
  let refusal: string | null = null;
  try {
    await installExtensionFromRegistry(
      { packageName: NAME, version: "1.0.0", orgId: null },
      {
        ...makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: async () => ({ storeDir, digest: "dgst", integrity, contentHash: "ch" }),
        persistConnectorConnectionDeclaration: async (p: { declaration: unknown }) => {
          recorded.push(p.declaration);
        },
        ...before,
      } as Parameters<typeof installExtensionFromRegistry>[1],
    );
  } catch (err) {
    refusal = (err as Error).message;
  }
  return { refusal, recorded };
}

describe("the declared category reaches core", () => {
  for (const [what, category] of [
    ["a category connector", CATEGORY_CONNECTOR],
    ["an explicit provider requirement", {
      ...PARCEL, needsProvider: true, providers: { capability: "Parcel:v2/read", functions: ["_save2", "$find"] },
    }],
    ["a category connector that needs no provider", NO_PROVIDER_NEEDED],
    ["a provider for two categories", PROVIDER],
    ["a category connector that provides another category", BOTH],
  ] as const) {
    it(`the generated manifest and the install record carry ${what} as written`, async () => {
      expect(await generate(category)).toEqual({ category });
      expect(await install(category)).toEqual({ refusal: null, recorded: [{ category }] });
    });
  }

  // A provider's function is a method, and JavaScript accepts far more than ASCII in a method name.
  for (const [what, name] of [
    ["a Latin name with accents", "rechercherÉlément"],
    ["a Cyrillic name", "найтиЗапись"],
    ["a Chinese name", "查找"],
    ["a reserved word", "delete"],
    ["a joiner inside the name", "find\u200cItem"],
    ["an accent written apart from its letter", "e\u0301tat"],
  ] as const) {
    it(`a function name with ${what} is accepted as written`, async () => {
      const category = { ...PARCEL, providers: { ...REQUIREMENTS, functions: [name] } };
      expect(await install(category)).toEqual({ refusal: null, recorded: [{ category }] });
      expect(await generate(category)).toEqual({ category });
    });
  }

  it("the package store carries it for a connector installed while the app runs", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "connector-category-store-"));
    roots.push(root);
    const dir = path.join(root, "connector", "@made-up", "parcel-connector", "a".repeat(128));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), manifest(PROVIDER));
    const [record] = await discoverStoreRecordsV2(root);
    expect((record as { connectorConnectionDeclaration?: unknown }).connectorConnectionDeclaration).toEqual({ category: PROVIDER });
  });

  it("an update to a version without the field clears it on the record", async () => {
    // The value the record held is read only by the update of a finished installation.
    const held = { category: CATEGORY_CONNECTOR };
    expect(await install(undefined, held)).toEqual({ refusal: null, recorded: [held, null] });
  });
});

describe("a category of the wrong form", () => {
  const NAME_FORM = "a lower-case letter first, then lower-case letters and digits, with single hyphens between them";
  const PROVIDES_FORM = `cinatra.category.provides must be a list of at least one category name (${NAME_FORM}), such as ["example"]; it is`;
  const PROVIDERS_FORM = 'cinatra.category.providers must be an object, such as { "capability": "example-provider", "functions": ["findItem"] }; it is';
  const CAPABILITY_FORM = 'cinatra.category.providers.capability must be a non-empty string without whitespace, such as "example-provider"; it is';
  const FUNCTIONS_FORM = 'cinatra.category.providers.functions must be a list of at least one plain JavaScript function name, such as ["findItem", "saveItem"]; it is';
  const withFunctions = (functions: unknown) => ({ ...PARCEL, providers: { ...REQUIREMENTS, functions } });
  const withCapability = (capability: unknown) => ({ ...PARCEL, providers: { ...REQUIREMENTS, capability } });
  const WRONG: [what: string, category: unknown, sentence: string][] = [
    ["a bare name", "parcel", 'cinatra.category must be an object, such as { "is": "example", "label": "Example", "needsProvider": false } or { "provides": ["example"] }; it is "parcel".'],
    ["an empty object", {}, 'cinatra.category must say "is" (this connector is the category connector) or "provides" (it is a provider); leave the field out for a connector of no category.'],
    ["a key nobody reads", { ...CATEGORY_CONNECTOR, capability: "x" }, "cinatra.category may only declare is, label, needsProvider, providers, provides; unexpected: capability."],
    ["a category connector without a label", { is: "parcel", providers: REQUIREMENTS }, 'cinatra.category.label must be the name people read for the category, such as "Example"; it is undefined.'],
    ["a name with a capital letter", { ...CATEGORY_CONNECTOR, is: "Parcel" }, `cinatra.category.is must be the name of one category, ${NAME_FORM}; it is "Parcel".`],
    ["a name that starts with a digit", { ...CATEGORY_CONNECTOR, is: "3d-printing" }, `cinatra.category.is must be the name of one category, ${NAME_FORM}; it is "3d-printing".`],
    ["missing providers", PARCEL, `${PROVIDERS_FORM} undefined.`],
    ["missing providers when explicitly required", { ...PARCEL, needsProvider: true }, `${PROVIDERS_FORM} undefined.`],
    ["null providers", { ...PARCEL, providers: null }, `${PROVIDERS_FORM} null.`],
    ["a list for providers", { ...PARCEL, providers: [] }, `${PROVIDERS_FORM} [].`],
    ["a string for providers", { ...PARCEL, providers: "parcel" }, `${PROVIDERS_FORM} "parcel".`],
    ["providers when none are needed", { ...NO_PROVIDER_NEEDED, providers: REQUIREMENTS }, 'Leave out cinatra.category.providers when "needsProvider" is false.'],
    ["providers without is", { ...PROVIDER, providers: REQUIREMENTS }, 'cinatra.category.providers belongs to a category connector; write it only beside "is".'],
    ["an unknown providers key", { ...PARCEL, providers: { ...REQUIREMENTS, extra: true } }, "cinatra.category.providers may only declare capability, functions; unexpected: extra."],
    ["missing capability", withCapability(undefined), `${CAPABILITY_FORM} undefined.`],
    ["a numeric capability", withCapability(3), `${CAPABILITY_FORM} 3.`],
    ["an empty capability", withCapability(""), `${CAPABILITY_FORM} "".`],
    ["whitespace in a capability", withCapability("parcel provider"), `${CAPABILITY_FORM} "parcel provider".`],
    ["missing functions", withFunctions(undefined), `${FUNCTIONS_FORM} undefined.`],
    ["a function outside a list", withFunctions("findItem"), `${FUNCTIONS_FORM} "findItem".`],
    ["an empty function list", withFunctions([]), `${FUNCTIONS_FORM} [].`],
    ["a non-string function name", withFunctions([null]), `${FUNCTIONS_FORM} [null].`],
    ["a function name starting with a digit", withFunctions(["2find"]), `${FUNCTIONS_FORM} ["2find"].`],
    ["a qualified function name", withFunctions(["saveItem", "parcel.find"]), `${FUNCTIONS_FORM} ["saveItem","parcel.find"].`],
    ["a function name with a hyphen", withFunctions(["find-item"]), `${FUNCTIONS_FORM} ["find-item"].`],
    ["a function name with a space", withFunctions(["find item"]), `${FUNCTIONS_FORM} ["find item"].`],
    ["an empty function name", withFunctions([""]), `${FUNCTIONS_FORM} [""].`],
    ["a private function name", withFunctions(["#findItem"]), `${FUNCTIONS_FORM} ["#findItem"].`],
    ["a function name that starts with an accent", withFunctions(["\u0301tat"]), `${FUNCTIONS_FORM} ${JSON.stringify(["\u0301tat"])}.`],
    ["a symbol in a function name", withFunctions(["find🔍"]), `${FUNCTIONS_FORM} ["find🔍"].`],
    ["the same function twice", withFunctions(["findItem", "findItem"]), 'cinatra.category.providers.functions must name each function once; it is ["findItem","findItem"].'],
    ["a provider that names its category outside a list", { provides: "parcel" }, `${PROVIDES_FORM} "parcel".`],
    ["an empty list", { provides: [] }, `${PROVIDES_FORM} [].`],
    ["the same category twice", { provides: ["parcel", "parcel"] }, 'cinatra.category.provides must name each category once; it is ["parcel","parcel"].'],
    ["a label on a provider", { provides: ["parcel"], label: "Parcel" }, 'cinatra.category.label belongs to a category connector; write it only beside "is".'],
    ["a text for needsProvider", { ...CATEGORY_CONNECTOR, needsProvider: "false" }, 'cinatra.category.needsProvider must be true or false; it is "false".'],
    ["both roles for one category", { ...CATEGORY_CONNECTOR, provides: ["parcel"] }, 'A connector cannot be the category connector and a provider of the same category; take "parcel" out of cinatra.category.is or out of cinatra.category.provides.'],
  ];
  for (const [what, category, sentence] of WRONG) {
    it(`${what} is refused by the install road and by the generator, with the same whole sentence`, async () => {
      const installed = await install(category);
      expect(installed.refusal).toBe(
        `[kind-role-rules] refusing to install ${NAME}:\n  [manifest.connector-connection-fields] package.json: ${sentence}`,
      );
      expect(installed.recorded).toEqual([]);
      const generated = await generate(category).then(
        () => "generated",
        (err: Error) => err.message,
      );
      expect(generated).toBe(`[extension-manifest] ${NAME}:\n  - ${sentence}`);
    });
  }
});

// The two of one image: the generator is where a second built-in category connector is refused.
describe("a category has one category connector", () => {
  // Before the rule the generator builds both, so the failure is the promise that resolved.
  // red-first-expect: instead of rejecting
  it("two built-in ones stop the manifest generator", async () => {
    const names = [NAME, "@made-up/second-connector"];
    const builtIn = (second: unknown) =>
      names.map((name, i) => ({
        name, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, madeUpConnector(i === 0 ? NO_PROVIDER_NEEDED : second)),
      }));
    // Of two categories they build, so it is the shared one that stops the generator.
    inventory.extensions = builtIn({ ...NO_PROVIDER_NEEDED, is: "night-mail" });
    await expect(generator.buildManifest()).resolves.toBeDefined();
    inventory.extensions = builtIn(NO_PROVIDER_NEEDED);
    await expect(generator.buildManifest()).rejects.toThrow(
      `[extension-manifest] ${names[0]} and ${names[1]} both say that they are the category connector for "parcel" (cinatra.category.is), and a category has only one. Take the field out of one of them.`,
    );
  });
});

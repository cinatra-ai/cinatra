// cinatra#7137 — a connector states its category in its package.json, and core
// reads it from there for a connector built into the image and for one installed
// later: the manifest generator, the install road with its record, the package
// store and the reader. The boot registration stamps the generated map as a whole
// (static-bundle-lifecycle-connection-declaration.test.ts). Every package and
// every category here is made up.
//
// The test that holds without the change too (it guards the clearing of a stale category):
// red-first-pin: an update to a version without the field clears it on the record
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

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

const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listInstalledExtensions: async (filter: { kind?: string } = {}) => db.rows.filter((r) => !filter.kind || r.kind === filter.kind),
}));

import * as generator from "../../../scripts/extensions/generate-extension-manifest.mjs";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { discoverStoreRecordsV2 } from "@/lib/extension-store-io";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const NAME = "@made-up/parcel-connector";
const CATEGORY_CONNECTOR = { is: "parcel", label: "Parcel" };
const NO_PROVIDER_NEEDED = { is: "parcel", label: "Parcel", needsProvider: false };
const PROVIDER = { provides: ["parcel", "night-mail"] };
const BOTH = { is: "parcel", label: "Parcel", provides: ["night-mail"] };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
beforeEach(() => {
  inventory.extensions = [];
  db.rows = [];
});
afterEach(() => {
  vi.restoreAllMocks();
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

type Role = { is: { category: string; label: string; needsProvider: boolean } | null; provides: string[] };
type Reader = {
  connectorCategoryOf: (packageName: string, declaration: Record<string, unknown> | null | undefined) => Role | null;
  listInstalledConnectorCategories: (organizationId: string | null) => Promise<(Role & { packageName: string })[]>;
  readCategoryServedBy: (packageName: string, organizationId: string | null) => Promise<{ category: string; providers: { packageName: string }[] } | null>;
};
async function reader(): Promise<Reader> {
  const specifier = "@/lib/connector-category";
  const loaded = (await import(/* @vite-ignore */ specifier).catch(() => ({}))) as Partial<Reader>;
  expect(typeof loaded.connectorCategoryOf, "core reads the category of a connector").toBe("function");
  return loaded as Reader;
}

describe("the declared category reaches core", () => {
  for (const [what, category] of [
    ["a category connector", CATEGORY_CONNECTOR],
    ["a category connector that needs no provider", NO_PROVIDER_NEEDED],
    ["a provider for two categories", PROVIDER],
    ["a category connector that provides another category", BOTH],
  ] as const) {
    it(`the generated manifest and the install record carry ${what} as written`, async () => {
      expect(await generate(category)).toEqual({ category });
      expect(await install(category)).toEqual({ refusal: null, recorded: [{ category }] });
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
  const WRONG: [what: string, category: unknown, sentence: string][] = [
    ["a bare name", "parcel", 'cinatra.category must be an object, such as { "is": "example", "label": "Example" } or { "provides": ["example"] }; it is "parcel".'],
    ["an empty object", {}, 'cinatra.category must say "is" (this connector is the category connector) or "provides" (it is a provider); leave the field out for a connector of no category.'],
    ["a key nobody reads", { ...CATEGORY_CONNECTOR, capability: "x" }, "cinatra.category may only declare is, label, needsProvider, provides; unexpected: capability."],
    ["a category connector without a label", { is: "parcel" }, 'cinatra.category.label must be the name people read for the category, such as "Example"; it is undefined.'],
    ["a name with a capital letter", { is: "Parcel", label: "Parcel" }, `cinatra.category.is must be the name of one category, ${NAME_FORM}; it is "Parcel".`],
    ["a name that starts with a digit", { is: "3d-printing", label: "3D printing" }, `cinatra.category.is must be the name of one category, ${NAME_FORM}; it is "3d-printing".`],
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

describe("the reader", () => {
  it("tells a category connector, a provider and a connector of no category apart", async () => {
    const { connectorCategoryOf: read } = await reader();
    expect(read(NAME, { category: CATEGORY_CONNECTOR })).toEqual({ is: { category: "parcel", label: "Parcel", needsProvider: true }, provides: [] });
    expect(read(NAME, { category: NO_PROVIDER_NEEDED })?.is?.needsProvider).toBe(false);
    expect(read(NAME, { category: PROVIDER })).toEqual({ is: null, provides: ["parcel", "night-mail"] });
    expect(read(NAME, { mcpPrimitivePrefixes: ["parcel_"] })).toBeNull();
    expect(read(NAME, null)).toBeNull();
  });

  it("reads a stored value of the wrong form as no category and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { connectorCategoryOf: read } = await reader();
    expect(read(NAME, { category: { provides: "parcel" } })).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(NAME));
  });

  const row = (packageName: string, category: unknown, over: Record<string, unknown> = {}) => ({
    packageName,
    kind: "connector",
    status: "active",
    ownerLevel: "platform",
    organizationId: null,
    isDefault: true,
    connectorConnectionDeclaration: category === null ? null : { category },
    ...over,
  });

  it("goes from a category connector to the providers that state its category, and from no other connector", async () => {
    db.rows = [
      row(NAME, CATEGORY_CONNECTOR),
      row("@other-vendor/van-connector", PROVIDER),
      row("@other-vendor/lamp-connector", { provides: ["night-mail"] }),
      row("@other-vendor/clock-connector", null),
    ];
    const { readCategoryServedBy: served } = await reader();
    const found = await served(NAME, null);
    expect(found).toMatchObject({ category: "parcel", label: "Parcel", needsProvider: true });
    expect(found?.providers.map((p) => p.packageName)).toEqual(["@other-vendor/van-connector"]);
    // A provider serves nobody's category, whatever its tools are called.
    expect(await served("@other-vendor/van-connector", null)).toBeNull();
    expect(await served("@other-vendor/clock-connector", null)).toBeNull();
  });

  it("lists the live connectors with a category at their default version", async () => {
    db.rows = [
      row(NAME, CATEGORY_CONNECTOR, { status: "locked" }),
      row("@other-vendor/van-connector", PROVIDER, { ownerLevel: "organization", organizationId: "org-1" }),
      row("@other-vendor/removed-connector", PROVIDER, { status: "archived" }),
      row("@other-vendor/van-connector", { provides: ["older"] }, { ownerLevel: "organization", organizationId: "org-1", isDefault: false }),
      row("@other-vendor/clock-connector", null),
    ];
    const { listInstalledConnectorCategories: list } = await reader();
    expect(await list("org-1")).toEqual([
      { packageName: NAME, is: { category: "parcel", label: "Parcel", needsProvider: true }, provides: [] },
      { packageName: "@other-vendor/van-connector", is: null, provides: ["parcel", "night-mail"] },
    ]);
  });

  describe("organizations with different versions of one connector", () => {
    const NIGHT_MAIL = { is: "night-mail", label: "Night mail" };
    const own = (organizationId: string) => ({ ownerLevel: "organization", organizationId });
    const VAN = "@other-vendor/van-connector";
    const LAMP = "@other-vendor/lamp-connector";
    const answer = async (organizationId: string | null) => {
      const found = await (await reader()).readCategoryServedBy(NAME, organizationId);
      return found && [found.category, ...found.providers.map((p) => p.packageName)];
    };
    /** The answer may not depend on the order in which the database returns the records. */
    const inBothOrders = async (rows: Record<string, unknown>[], check: () => Promise<void>) => {
      db.rows = rows;
      await check();
      db.rows = [...rows].reverse();
      await check();
    };

    it("each one gets the category and the providers of its own version", async () => {
      const rows = [
        row(NAME, CATEGORY_CONNECTOR, own("org-1")),
        row(NAME, NIGHT_MAIL, own("org-2")),
        row(VAN, { provides: ["parcel"] }, own("org-1")),
        row(VAN, { provides: ["night-mail"] }, own("org-2")),
        row(LAMP, { provides: ["night-mail"] }, own("org-1")),
      ];
      await inBothOrders(rows, async () => {
        expect(await answer("org-1")).toEqual(["parcel", VAN]);
        expect(await answer("org-2")).toEqual(["night-mail", VAN]);
        // An organization without an own version, and a call without an organization, get neither.
        expect(await answer("org-3")).toBeNull();
        expect(await answer(null)).toBeNull();
      });
    });

    it("without an own version the one that comes with the app counts, also for a call without an organization", async () => {
      const rows = [
        row(NAME, CATEGORY_CONNECTOR),
        row(NAME, NIGHT_MAIL, own("org-2")),
        row(VAN, { provides: ["parcel"] }),
      ];
      await inBothOrders(rows, async () => {
        expect(await answer("org-1")).toEqual(["parcel", VAN]);
        expect(await answer(null)).toEqual(["parcel", VAN]);
        expect(await answer("org-2")).toEqual(["night-mail"]);
      });
    });

    it("a workspace installation is in force for every organization, also beside a locked own one", async () => {
      const rows = [
        row(NAME, NIGHT_MAIL),
        row(NAME, CATEGORY_CONNECTOR, { ownerLevel: "workspace" }),
        row(NAME, NIGHT_MAIL, { ...own("org-2"), status: "locked" }),
      ];
      await inBothOrders(rows, async () => {
        for (const organization of ["org-1", "org-2", null]) expect(await answer(organization)).toEqual(["parcel"]);
      });
    });

    it("an own version without a category is not replaced by the one of the whole system", async () => {
      await inBothOrders([row(NAME, CATEGORY_CONNECTOR), row(NAME, null, own("org-1"))], async () => {
        expect(await answer("org-1")).toBeNull();
        expect(await answer("org-2")).toEqual(["parcel"]);
      });
    });

    it("an archived own version leaves the one of the whole system in force", async () => {
      await inBothOrders([row(NAME, CATEGORY_CONNECTOR), row(NAME, NIGHT_MAIL, { ...own("org-1"), status: "archived" })], async () => {
        expect(await answer("org-1")).toEqual(["parcel"]);
      });
    });
  });
});

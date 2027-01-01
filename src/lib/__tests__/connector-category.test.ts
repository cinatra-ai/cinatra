// cinatra#7137 — a connector states its category in its package.json, and core
// reads it from there for a connector built into the image and for one installed
// later: the manifest generator, the install road with its record and the package
// store. The boot registration stamps the generated map as a whole
// (static-bundle-lifecycle-connection-declaration.test.ts). Every package and
// every category here is made up.
//
// The tests that pass without the change too. The first guards the clearing of a
// stale category; the others say what the one-connector rule must not refuse:
// red-first-pin: an update to a version without the field clears it on the record
// red-first-pin: beside one that is installed only for another organization it is installed
// red-first-pin: beside an archived one it is installed
// red-first-pin: beside the category connector of another category it is installed
// red-first-pin: beside a provider for the category it is installed
// red-first-pin: beside a connector of no category it is installed
// red-first-pin: beside an earlier version of the same connector it is installed
// red-first-pin: a provider is installed beside the category connector
// red-first-pin: beside a built-in one whose image states no category any more it is installed
// red-first-pin: a record moves where no other has its category
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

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

// The live install records the road reads.
const db = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], moves: [] as unknown[], firstRead: null as Record<string, unknown> | null }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listInstalledExtensions: async (filter: { kind?: string } = {}) => db.rows.filter((r) => !filter.kind || r.kind === filter.kind),
  readInstalledExtensionById: async (id: string) => {
    const first = db.firstRead;
    db.firstRead = null;
    return first ?? db.rows.find((r) => r.id === id) ?? null;
  },
  _internalReanchorInstallRowAtomic: async (move: { destination: unknown }) => {
    db.moves.push(move.destination);
    return { ok: true, row: {}, supersededRowIds: [] };
  },
}));

// A second reading of a connector's package.json can fail where the first one did not.
const secondRead = vi.hoisted(() => ({ fails: false }));
vi.mock("@/lib/extension-install-canonical-row-deps", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/extension-install-canonical-row-deps")>();
  return {
    ...real,
    readConnectorConnectionDeclarationFromStore: async (storeDir: string, expectedKind?: string) =>
      secondRead.fails ? undefined : real.readConnectorConnectionDeclarationFromStore(storeDir, expectedKind),
  };
});

// What the connectors built into the image declare.
const builtIn = vi.hoisted(() => ({}) as Record<string, Record<string, unknown>>);
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: builtIn,
}));

import { organizationRowAnchor, WORKSPACE_ANCHOR_ROW_OWNERSHIP, type InstallRowOwnership } from "@cinatra-ai/extensions/canonical-types";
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
  db.moves = [];
  db.firstRead = null;
  secondRead.fails = false;
  for (const name of Object.keys(builtIn)) delete builtIn[name];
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

/**
 * Install the made-up connector: the refusal, or null, and what its record was given.
 * `as` installs it under another name, or as a connector whose package.json states no kind.
 */
async function install(
  category: unknown,
  held?: { category: unknown },
  orgId: string | null = null,
  as: { packageName?: string; withoutKind?: boolean; recorded?: (declaration: unknown) => void; unreadableForRecord?: boolean } = {},
) {
  const packageName = as.packageName ?? NAME;
  const storeDir = madeUpConnector(category);
  if (as.withoutKind || as.packageName) {
    const cinatra = { ...(as.withoutKind ? {} : { kind: "connector" }), category };
    writeFileSync(path.join(storeDir, "package.json"), JSON.stringify({ name: packageName, version: "1.0.0", cinatra }));
  }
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
      { packageName, version: "1.0.0", orgId, ...(as.withoutKind ? { expectedKind: "connector" as const } : {}) },
      {
        ...makeTestInstallPipelineDeps(),
        resolveIntegrity: async () => ({ integrity, registryUrl: "https://registry.cinatra.ai" }),
        materialize: async () => ({ storeDir, digest: "dgst", integrity, contentHash: "ch" }),
        persistConnectorConnectionDeclaration: async (p: { declaration: unknown }) => {
          recorded.push(p.declaration);
          as.recorded?.(p.declaration);
        },
        ...(as.unreadableForRecord ? { readConnectorConnectionDeclaration: async () => undefined } : {}),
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

describe("a category has one category connector", () => {
  const OTHER = "@other-maker/parcel-connector";
  // Complete without providers.
  const ONE_OF_PARCEL = { is: "parcel", label: "Parcel", needsProvider: false };
  const held = (over: Record<string, unknown> = {}) => ({
    packageName: OTHER,
    kind: "connector",
    status: "active",
    organizationId: null,
    connectorConnectionDeclaration: { category: { ...ONE_OF_PARCEL, label: "Parcels" } },
    ...over,
  });
  const REFUSAL =
    `[kind-role-rules] refusing to install ${NAME}:\n  [category.one-connector] package.json: ` +
    `${OTHER} is already the category connector for Parcels (cinatra.category.is: "parcel"), ` +
    `and a category has only one. Archive or uninstall ${OTHER} first.`;

  for (const [what, row, orgId] of [
    ["installed for everybody", held(), null],
    ["locked", held({ status: "locked" }), null],
    ["installed for one organization, the new one for everybody", held({ organizationId: "org-1" }), null],
    ["installed for everybody, the new one for one organization", held(), "org-1"],
    ["installed for the same organization", held({ organizationId: "org-1" }), "org-1"],
  ] as const) {
    it(`a second one is refused at installation, the first one ${what}`, async () => {
      db.rows = [row];
      expect(await install(ONE_OF_PARCEL, undefined, orgId)).toEqual({ refusal: REFUSAL, recorded: [] });
    });
  }

  for (const [what, row, orgId] of [
    ["one that is installed only for another organization", held({ organizationId: "org-2" }), "org-1"],
    ["an archived one", held({ status: "archived" }), null],
    ["the category connector of another category", held({ connectorConnectionDeclaration: { category: { ...ONE_OF_PARCEL, is: "night-mail" } } }), null],
    ["a provider for the category", held({ connectorConnectionDeclaration: { category: PROVIDER } }), null],
    ["a connector of no category", held({ connectorConnectionDeclaration: null }), null],
    ["an earlier version of the same connector", held({ packageName: NAME }), null],
  ] as const) {
    it(`beside ${what} it is installed`, async () => {
      db.rows = [row];
      expect(await install(ONE_OF_PARCEL, undefined, orgId)).toEqual({ refusal: null, recorded: [{ category: ONE_OF_PARCEL }] });
    });
  }

  it("a provider is installed beside the category connector", async () => {
    db.rows = [held()];
    expect(await install(PROVIDER)).toEqual({ refusal: null, recorded: [{ category: PROVIDER }] });
  });

  // A built-in connector runs what this image ships, whatever its record still says.
  const builtInRow = (declaration: unknown) => held({ source: { type: "bundled" }, connectorConnectionDeclaration: declaration });

  it("a second one is refused beside a built-in one whose record does not say the category", async () => {
    builtIn[OTHER] = { category: { ...ONE_OF_PARCEL, label: "Parcels" } };
    db.rows = [builtInRow(null)];
    expect(await install(ONE_OF_PARCEL)).toEqual({ refusal: REFUSAL, recorded: [] });
  });

  it("beside a built-in one whose image states no category any more it is installed", async () => {
    db.rows = [builtInRow({ category: ONE_OF_PARCEL })];
    expect(await install(ONE_OF_PARCEL)).toEqual({ refusal: null, recorded: [{ category: ONE_OF_PARCEL }] });
  });

  // The built-in one comes back when the installed version that replaces it goes.
  it("a built-in one counts also while an installed version without the category replaces it", async () => {
    builtIn[OTHER] = { category: { ...ONE_OF_PARCEL, label: "Parcels" } };
    const installedVersion = held({ source: { type: "verdaccio" }, connectorConnectionDeclaration: null });
    db.rows = [builtInRow(null), installedVersion];
    expect(await install(ONE_OF_PARCEL)).toEqual({ refusal: REFUSAL, recorded: [] });
  });

  it("a connector whose package.json states no kind is judged by the kind it is installed as", async () => {
    db.rows = [held()];
    expect(await install(ONE_OF_PARCEL, undefined, null, { withoutKind: true })).toEqual({ refusal: REFUSAL, recorded: [] });
  });

  it("a connector whose package.json states no kind keeps its category on its record", async () => {
    expect(await install(ONE_OF_PARCEL, undefined, null, { withoutKind: true })).toEqual({ refusal: null, recorded: [{ category: ONE_OF_PARCEL }] });
  });

  it("of two installed at the same moment, the second waits its turn and is refused", async () => {
    // Every road that installs takes this turn: the dispatcher, a supplied package, a side-by-side version.
    const { withInstallLock } = await import("@cinatra-ai/agents/materialize-agent-package");
    const both = await Promise.all(
      [NAME, "@made-up/second-connector"].map((packageName) =>
        withInstallLock(packageName, () =>
          install(ONE_OF_PARCEL, undefined, null, {
            packageName,
            recorded: (declaration) => db.rows.push(held({ packageName, connectorConnectionDeclaration: declaration })),
          }),
        ),
      ),
    );
    expect(both.map((one) => one.refusal?.includes("[category.one-connector]") ?? false)).toEqual([false, true]);
  });

  it("a connector whose package.json cannot be read for the rule is refused", async () => {
    secondRead.fails = true;
    const { refusal, recorded } = await install(ONE_OF_PARCEL, undefined, null, { withoutKind: true });
    expect(refusal ?? "installed").toContain("its package.json could not be read");
    expect(recorded).toEqual([]);
  });

  it("a connector whose package.json cannot be read for its record is not installed without its category", async () => {
    const { refusal, recorded } = await install(ONE_OF_PARCEL, undefined, null, { withoutKind: true, unreadableForRecord: true });
    expect(refusal ?? "installed").toContain("its package.json could not be read");
    expect(recorded).toEqual([]);
  });

  it("two built-in ones stop the manifest generator", async () => {
    inventory.extensions = [NAME, "@made-up/second-connector"].map((name) => ({
      name, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, madeUpConnector(ONE_OF_PARCEL)),
    }));
    await expect(generator.buildManifest()).rejects.toThrow(
      `[extension-manifest] ${NAME} and @made-up/second-connector both say that they are the category connector for "parcel" (cinatra.category.is), and a category has only one. Take the field out of one of them.`,
    );
  });
});

// A change of who has access moves the record to another organization, or to the whole workspace.
describe("a category connector whose record moves", () => {
  const OTHER = "@other-maker/parcel-connector";
  const category = { is: "parcel", label: "Parcel", needsProvider: false };
  const record = (id: string, packageName: string, organizationId: string) => ({
    id,
    packageName,
    kind: "connector",
    status: "active",
    organizationId,
    ownerLevel: "organization",
    ownerId: organizationId,
    connectorConnectionDeclaration: { category },
  });
  beforeEach(() => {
    db.rows = [record("mine", NAME, "org-1"), record("theirs", OTHER, "org-2")];
  });
  const move = async (destination: InstallRowOwnership) => {
    const { reanchorInstallRow } = await import("@cinatra-ai/extensions/lifecycle-primitive");
    return reanchorInstallRow({ rowId: "mine", resourceKind: "connector", destination, policy: {} });
  };

  for (const [what, destination] of [
    ["to the whole workspace", WORKSPACE_ANCHOR_ROW_OWNERSHIP],
    ["into the organization of the other one", organizationRowAnchor("org-2")],
  ] as const) {
    it(`a move ${what} is refused while another has the category there`, async () => {
      await expect(move(destination)).rejects.toMatchObject({
        code: "category_taken",
        message: expect.stringContaining(`Cannot move ${NAME}: ${OTHER} is already the category connector for Parcel`),
      });
      expect(db.moves).toEqual([]);
    });
  }

  it("a record that an update changed while the move waited is judged as it stands then", async () => {
    // The first read, before the move has its turn, sees the record without the field.
    db.firstRead = { ...record("mine", NAME, "org-1"), connectorConnectionDeclaration: null };
    await expect(move(organizationRowAnchor("org-2"))).rejects.toMatchObject({ code: "category_taken" });
    expect(db.moves).toEqual([]);
  });

  it("a record that was moved while this change waited is judged where it stands now", async () => {
    // Before its turn the change saw the record already there; since then it stands in org-1 again.
    db.firstRead = record("mine", NAME, "org-2");
    await expect(move(organizationRowAnchor("org-2"))).rejects.toMatchObject({ code: "category_taken" });
    expect(db.moves).toEqual([]);
  });

  it("a record moves where no other has its category", async () => {
    await move(organizationRowAnchor("org-3"));
    expect(db.moves).toEqual([organizationRowAnchor("org-3")]);
  });
});

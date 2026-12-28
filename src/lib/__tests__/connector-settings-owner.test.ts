// cinatra#7175 — the connector states who owns what it saves.
// red-first-pin: an update to a version without the field clears it on the record
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import * as generator from "../../../scripts/extensions/generate-extension-manifest.mjs";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { discoverStoreRecordsV2 } from "@/lib/extension-store-io";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const NAME = "@made-up/parcel-connector";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  inventory.extensions = [];
  vi.restoreAllMocks();
});

function fixture(settingsOwner: unknown) {
  const root = mkdtempSync(path.join(tmpdir(), "connector-settings-owner-"));
  roots.push(root);
  const storeDir = path.join(root, "connector", NAME, "a".repeat(128));
  mkdirSync(path.join(storeDir, "cinatra"), { recursive: true });
  const cinatra = { kind: "connector", uiSurface: "bundled-react", settingsOwner };
  writeFileSync(path.join(storeDir, "package.json"), JSON.stringify({ name: NAME, version: "1.0.0", cinatra }));
  writeFileSync(path.join(storeDir, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }));
  inventory.extensions = [{ name: NAME, scope: "made-up", kind: "connector", version: "1.0.0", dir: path.relative(REPO_ROOT, storeDir) }];
  return { root, storeDir };
}

async function install(storeDir: string, held?: { settingsOwner: string }) {
  const integrity = sriForBytes(Buffer.from("made-up-tarball"));
  const recorded: unknown[] = [];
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

describe("who owns a connector's settings", () => {
  for (const settingsOwner of [
    "person", "organization", "installation",
    ["organization", "person"], ["installation", "person"], ["organization", "installation"],
    ["installation", "person", "organization"],
  ]) {
    it(`carries ${JSON.stringify(settingsOwner)} as written`, async () => {
      const { root, storeDir } = fixture(settingsOwner);
      const declaration = { settingsOwner };
      const { records } = (await generator.buildManifest()) as unknown as {
        records: { packageName: string; connectorConnectionDeclaration?: unknown }[];
      };
      expect(records.find((r) => r.packageName === NAME)?.connectorConnectionDeclaration).toEqual(declaration);
      expect(await install(storeDir)).toEqual({ refusal: null, recorded: [declaration] });
      const [record] = await discoverStoreRecordsV2(root);
      expect(record.connectorConnectionDeclaration).toEqual(declaration);
    });
  }

  it("an update to a version without the field clears it on the record", async () => {
    const held = { settingsOwner: "person" };
    expect(await install(fixture(undefined).storeDir, held)).toEqual({ refusal: null, recorded: [held, null] });
  });

  for (const [what, value] of [
    ["an unknown word", "team"], ["a number", 7], ["an empty list", []],
    ["a list of one", ["person"]], ["a repeated word", ["person", "person"]],
    ["an unknown word in a list", ["organization", "team"]],
  ] as const) {
    it(`refuses ${what} with the same sentence at install and generation`, async () => {
      const { storeDir } = fixture(value);
      const sentence = `cinatra.settingsOwner must be "person", "organization" or "installation", or a list of at least two distinct values from these three, but the declared value is ${JSON.stringify(value)}.`;
      expect(await install(storeDir)).toEqual({
        refusal: `[kind-role-rules] refusing to install ${NAME}:\n  [manifest.connector-connection-fields] package.json: ${sentence}`,
        recorded: [],
      });
      await expect(generator.buildManifest()).rejects.toEqual(new Error(`[extension-manifest] ${NAME}:\n  - ${sentence}`));
    });
  }
});

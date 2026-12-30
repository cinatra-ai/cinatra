// The install pipeline's CANONICAL-ROW writers, over the two-live-default-rows
// shape a marketplace install creates.
//
// `recordProvenance`, `persistDependencyEdges`, `persistAccessDeclaration` and
// the widget-auth key write all resolve through one `resolveTarget` in
// `makeCanonicalRowInstallDeps`, which picks with `pickSingleActiveRow`. This is
// the production wiring that failed against the running application: installing
// a marketplace override for a package that also ships bundled put a live
// default bundled anchor and a live default marketplace row in one org scope,
// the picker read that pair as cross-owner ambiguity, and the install rolled
// itself back at its own provenance write —
//
//   recordProvenance: expected exactly 1 active installed_extension row for …
//   in org (global) (0 or ambiguous owner scope) — fail closed
//
// so the override was permanently uninstallable over a bundled package. The
// pure-picker tests in `install-row-precedence.test.ts` state the policy; these
// tests pin the wiring, so a future change that stops threading the policy
// through this factory fails here rather than in a real install.
import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { samplePackage, sampleDeclaration } from "./sample-assistant-fixture";

const BUNDLED_ROW_ID = "iext_bundled_anchor";
const MARKETPLACE_ROW_ID = "iext_marketplace_override";
const PKG = "@acme/two-version-connector";

let rows: Array<Record<string, unknown>>;
const recordExtensionAssistantDeclaration = vi.fn(async (..._args: unknown[]) => {});
const recordExtensionWidgetAuthTokenKeys = vi.fn(async (..._args: unknown[]) => {});
const recordExtensionConnectorConnectionDeclaration = vi.fn(async (..._args: unknown[]) => {});
const sourceSwitchExtension = vi.fn(async (..._args: unknown[]) => {});
const recordExtensionDependencies = vi.fn(async (..._args: unknown[]) => {});
const recordExtensionAccessDeclaration = vi.fn(async (..._args: unknown[]) => {});

vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => rows,
  readInstalledExtensionById: async (id: string) => rows.find((r) => r.id === id) ?? null,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  recordExtensionAssistantDeclaration: (...args: unknown[]) =>
    recordExtensionAssistantDeclaration(...args),
  recordExtensionWidgetAuthTokenKeys: (...args: unknown[]) =>
    recordExtensionWidgetAuthTokenKeys(...args),
  recordExtensionConnectorConnectionDeclaration: (...args: unknown[]) =>
    recordExtensionConnectorConnectionDeclaration(...args),
  sourceSwitchExtension: (...args: unknown[]) => sourceSwitchExtension(...args),
  recordExtensionDependencies: (...args: unknown[]) => recordExtensionDependencies(...args),
  recordExtensionAccessDeclaration: (...args: unknown[]) =>
    recordExtensionAccessDeclaration(...args),
}));
// The `current` digest mirror is a best-effort store write, irrelevant here.
vi.mock("@/lib/extension-store-io", () => ({
  mirrorCurrentDigestBestEffort: async () => {},
}));

const { makeCanonicalRowInstallDeps } = await import(
  "@/lib/extension-install-canonical-row-deps"
);

const bundledAnchor = (over: Record<string, unknown> = {}) => ({
  id: BUNDLED_ROW_ID,
  packageName: PKG,
  kind: "connector",
  status: "active",
  organizationId: null,
  ownerLevel: "platform",
  ownerId: "__platform__",
  isDefault: true,
  version: "0.1.0",
  source: { type: "bundled", packageName: PKG, version: "0.1.0" },
  ...over,
});
const marketplaceOverride = (over: Record<string, unknown> = {}) => ({
  id: MARKETPLACE_ROW_ID,
  packageName: PKG,
  kind: "connector",
  status: "active",
  organizationId: null,
  ownerLevel: "workspace",
  ownerId: "__platform__",
  isDefault: true,
  version: "0.1.2",
  source: { type: "verdaccio", packageName: PKG, version: "0.1.2" },
  ...over,
});

const deps = () =>
  makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url: string) => url });

const provenanceInput = {
  packageName: PKG,
  orgId: null,
  registryUrl: "https://registry.example",
  version: "0.1.2",
  integrity: "sha512-abc",
  contentHash: "hash",
  digest: "digest",
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("the canonical-row writers resolve through source precedence", () => {
  it("recordProvenance targets the marketplace row, not the bundled anchor", async () => {
    rows = [bundledAnchor(), marketplaceOverride()];
    await deps().recordProvenance(provenanceInput);
    expect(sourceSwitchExtension).toHaveBeenCalledTimes(1);
    expect(sourceSwitchExtension.mock.calls[0]![0]).toBe(MARKETPLACE_ROW_ID);
  });

  it("is order independent", async () => {
    rows = [marketplaceOverride(), bundledAnchor()];
    await deps().recordProvenance(provenanceInput);
    expect(sourceSwitchExtension.mock.calls[0]![0]).toBe(MARKETPLACE_ROW_ID);
  });

  it("a LOCKED marketplace row is still live and still wins", async () => {
    rows = [bundledAnchor(), marketplaceOverride({ status: "locked" })];
    await deps().recordProvenance(provenanceInput);
    expect(sourceSwitchExtension.mock.calls[0]![0]).toBe(MARKETPLACE_ROW_ID);
  });

  it("persistDependencyEdges targets the same row", async () => {
    rows = [bundledAnchor(), marketplaceOverride()];
    await deps().persistDependencyEdges!({ packageName: PKG, orgId: null, dependencies: [] });
    expect(recordExtensionDependencies.mock.calls[0]![0]).toBe(MARKETPLACE_ROW_ID);
  });

  it("persistAccessDeclaration targets the same row", async () => {
    rows = [bundledAnchor(), marketplaceOverride()];
    await deps().persistAccessDeclaration!({
      packageName: PKG,
      orgId: null,
      declaration: null,
    });
    expect(recordExtensionAccessDeclaration.mock.calls[0]![0]).toBe(MARKETPLACE_ROW_ID);
  });

  it("with no override the bundled anchor is still the target", async () => {
    rows = [bundledAnchor()];
    await deps().recordProvenance(provenanceInput);
    expect(sourceSwitchExtension.mock.calls[0]![0]).toBe(BUNDLED_ROW_ID);
  });

  it("two competing marketplace installs still fail closed", async () => {
    rows = [
      marketplaceOverride(),
      marketplaceOverride({ id: "iext_other", ownerLevel: "platform" }),
    ];
    await expect(deps().recordProvenance(provenanceInput)).rejects.toThrow(
      /expected exactly 1 active installed_extension row/,
    );
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
  });

  it("a bound row id still wins over the resolution, unchanged", async () => {
    rows = [bundledAnchor(), marketplaceOverride()];
    await makeCanonicalRowInstallDeps({
      provenanceRegistryUrl: (url: string) => url,
      boundRowId: BUNDLED_ROW_ID,
      mirrorCurrentDigest: false,
    }).recordProvenance(provenanceInput);
    expect(sourceSwitchExtension.mock.calls[0]![0]).toBe(BUNDLED_ROW_ID);
  });
});

// A package can have a marketplace row over a built-in one. When the marketplace
// row is archived while an update of it runs, the package's live row is the
// built-in one, which this update never chose.
describe("an install reads, writes and rolls back on the one row it chose", () => {
  const agent = { packageName: samplePackage, kind: "agent" };
  const builtIn = bundledAnchor({ ...agent, dependencies: [], assistantDeclaration: null });
  const override = marketplaceOverride({
    ...agent,
    source: {
      type: "verdaccio",
      registryUrl: "https://registry.cinatra.ai",
      packageName: samplePackage,
      version: "0.1.2",
      integrity: "sha512-old",
      contentHash: "old-tree",
      activeDigest: "old-digest",
    },
    dependencies: [{ packageName: "@example-vendor/old-skill" }],
    accessDeclaration: null,
    widgetAuthTokenKeys: [],
    assistantDeclaration: sampleDeclaration,
  });

  /** The store's own condition: a write for live rows refuses an archived one. */
  const storeWrite = (field: string, then?: () => void) => async (...args: unknown[]) => {
    const [id, value, opts] = args as [string, unknown, { liveOnly?: boolean }];
    const row = rows.find((r) => r.id === id)!;
    if (opts.liveOnly && row.status === "archived") throw new Error("not live");
    row[field] = value;
    then?.();
  };

  // The points at which the marketplace row is archived, in the order of the pipeline.
  const moments = [
    "while the package is fetched",
    "before the source write",
    "before the dependencies write",
    "before the widget key write",
    "before the declaration write",
    "before the rollback of a failed finalize",
    "before the rollback of a failed activation",
  ] as const;

  it.each(moments)("archived %s", async (moment) => {
    rows = [structuredClone(builtIn), structuredClone(override)];
    const at = (now: (typeof moments)[number]) => {
      if (now === moment) rows = rows.map((row) => (row.id === MARKETPLACE_ROW_ID ? { ...row, status: "archived" } : row));
    };
    const write = (field: string, next?: (typeof moments)[number]) => storeWrite(field, () => next && at(next));
    sourceSwitchExtension.mockImplementation(write("source", "before the dependencies write"));
    recordExtensionDependencies.mockImplementation(write("dependencies", "before the widget key write"));
    recordExtensionWidgetAuthTokenKeys.mockImplementation(write("widgetAuthTokenKeys", "before the declaration write"));
    recordExtensionAssistantDeclaration.mockImplementation(write("assistantDeclaration"));

    const events: unknown[] = [];
    const pipelineDeps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      ...makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url }),
      resolveIntegrity: async () => {
        at("while the package is fetched");
        return { integrity: "sha512-new", registryUrl: "https://registry.cinatra.ai" };
      },
      materialize: async () => ({
        storeDir: "/none", digest: "new-digest", integrity: "sha512-new", contentHash: "new-tree",
      }),
      readInstallOp: async () => ({ installOpId: "old", phase: "finalized", digest: "old-digest" }),
      readDependencyEdges: async () => [],
      readAssistantInstallSignals: async () => ({ declaration: null, hasConnectorExecutor: false }),
      recordRequestedGrant: async () => at("before the source write"),
      finalizeInstallOp: async () => {
        at("before the rollback of a failed finalize");
        if (moment !== "before the rollback of a failed activation") throw new Error("finalize failed");
      },
      activateUpdateWithRollback: async ({ restoreDurableAnchor }) => {
        at("before the rollback of a failed activation");
        return { activated: false, rolledBack: true, rollbackComplete: (await restoreDurableAnchor()).complete };
      },
      emitOperationalEvent: (event) => events.push(event),
    };
    const outcome = await installExtensionFromRegistry(
      { packageName: samplePackage, version: "0.1.3", orgId: null }, pipelineDeps,
    ).then((result) => result.rollbackComplete, (err: Error) => err.message);

    expect(rows).toEqual([builtIn, { ...override, status: "archived" }]);
    expect(events).toEqual([]);
    expect(outcome).toBe(
      moment === "before the rollback of a failed activation" ? true
        : moment === "before the rollback of a failed finalize" ? "finalize failed" : "not live",
    );
    // Each write refuses by itself: here all writes before the declaration had succeeded.
    if (moment === "before the declaration write") {
      expect(recordExtensionAssistantDeclaration.mock.calls.map(([id, declaration]) => [id, declaration])).toEqual([
        [MARKETPLACE_ROW_ID, null],
      ]);
    }
  });

  // The side-by-side install binds its own row; every other install chooses one.
  describe.each([["chosen", undefined], ["bound", MARKETPLACE_ROW_ID]])("%s row", (_name, boundRowId) => {
    const scope = { packageName: PKG, orgId: null };
    const rowDeps = () =>
      makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url, ...(boundRowId ? { boundRowId } : {}) });

    it.each([
      ["source", sourceSwitchExtension, (d: ReturnType<typeof rowDeps>) => d.recordProvenance(provenanceInput)],
      ["dependencies", recordExtensionDependencies, (d: ReturnType<typeof rowDeps>) =>
        d.persistDependencyEdges!({ ...scope, dependencies: [] })],
      ["accessDeclaration", recordExtensionAccessDeclaration, (d: ReturnType<typeof rowDeps>) =>
        d.persistAccessDeclaration!({ ...scope, declaration: null })],
      ["widgetAuthTokenKeys", recordExtensionWidgetAuthTokenKeys, (d: ReturnType<typeof rowDeps>) =>
        d.persistWidgetAuthTokenKeys!({ ...scope, tokenKeys: [] })],
      ["assistantDeclaration", recordExtensionAssistantDeclaration, (d: ReturnType<typeof rowDeps>) =>
        d.persistAssistantDeclaration?.({ ...scope, declaration: null })],
      ["connectorConnectionDeclaration", recordExtensionConnectorConnectionDeclaration, (d: ReturnType<typeof rowDeps>) =>
        d.persistConnectorConnectionDeclaration!({ ...scope, declaration: null })],
    ])("%s: refused on an archived row until the install is undone", async (field, writer, run) => {
      writer.mockImplementation(storeWrite(field));
      // The source itself decides which row wins, so it stays the real one.
      const before = marketplaceOverride(field === "source" ? {} : { [field]: "as it was" });
      rows = [bundledAnchor(), structuredClone(before)];
      const d = rowDeps();
      await d.chooseInstallRow?.(PKG, null);
      await run(d);
      expect(rows[1]![field]).not.toEqual(before[field as keyof typeof before]);

      const archived = [bundledAnchor(), { ...before, status: "archived" }];
      rows = structuredClone(archived);
      const refused = await Promise.resolve(run(d)).then(() => "written", (err: Error) => err.message);
      expect(rows).toEqual(archived);
      expect(refused).toBe("not live");

      d.undoInstallRow?.();
      await run(d);
      expect(rows[1]).toMatchObject({ id: MARKETPLACE_ROW_ID, status: "archived" });
      expect(rows[1]![field]).not.toEqual(before[field as keyof typeof before]);
      expect(rows[0]).toEqual(archived[0]);
    });

    it("refuses an archived row before anything is written", async () => {
      rows = [bundledAnchor(), marketplaceOverride({ status: "archived" })];
      const chosen = async () => rowDeps().chooseInstallRow?.(PKG, null, MARKETPLACE_ROW_ID);
      await expect(chosen()).rejects.toThrow("no longer the live row");
    });
  });

  it("refuses the write when there was no single live row to choose", async () => {
    rows = [{ ...override, status: "archived" }];
    const bound = makeCanonicalRowInstallDeps({ provenanceRegistryUrl: (url) => url });
    await bound.chooseInstallRow?.(samplePackage, null);
    rows = [structuredClone(builtIn)];
    await expect(bound.recordProvenance({ ...provenanceInput, packageName: samplePackage })).rejects.toThrow(
      /expected exactly 1 active installed_extension row/,
    );
    expect(sourceSwitchExtension).not.toHaveBeenCalled();
  });
});

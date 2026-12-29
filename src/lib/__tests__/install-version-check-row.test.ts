import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#7404: the check that an install keeps the installed version, and the
// activation that runs the install, must mean the same row. This drives the REAL
// `runHostExtensionInstallAndActivate` and the REAL check over one set of rows,
// for every tier an install can go to. Only the store and the pipeline are doubles.

type Row = {
  id: string;
  packageName: string;
  kind: string;
  status: string;
  version: string;
  isDefault: boolean;
  organizationId: string | null;
  ownerLevel: string;
  ownerId: string | null;
  source: { type: string; version?: string; integrity?: string };
};

const { picked, store, pipeline } = vi.hoisted(() => ({
  picked: [] as (string | null)[],
  store: { rows: [] as unknown[] },
  pipeline: vi.fn(),
}));

// The real choice, with a note of what it answered. Both callers load this module.
vi.mock("@cinatra-ai/extensions/static-bundle-anchor", async (importActual) => {
  const actual = await importActual<typeof import("@cinatra-ai/extensions/static-bundle-anchor")>();
  return {
    ...actual,
    pickRowForInstall: (...args: Parameters<typeof actual.pickRowForInstall>) => {
      const row = actual.pickRowForInstall(...args);
      picked.push((row as { id?: string } | null)?.id ?? null);
      return row;
    },
  };
});
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => structuredClone(store.rows),
}));
vi.mock("@/lib/extension-install-pipeline", () => ({
  installExtensionFromRegistry: pipeline,
  makeDefaultInstallPipelineDeps: async () => ({}),
}));

import { refuseInstallOfAnotherVersion } from "@cinatra-ai/extensions";
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";

const PACKAGE = "@acme/harbor-thing";
const PLATFORM = { organizationId: null, ownerLevel: "platform", ownerId: "__platform__" };
const WORKSPACE = { organizationId: null, ownerLevel: "workspace", ownerId: "__platform__" };
const ORGANIZATION = { organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1" };
// Every row has a kind of its own, so that the pipeline's input names the row too.
const row = (id: string, version: string, kind: string, type: string, place: typeof PLATFORM | typeof ORGANIZATION): Row => ({
  id,
  packageName: PACKAGE,
  kind,
  status: "active",
  version,
  isDefault: true,
  ...place,
  source: { type, version, ...(type === "bundled" ? {} : { integrity: "sha512-real" }) },
});
const ROWS = {
  "platform built-in": row("platform built-in", "1.0.0", "skill", "bundled", PLATFORM),
  "platform registry": row("platform registry", "1.1.0", "skill", "verdaccio", PLATFORM),
  "workspace registry": row("workspace registry", "2.0.0", "agent", "verdaccio", WORKSPACE),
  "workspace uploaded": row("workspace uploaded", "2.1.0", "agent", "local", WORKSPACE),
  "organization registry": row("organization registry", "3.0.0", "connector", "verdaccio", ORGANIZATION),
};
type Name = keyof typeof ROWS;
const TIERS = {
  platform: { ownership: PLATFORM, orgId: null, anchor: undefined },
  workspace: { ownership: WORKSPACE, orgId: null, anchor: { ownerLevel: "workspace" as const } },
  organization: { ownership: ORGANIZATION, orgId: "org-1", anchor: undefined },
};

// The live rows, and the row an install at each tier runs on (null: none).
const TABLE: { rows: Name[]; platform: Name | null; workspace: Name | null; organization: Name | null }[] = [
  { rows: ["platform built-in"], platform: "platform built-in", workspace: null, organization: null },
  { rows: ["platform registry"], platform: "platform registry", workspace: null, organization: null },
  { rows: ["workspace registry"], platform: "workspace registry", workspace: "workspace registry", organization: null },
  { rows: ["workspace uploaded"], platform: "workspace uploaded", workspace: "workspace uploaded", organization: null },
  { rows: ["organization registry"], platform: null, workspace: null, organization: "organization registry" },
  { rows: ["platform built-in", "workspace registry"], platform: "workspace registry", workspace: "workspace registry", organization: null },
  { rows: ["platform built-in", "workspace uploaded"], platform: null, workspace: "workspace uploaded", organization: null },
  { rows: ["platform registry", "workspace registry"], platform: null, workspace: "workspace registry", organization: null },
  { rows: ["platform registry", "workspace uploaded"], platform: null, workspace: "workspace uploaded", organization: null },
  { rows: ["platform built-in", "organization registry"], platform: "platform built-in", workspace: null, organization: "organization registry" },
  { rows: ["platform registry", "organization registry"], platform: "platform registry", workspace: null, organization: "organization registry" },
  { rows: ["workspace registry", "organization registry"], platform: "workspace registry", workspace: "workspace registry", organization: null },
  {
    rows: ["platform built-in", "workspace registry", "organization registry"],
    platform: "workspace registry",
    workspace: "workspace registry",
    organization: null,
  },
];
const CASES = TABLE.flatMap((line) =>
  (["platform", "workspace", "organization"] as const).map((tier) => [tier, line.rows.join(" + "), line[tier], line.rows] as const),
);

beforeEach(() => {
  picked.length = 0;
  pipeline.mockReset();
  pipeline.mockImplementation(async (input: { version: string }) => ({ installed: true, activated: true, storeDir: "/none", version: input.version }));
});

describe("the row an install runs on, and the row its version is checked against", () => {
  // red-first-expect: expected [] to deeply equal
  it.each(CASES)("an install at the %s tier over %s: %s", async (tierName, _over, expected, names) => {
    const tier = TIERS[tierName];
    const target = expected === null ? null : ROWS[expected];
    // An organization gets no copy of what the workspace has: refused before any version is compared.
    const superseded = tierName === "organization" && names.some((name) => name.startsWith("workspace"));
    const check = (version: string) =>
      refuseInstallOfAnotherVersion({ packageName: PACKAGE, version, actorOrgId: tier.orgId, rowOwnership: tier.ownership as never }).then(
        () => "passes",
        (err: Error) => err.message,
      );
    for (const order of [names, names.toReversed()]) {
      store.rows = order.map((name) => ROWS[name]);

      picked.length = 0;
      pipeline.mockClear();
      const result = await runHostExtensionInstallAndActivate(PACKAGE, tier.orgId, "9.0.0", tier.anchor);
      expect(picked).toEqual([expected]);
      if (target === null) {
        expect(result).toEqual({ finalized: false, activated: false, reason: "no-active-canonical-row" });
        expect(pipeline).not.toHaveBeenCalled();
      } else if (target.source.type === "verdaccio") {
        expect(pipeline.mock.calls.map(([input]) => input)).toEqual([
          { packageName: PACKAGE, version: "9.0.0", orgId: tier.orgId, expectedKind: target.kind },
        ]);
      } else {
        expect(result).toEqual({ activated: false, reason: "non-verdaccio-source" });
        expect(pipeline).not.toHaveBeenCalled();
      }

      picked.length = 0;
      // Every version that is installed somewhere, and one that is nowhere.
      for (const version of ["1.0.0", "1.1.0", "2.0.0", "2.1.0", "3.0.0", "9.0.0"]) {
        expect(await check(version)).toBe(
          superseded
            ? `"${PACKAGE}" is already installed for the whole workspace — refusing to install it for a single organization (the workspace install already reaches every organization; remove it first if an organization-only install is wanted).`
            : target === null || target.version === version
            ? "passes"
            : `${PACKAGE} ${target.version} is installed. An install does not change the version; use Update to change it to ${version}.`,
        );
      }
      expect(picked).toEqual(superseded ? [] : Array(6).fill(expected));
    }
  });
});

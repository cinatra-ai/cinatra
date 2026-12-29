// cinatra#1039 — dedupe-upward CONFLICT CLASSIFICATION (install-time). The
// analysis half: given a member already installed at a version different from
// the required pin, classify it as a clean upward-dedupe opportunity, a
// disjoint refusal (naming the blocking dependents + ranges — outcome 5), a
// not-self-satisfiable case, or an out-of-scope newer/downgrade — and prove the
// planner's INSTALLED_VERSION_CONFLICT refusal now CARRIES that evidence.
//
// Option B execution (owner-decided 2026-07-10): on the DEV/non-gatekept path a
// clean dedupe-upward now EMITS an `action:"update"` member (committed in-place
// upgrade), while the GATEKEPT path keeps the evidence-carrying hard refusal
// (its host-computed-set dedupe rides the deferred durable-restore subsystem).
// Both the classification and the planner-emission are covered below.
import { describe, expect, it, vi } from "vitest";

import {
  planDependencyInstall,
  classifyInstalledVersionConflict,
  DependencyPlanError,
  type DependencyPlanDeps,
  type MemberSummary,
  type RowOwnership,
} from "@/lib/extension-dependency-plan";
import type { ExtensionDependency, InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { maxSatisfyingVersion } from "@cinatra-ai/registries/src/version-compare";

function edge(packageName: string, over: Partial<ExtensionDependency> = {}): ExtensionDependency {
  return {
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    ...over,
  };
}

/** A live (active, verdaccio-sourced) canonical row with declared dependents. */
function row(
  packageName: string,
  version: string,
  dependencies: ExtensionDependency[] = [],
  organizationId: string | null = null,
): InstalledExtension {
  return {
    id: `row-${packageName}`,
    packageName,
    status: "active",
    organizationId,
    source: { type: "verdaccio", version },
    dependencies,
  } as unknown as InstalledExtension;
}

const D = "@cinatra-ai/shared-dep";

describe("classifyInstalledVersionConflict — dedupe-upward eligibility (#1039)", () => {
  it("installed NEWER than the pin → installed-newer (downgrade/side-by-side, out of scope)", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.3.0",
      pin: "0.2.3",
      newEdges: [],
      installedRows: [row(D, "0.3.0")],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "installed-newer" });
  });

  it("installed OLDER, every dependent admits the pin, no new deps → upgradable-clean", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.2.3",
      newEdges: [],
      installedRows: [
        row(D, "0.2.1"),
        // A live dependent whose required edge admits ^0.2.0 (so 0.2.3 is fine).
        row("@cinatra-ai/consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.0" } }),
        ]),
      ],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "upgradable-clean" });
  });

  it("installed OLDER but a dependent pins OUTSIDE the pin → disjoint-dependents naming it (outcome 5)", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.3.0",
      newEdges: [],
      installedRows: [
        row(D, "0.2.1"),
        // This dependent's edge admits only ~0.2.x — 0.3.0 would break it.
        row("@cinatra-ai/pinned-consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "~0.2.0" } }),
        ]),
      ],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c.kind).toBe("disjoint-dependents");
    if (c.kind === "disjoint-dependents") {
      expect(c.dependents).toContain("@cinatra-ai/pinned-consumer");
      // The evidence carries the dependent + its violated constraint.
      expect(c.detail).toContain("@cinatra-ai/pinned-consumer");
      expect(c.detail).toContain("0.2.0");
    }
  });

  it("multiple disjoint dependents are ALL named", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.3.0",
      newEdges: [],
      installedRows: [
        row(D, "0.2.1"),
        row("@cinatra-ai/consumer-a", "1.0.0", [
          edge(D, { versionConstraint: { kind: "exact", version: "0.2.1" } }),
        ]),
        row("@cinatra-ai/consumer-b", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "0.2.x" } }),
        ]),
      ],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c.kind).toBe("disjoint-dependents");
    if (c.kind === "disjoint-dependents") {
      expect(c.dependents).toEqual(
        expect.arrayContaining(["@cinatra-ai/consumer-a", "@cinatra-ai/consumer-b"]),
      );
    }
  });

  it("installed OLDER, dependents admit, but the NEW version needs an UNINSTALLED dep → upgradable-needs-own-deps", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.2.3",
      // 0.2.3 of D newly requires a dep that is not installed.
      newEdges: [edge("@cinatra-ai/new-transitive")],
      installedRows: [row(D, "0.2.1")],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "upgradable-needs-own-deps", unmetDeps: ["@cinatra-ai/new-transitive"] });
  });

  it("NEW version's required dep is installed but at a VIOLATING version → upgradable-needs-own-deps", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.2.3",
      newEdges: [
        edge("@cinatra-ai/transitive", {
          versionConstraint: { kind: "semver-range", range: "^2.0.0" },
        }),
      ],
      installedRows: [
        row(D, "0.2.1"),
        row("@cinatra-ai/transitive", "1.5.0"), // present but does NOT satisfy ^2.0.0
      ],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "upgradable-needs-own-deps", unmetDeps: ["@cinatra-ai/transitive"] });
  });

  it("NEW version's required dep is installed AND satisfying → upgradable-clean", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.2.3",
      newEdges: [
        edge("@cinatra-ai/transitive", {
          versionConstraint: { kind: "semver-range", range: "^2.0.0" },
        }),
      ],
      installedRows: [row(D, "0.2.1"), row("@cinatra-ai/transitive", "2.4.0")],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "upgradable-clean" });
  });

  it("a PEER/OPTIONAL new edge is not a self-satisfiability blocker (only auto-installable edges count)", () => {
    const c = classifyInstalledVersionConflict({
      packageName: D,
      installedVersion: "0.2.1",
      pin: "0.2.3",
      newEdges: [
        edge("@cinatra-ai/peer-only", { edgeType: "peer" }),
        edge("@cinatra-ai/optional-only", { requirement: "optional" }),
      ],
      installedRows: [row(D, "0.2.1")],
      orgId: null,
      isAutoInstallableEdge,
    });
    expect(c).toEqual({ kind: "upgradable-clean" });
  });
});

// The planner-level integration: the same evidence lands in the refusal.
type Pkg = { version: string; kind?: "connector"; dependencies?: ExtensionDependency[] };
function makeDeps(
  registry: Record<string, Pkg>,
  installed: InstalledExtension[],
): DependencyPlanDeps {
  return {
    fetchSummary: vi.fn(async (packageName: string): Promise<MemberSummary> => {
      const pkg = registry[packageName];
      if (!pkg) throw new Error(`fixture: no package ${packageName}`);
      return {
        resolvedVersion: pkg.version,
        kind: pkg.kind ?? "connector",
        manifest: {
          name: packageName,
          version: pkg.version,
          cinatra: { kind: pkg.kind ?? "connector", dependencies: pkg.dependencies ?? [] },
        },
      };
    }),
    parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
    isAutoInstallableEdge,
    readInstalledRows: async () => installed,
  };
}

const ROOT = "@cinatra-ai/root";

describe("planDependencyInstall — INSTALLED_VERSION_CONFLICT carries dedupe evidence (#1039)", () => {
  it("GATEKEPT disjoint refusal names the blocking dependent + its range (outcome 5; #1040 S3 keeps the gatekept fence)", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.3.0" } })] },
        [D]: { version: "0.3.0" },
      },
      [
        row(D, "0.2.1"),
        row("@cinatra-ai/pinned-consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "~0.2.0" } }),
        ]),
      ],
    );
    const gatekept = {
      root: { packageName: ROOT, version: "1.0.0" },
      orgId: null,
      closure: [
        { name: ROOT, version: "1.0.0" },
        { name: D, version: "0.3.0" },
      ],
    };
    await expect(planDependencyInstall(gatekept, deps)).rejects.toMatchObject({
      code: "INSTALLED_VERSION_CONFLICT",
    });
    try {
      await planDependencyInstall(gatekept, deps);
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("already installed at 0.2.1");
      expect(msg).toContain("would break");
      expect(msg).toContain("@cinatra-ai/pinned-consumer");
    }
  });

  it("Option B (dev path): a clean dedupe-upward EMITS an action:'update' member instead of refusing", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.3" } })] },
        [D]: { version: "0.2.3" },
      },
      [
        row(D, "0.2.1"),
        row("@cinatra-ai/consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.0" } }),
        ]),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null },
      deps,
    );
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    // The shared dep is an in-place committed upgrade to the new pin...
    expect(dMember.action).toBe("update");
    expect(dMember.installedRowId).toBe(`row-${D}`);
    expect(dMember.version).toBe("0.2.3");
    expect(dMember.alreadyInstalled).toBe(false);
    // ...ordered BEFORE the root (dependencies-first), and the root is a fresh install.
    const rootMember = plan.ordered.find((m) => m.packageName === ROOT)!;
    expect(rootMember.action).toBe("install");
    expect(plan.ordered.indexOf(dMember)).toBeLessThan(plan.ordered.indexOf(rootMember));
    expect(plan.ordered[plan.ordered.length - 1]!.packageName).toBe(ROOT);
  });

  it("Option B: the GATEKEPT path (closure provided) still REFUSES a clean dedupe-upward (keeps the hard refusal)", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.3" } })] },
        [D]: { version: "0.2.3" },
      },
      [
        row(D, "0.2.1"),
        row("@cinatra-ai/consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.0" } }),
        ]),
      ],
    );
    try {
      await planDependencyInstall(
        {
          root: { packageName: ROOT, version: "1.0.0" },
          orgId: null,
          // Gatekept: the authorize closure pins the same versions.
          closure: [
            { name: ROOT, version: "1.0.0" },
            { name: D, version: "0.2.3" },
          ],
        },
        deps,
      );
      expect.unreachable("the gatekept path must keep the hard refusal (durable-restore deferred)");
    } catch (e) {
      expect(e).toBeInstanceOf(DependencyPlanError);
      expect((e as DependencyPlanError).code).toBe("INSTALLED_VERSION_CONFLICT");
      const msg = (e as Error).message;
      expect(msg).toContain("every installed dependent admits 0.2.3");
      expect(msg).toContain(`extensions_update ${D}@0.2.3`);
    }
  });

  it("#1040 S3 (dev path): a DISJOINT conflict (empty admissible intersection) EMITS an action:'install-side-by-side' member carrying the evidence", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.3.0" } })] },
        [D]: { version: "0.3.0" },
      },
      [
        row(D, "0.2.1"),
        row("@cinatra-ai/pinned-consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "~0.2.0" } }),
        ]),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null },
      deps,
    );
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    expect(dMember.action).toBe("install-side-by-side");
    expect(dMember.version).toBe("0.3.0");
    expect(dMember.alreadyInstalled).toBe(false);
    // The evidence names the dependent whose constraint forced the split.
    expect(dMember.sideBySideEvidence?.dependents).toContain("@cinatra-ai/pinned-consumer");
    expect(dMember.sideBySideEvidence?.detail).toContain("@cinatra-ai/pinned-consumer");
    // The resolved conflict scope rides the member (platform rows here).
    expect(dMember.sideBySideScopeOrgId).toBeNull();
    // Dependencies-first; the root stays a fresh install and closes the plan.
    const rootMember = plan.ordered.find((m) => m.packageName === ROOT)!;
    expect(rootMember.action).toBe("install");
    expect(plan.ordered.indexOf(dMember)).toBeLessThan(plan.ordered.indexOf(rootMember));
  });

  it("#1040 S3: dedupe-upward stays PREFERRED — a non-empty admissible intersection (upgradable-clean) still emits 'update', never side-by-side", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.3" } })] },
        [D]: { version: "0.2.3" },
      },
      [
        row(D, "0.2.1"),
        row("@cinatra-ai/consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.0" } }),
        ]),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null },
      deps,
    );
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    expect(dMember.action).toBe("update");
    expect(dMember.sideBySideEvidence).toBeUndefined();
  });

  it("#1040 S3: 'upgradable-needs-own-deps' and 'installed-newer' classes STILL refuse on the dev path (side-by-side is disjoint-dependents only)", async () => {
    // installed-newer: D is installed NEWER than the pin the root needs.
    const newerDeps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "exact", version: "0.2.1" } })] },
        [D]: { version: "0.2.1" },
      },
      [row(D, "0.3.0")],
    );
    await expect(
      planDependencyInstall({ root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null }, newerDeps),
    ).rejects.toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });

    // upgradable-needs-own-deps: every dependent admits the pin but the NEW
    // version needs a transitive dep not present in a satisfying state.
    const needsOwnDeps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.3" } })] },
        [D]: { version: "0.2.3", dependencies: [edge("@cinatra-ai/new-transitive", { versionConstraint: { kind: "semver-range", range: "^1.0.0" } })] },
      },
      [row(D, "0.2.1")],
    );
    await expect(
      planDependencyInstall({ root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null }, needsOwnDeps),
    ).rejects.toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });
  });

  it("#1040 S3: a sibling row ALREADY AT THE PIN (side-by-side installed earlier) makes the member alreadyInstalled — idempotent re-plan", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.3.0" } })] },
        [D]: { version: "0.3.0" },
      },
      [
        // The DEFAULT row at the old version…
        row(D, "0.2.1"),
        // …and the NON-DEFAULT side-by-side row already at the pin.
        { ...row(D, "0.3.0"), id: "row-shared-sbs", isDefault: false, version: "0.3.0" } as unknown as InstalledExtension,
        row("@cinatra-ai/pinned-consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "~0.2.0" } }),
        ]),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null },
      deps,
    );
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    expect(dMember.alreadyInstalled).toBe(true);
    expect(dMember.action).toBe("install");
  });

  it("#1040 S3: multiple live DEFAULT rows in one scope (cross-owner ambiguity) fail CLOSED (MEMBER_UNRESOLVABLE), never an arbitrary conflict basis", async () => {
    const deps = makeDeps(
      {
        [ROOT]: { version: "1.0.0", dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.3.0" } })] },
        [D]: { version: "0.3.0" },
      },
      [
        row(D, "0.2.1"),
        { ...row(D, "0.2.2"), id: "row-shared-second-owner" } as unknown as InstalledExtension,
      ],
    );
    await expect(
      planDependencyInstall({ root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null }, deps),
    ).rejects.toMatchObject({ code: "MEMBER_UNRESOLVABLE" });
  });

  it("org-scoped install conflicting with a PLATFORM row evaluates dependents at the PLATFORM scope (scope-fallback regression)", async () => {
    // The install runs at org "org-1", but D is installed only at the PLATFORM
    // scope (organizationId null). A PLATFORM dependent pins ~0.2.0. The
    // conflict row resolves (org-fallback) to the platform D — so admissibility
    // MUST be checked at platform scope, catching the platform dependent. A
    // naive check at org-1 scope would see no target row and MISS it.
    const deps = makeDeps(
      {
        [ROOT]: {
          version: "1.0.0",
          dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.3.0" } })],
        },
        [D]: { version: "0.3.0" },
      },
      [
        row(D, "0.2.1", [], null), // platform-scoped install of D
        row(
          "@cinatra-ai/platform-consumer",
          "1.0.0",
          [edge(D, { versionConstraint: { kind: "semver-range", range: "~0.2.0" } })],
          null, // platform-scoped dependent
        ),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: "org-1", closure: null },
      deps,
    );
    // #1040 S3: the dev-path disjoint class now goes SIDE-BY-SIDE — but the
    // scope-fallback regression this test guards is unchanged: the PLATFORM
    // dependent must be the one the classification caught (a naive org-scoped
    // check would see no target row, classify clean, and emit an in-place
    // update instead).
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    expect(dMember.action).toBe("install-side-by-side");
    expect(dMember.sideBySideEvidence?.dependents).toContain("@cinatra-ai/platform-consumer");
    // codex round-1: the member carries the RESOLVED (platform) scope — the
    // executor must install the side-by-side row next to the platform default,
    // not at the requesting org (which has no default sibling).
    expect(dMember.sideBySideScopeOrgId).toBeNull();
  });
});

// #1039 Option B — UPDATE-TIME slice: routing updateExtensionPackage /
// extensions_update through the planner emits the ROOT as a COMMITTED
// `action:"update"` member on the dev/non-gatekept path (new required deps
// still install fresh dependencies-first; a shared-dep dedupe-upward the update
// induces is its own committed update). The gatekept update path is deferred
// (durable-restore, #1296) and defensively stays a fresh install here.
describe("planDependencyInstall — #1039 update-time root (rootAction)", () => {
  it("dev path: rootAction:'update' EMITS the root as a committed action:'update' member (root last)", async () => {
    const deps = makeDeps({ [ROOT]: { version: "1.0.0" } }, [row(ROOT, "0.9.0")]);
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null, rootAction: "update" },
      deps,
    );
    const rootMember = plan.ordered.find((m) => m.packageName === ROOT)!;
    expect(rootMember.action).toBe("update");
    expect(rootMember.version).toBe("1.0.0");
    // The root is exempt from the already-installed skip (it IS the update target).
    expect(rootMember.alreadyInstalled).toBe(false);
    expect(plan.ordered[plan.ordered.length - 1]!.packageName).toBe(ROOT);
  });

  it("dev path: the new version's newly required dep auto-installs FRESH before the committed root update", async () => {
    const NEWDEP = "@cinatra-ai/new-dep";
    const deps = makeDeps(
      {
        [ROOT]: {
          version: "1.0.0",
          dependencies: [edge(NEWDEP, { versionConstraint: { kind: "semver-range", range: "^1.0.0" } })],
        },
        [NEWDEP]: { version: "1.0.0" },
      },
      // The root is installed at an older version; the new required dep is NOT installed.
      [row(ROOT, "0.9.0")],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null, rootAction: "update" },
      deps,
    );
    const depMember = plan.ordered.find((m) => m.packageName === NEWDEP)!;
    const rootMember = plan.ordered.find((m) => m.packageName === ROOT)!;
    expect(depMember.action).toBe("install"); // a fresh install of the new dep
    expect(rootMember.action).toBe("update"); // committed in-place root update
    // Dependencies-first: the new dep installs BEFORE the root update.
    expect(plan.ordered.indexOf(depMember)).toBeLessThan(plan.ordered.indexOf(rootMember));
    expect(plan.ordered[plan.ordered.length - 1]!.packageName).toBe(ROOT);
  });

  it("dev path: a shared-dep dedupe-upward the update induces is ALSO a committed update member", async () => {
    const deps = makeDeps(
      {
        [ROOT]: {
          version: "1.0.0",
          dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.3" } })],
        },
        [D]: { version: "0.2.3" },
      },
      [
        row(ROOT, "0.9.0"),
        row(D, "0.2.1"), // installed OLDER — a clean dedupe-upward
        row("@cinatra-ai/consumer", "1.0.0", [
          edge(D, { versionConstraint: { kind: "semver-range", range: "^0.2.0" } }),
        ]),
      ],
    );
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null, rootAction: "update" },
      deps,
    );
    const dMember = plan.ordered.find((m) => m.packageName === D)!;
    const rootMember = plan.ordered.find((m) => m.packageName === ROOT)!;
    expect(dMember.action).toBe("update"); // committed dedupe-upward of the shared dep
    expect(rootMember.action).toBe("update"); // committed root update
    expect(plan.ordered.indexOf(dMember)).toBeLessThan(plan.ordered.indexOf(rootMember));
  });

  it("gatekept path (closure provided): rootAction:'update' does NOT emit an update root (deferred slice)", async () => {
    const deps = makeDeps({ [ROOT]: { version: "1.0.0" } }, [row(ROOT, "0.9.0")]);
    const plan = await planDependencyInstall(
      {
        root: { packageName: ROOT, version: "1.0.0" },
        orgId: null,
        closure: [{ name: ROOT, version: "1.0.0" }],
        rootAction: "update",
      },
      deps,
    );
    // The gatekept update path keeps the direct in-place update; the planner
    // never realizes the root as an update member there (durable-restore #1296).
    expect(plan.ordered.find((m) => m.packageName === ROOT)!.action).toBe("install");
  });

  it("default rootAction is 'install' — a fresh install is unchanged (regression)", async () => {
    const deps = makeDeps({ [ROOT]: { version: "1.0.0" } }, []);
    const plan = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: null, closure: null },
      deps,
    );
    expect(plan.ordered.find((m) => m.packageName === ROOT)!.action).toBe("install");
  });
});

describe("planDependencyInstall — a dependency installed beside its bundled copy (#7108)", () => {
  const ROOT = "@cinatra-ai/root";
  const bundled = (version: string) =>
    ({ ...row(D, version), id: "bundled", source: { type: "bundled", packageName: D, version } }) as InstalledExtension;
  const installed = (version: string, id = "installed") => ({ ...row(D, version), id }) as InstalledExtension;
  const WORKSPACE = { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } as const;
  const ORGANIZATION = { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" } as const;
  const PLATFORM = { ownerLevel: "platform", ownerId: null, organizationId: null } as const;
  const plan = async (rows: InstalledExtension[], rowOwnership: RowOwnership = WORKSPACE, range = "^2.0.0",
    authorizeExistingRowMutation?: DependencyPlanDeps["authorizeExistingRowMutation"]) => {
    const manifests: Record<string, { version: string; dependencies: ExtensionDependency[] }> = {
      [ROOT]: {
        version: "1.0.0",
        dependencies: [edge(D, { versionConstraint: { kind: "semver-range", range } })],
      },
      [D]: { version: "2.0.0", dependencies: [] },
    };
    const { ordered } = await planDependencyInstall(
      { root: { packageName: ROOT, version: "1.0.0" }, orgId: rowOwnership.organizationId, rowOwnership, closure: null },
      {
        fetchSummary: async (name) => ({
          resolvedVersion: manifests[name]!.version,
          kind: "connector",
          manifest: { name, version: manifests[name]!.version, cinatra: { kind: "connector", dependencies: manifests[name]!.dependencies } },
        }),
        parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
        isAutoInstallableEdge,
        readInstalledRows: async () => rows,
        authorizeExistingRowMutation,
      },
    );
    return ordered.find((m) => m.packageName === D);
  };

  it.each(["1.0.0", "2.0.0"])("updates the installed one when the bundled copy is at %s", async (version) => {
    expect(await plan([bundled(version), installed("1.0.0")])).toMatchObject({
      action: "update",
      installedRowId: "installed",
      alreadyInstalled: false,
    });
  });

  it.each([ORGANIZATION, WORKSPACE])("installs a dependency that is only bundled for the $ownerLevel of the extension", async (owner) => {
    const member = await plan([bundled("1.0.0")], owner);
    expect(member).toMatchObject({ action: "install", version: "2.0.0", alreadyInstalled: false, rowOwnership: owner });
    expect(member).not.toHaveProperty("installedRowId");
  });

  it("asks for the permission to change the bundled copy before it plans one that overrides it", async () => {
    const asked = vi.fn(async () => { throw new Error("platform-owned rows require platform admin"); });
    await expect(plan([bundled("1.0.0")], ORGANIZATION, undefined, asked)).rejects.toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });
    expect(asked).toHaveBeenCalledWith(expect.objectContaining({ id: "bundled" }));
  });

  it.each([PLATFORM, WORKSPACE].flatMap((owner) => ["1.0.0", "2.1.0"].map((version) => ({ owner, version }))))(
    "uses the bundled copy at $version for an extension of the $owner.ownerLevel that accepts it", async ({ owner, version }) => {
    expect(await plan([bundled(version)], owner, ">=1.0.0")).toMatchObject({ version, alreadyInstalled: true, usesBundled: true, edges: [] });
  });

  it("refuses an extension of the platform that does not accept the bundled copy", async () => {
    await expect(plan([bundled("1.0.0")], PLATFORM)).rejects.toMatchObject({
      code: "INSTALLED_VERSION_CONFLICT",
      message: `${ROOT} needs ${D} at ^2.0.0, but ${D} comes with Cinatra at 1.0.0 and is updated together with it.`,
    });
  });

  it("refuses a version that a dependent of the bundled copy does not accept", async () => {
    const old = row("@cinatra-ai/old", "1.0.0", [edge(D, { versionConstraint: { kind: "semver-range", range: "^1.0.0" } })]);
    await expect(plan([bundled("1.0.0"), old])).rejects.toMatchObject({ code: "INSTALLED_VERSION_CONFLICT" });
  });

  it.each(["1.1.0", "2.0.0"])("refuses two installations of which neither is clearly the one in use (%s)", async (version) => {
    await expect(plan([installed("1.0.0", "one"), installed(version, "two")])).rejects.toMatchObject({
      code: "MEMBER_UNRESOLVABLE",
    });
  });

  describe("several extensions of one plan need it", () => {
    const [B, C] = ["@cinatra-ai/b", "@cinatra-ai/c"];
    /** "=1.5.0" stands for an exact version. */
    const needs = (packageName: string, range: string) => edge(packageName, {
      versionConstraint: range.startsWith("=") ? { kind: "exact", version: range.slice(1) } : { kind: "semver-range", range },
    });
    /** The registry answers for D by the range it is asked. Every version of B and C needs D as given. */
    const planAll = async (
      dependencies: ExtensionDependency[],
      { owner = WORKSPACE as RowOwnership, kind = "connector" as "connector" | "agent", b = "^1.1.0", c = "^1.2.0", shared = null as string | null, versions = ["1.0.0", "1.2.0"], unlisted = null as string | null } = {},
    ) => {
      const manifests: Record<string, { version: string; dependencies: ExtensionDependency[] }> = {
        [ROOT]: { version: "1.0.0", dependencies },
        [B]: { version: "1.0.0", dependencies: [needs(D, b)] },
        [C]: { version: "1.0.0", dependencies: [needs(D, c)] },
        [D]: { version: "", dependencies: [] },
      };
      const { ordered } = await planDependencyInstall(
        { root: { packageName: ROOT, version: "1.0.0" }, orgId: owner.organizationId, rowOwnership: owner, closure: null },
        {
          fetchSummary: async (name, range) => {
            const version = name === D ? (range === unlisted ? unlisted : maxSatisfyingVersion(versions, range)) : manifests[name]!.version;
            if (!version) throw Object.assign(new Error(`no version of ${name} in ${range}`), { code: "NO_SATISFYING_VERSION" });
            return {
              resolvedVersion: version, kind,
              manifest: { name, version, cinatra: { kind, dependencies: manifests[name]!.dependencies } },
            };
          },
          parseEdges: (manifest, packageName) => parseManifestDependencyEdges(manifest, { packageName }).edges,
          isAutoInstallableEdge,
          readInstalledRows: async () => [{ ...bundled("1.0.0"), kind } as InstalledExtension],
          sharedAgentVersionInUse: async () => shared,
        },
      );
      return ordered;
    };
    const first = needs(D, "^1.0.0");
    const [b, c] = [needs(B, "^1.0.0"), needs(C, "^1.0.0")];

    it.each([[first, b], [b, first], [first, b, c], [first, c, b], [b, first, c], [b, c, first], [c, first, b], [c, b, first]]
      .map((edges) => ({ edges, order: edges.map((e) => e.packageName.split("/")[1]).join(", ") })),
    )("installs the version all of them accept when the root names $order", async ({ edges }) => {
      const ordered = await planAll(edges);
      expect(ordered.filter((m) => m.packageName === D)).toMatchObject([
        { version: "1.2.0", overridesBundled: true, action: "install", alreadyInstalled: false },
      ]);
      expect(ordered.map((m) => m.packageName)).toEqual([D, ...(edges.includes(b) ? [B] : []), ...(edges.includes(c) ? [C] : []), ROOT]);
    });

    // The root's own needs are always read first. Between B and C the order is really the other way round.
    it.each([[[b, c]], [[c, b]]])("installs the version both accept when only the second one refuses the bundled copy", async (edges) => {
      for (const ranges of [{ b: "^1.0.0", c: "^1.1.0" }, { b: "^1.1.0", c: "^1.0.0" }]) {
        expect((await planAll(edges, ranges)).map((m) => `${m.packageName}@${m.version}`))
          .toEqual([`${D}@1.2.0`, `${B}@1.0.0`, `${C}@1.0.0`, `${ROOT}@1.0.0`]);
        await expect(planAll(edges, { ...ranges, owner: PLATFORM })).rejects.toMatchObject({
          message: `${ranges.b === "^1.1.0" ? B : C} needs ${D} at ^1.1.0, but ${D} comes with Cinatra at 1.0.0 and is updated together with it.`,
        });
      }
    });

    // The root's own needs are read first, so `first` and B really swap places here.
    it.each([
      { why: "the bundled copy serves neither", first: ">=2.0.0", b: "^2.0.0" },
      { why: "the bundled copy serves the wider one only", first: ">=1.0.0", b: "^2.0.0" },
      { why: "an exact version is needed", first: "*", b: "2.0.0" },
      { why: "one range has alternatives", first: "^1.5.0 || >=2.0.0", b: "2.0.0 - 2.9.0" },
    ])("chooses the version that serves all of them in either order: $why", async ({ first, b }) => {
      for (const [root, other] of [[first, b], [b, first]] as const) {
        const ordered = await planAll([needs(D, root), needs(B, "^1.0.0")], { b: other, versions: ["1.0.0", "2.0.0", "3.0.0"] });
        expect(ordered.map((m) => `${m.packageName}@${m.version}`)).toEqual([`${D}@2.0.0`, `${B}@1.0.0`, `${ROOT}@1.0.0`]);
      }
    });

    it("takes an exact version that the registry does not list, in either order", async () => {
      for (const [root, other] of [["=1.5.0", ">=1.1.0"], [">=1.1.0", "=1.5.0"]] as const) {
        const ordered = await planAll([needs(D, root), needs(B, "^1.0.0")], { b: other, versions: ["1.0.0", "2.0.0"], unlisted: "1.5.0" });
        expect(ordered.find((m) => m.packageName === D)).toMatchObject({ version: "1.5.0", overridesBundled: true });
      }
      await expect(planAll([needs(D, "=1.5.0"), needs(B, "^1.0.0")], { b: ">=1.6.0", versions: ["2.0.0"], unlisted: "1.5.0" })).rejects.toMatchObject({
        message: `No version of ${D} serves everything that needs it: ${ROOT} needs 1.5.0, ${B} needs >=1.6.0.`,
      });
    });

    it("chooses one version for three of them that no two ranges alone decide", async () => {
      for (const edges of [[needs(D, ">=1.0.0"), b, c], [needs(D, ">=1.0.0"), c, b]]) {
        const ordered = await planAll(edges, { b: "<3.0.0", c: "<2.0.0 || >=3.0.0", versions: ["1.0.0", "1.5.0", "2.0.0", "3.0.0"] });
        // The bundled 1.0.0 serves all three.
        expect(ordered.find((m) => m.packageName === D)).toMatchObject({ version: "1.0.0", usesBundled: true });
        const newer = await planAll(edges, { b: ">=1.1.0 <3.0.0", c: "<2.0.0 || >=3.0.0", versions: ["1.0.0", "1.5.0", "2.0.0", "3.0.0"] });
        expect(newer.find((m) => m.packageName === D)).toMatchObject({ version: "1.5.0", overridesBundled: true });
      }
    });

    it("names everything that needs it when no version serves all of them", async () => {
      for (const [root, other] of [["^1.1.0", "^2.0.0"], ["^2.0.0", "^1.1.0"]] as const) {
        await expect(planAll([needs(D, root), needs(B, "^1.0.0")], { b: other, versions: ["1.0.0", "1.2.0", "2.0.0"] })).rejects.toMatchObject({
          code: "RANGE_VIOLATION",
          message: `No version of ${D} serves everything that needs it: ${ROOT} needs ${root}, ${B} needs ${other}.`,
        });
      }
    });

    it("uses the bundled copy when all of them accept it", async () => {
      expect((await planAll([first, b, c], { b: "^1.0.0", c: "*" })).find((m) => m.packageName === D))
        .toMatchObject({ version: "1.0.0", usesBundled: true });
    });

    it.each([[[first, b]], [[b, first]]])("names the same extension in the refusal for the platform in either order", async (edges) => {
      await expect(planAll(edges, { owner: PLATFORM })).rejects.toMatchObject({
        code: "INSTALLED_VERSION_CONFLICT",
        message: `${B} needs ${D} at ^1.1.0, but ${D} comes with Cinatra at 1.0.0 and is updated together with it.`,
      });
    });

    it.each(["1.9.0", "0.9.0"].flatMap((shared) => [[first, b], [b, first]].map((edges) => ({ shared, edges }))))(
      "refuses a shared agent at $shared that one of them does not accept", async ({ shared, edges }) => {
        await expect(planAll(edges, { owner: PLATFORM, kind: "agent", b: "~1.0.0", shared })).rejects.toMatchObject({
          code: "INSTALLED_VERSION_CONFLICT",
          message: expect.stringMatching(new RegExp(`needs ${D} at .*, but ${D} is shared by all organizations and is installed at ${shared}\\.$`)),
        });
      });

    it.each([["1.9.0", "^1.0.0"], [null, "~1.0.0"]])(
      "plans with the bundled agent when the shared one is at %s and %s is needed", async (shared, range) => {
        expect((await planAll([first, b], { owner: PLATFORM, kind: "agent", b: range, shared })).find((m) => m.packageName === D))
          .toMatchObject({ version: "1.0.0", usesBundled: true });
      });
  });
});

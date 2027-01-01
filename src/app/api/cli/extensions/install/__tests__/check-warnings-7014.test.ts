// cinatra#7014: the answer of POST /api/cli/extensions/install says what the extension check
// found and which optional and peer dependencies are not installed. The real batch and the real
// planner run over packages and rows in memory.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  deps: null as unknown,
  rows: [] as Array<Record<string, unknown>>,
  manifests: {} as Record<string, { license?: string; cinatra: { kind: string; dependencies: unknown[] } }>,
  reads: [] as string[],
}));
vi.mock("@/lib/cli-api/route-guard", () => ({
  authorizeCliRequest: async () => ({ ok: true, actor: { userId: "admin-1", isPlatformAdmin: true, organizationId: "org-1", via: "bearer" } }),
}));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, seams.rows.filter((row) => row.packageName === name)])),
}));
vi.mock("@/lib/extension-install-batch", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/extension-install-batch")>();
  return {
    ...real,
    installExtensionWithDependencies: (input: Parameters<typeof real.installExtensionWithDependencies>[0]) => real.installExtensionWithDependencies(input, seams.deps as never),
    fetchRegistryExtensionSummary: async (name: string, version: string) => {
      seams.reads.push(`${name}@${version}`);
      return { resolvedVersion: version, kind: seams.manifests[name]!.cinatra.kind, manifest: seams.manifests[name] };
    },
  };
});

import { isAutoInstallableEdge } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges } from "@cinatra-ai/extensions/manifest-dependencies";
import { planDependencyInstall } from "@/lib/extension-dependency-plan";
import { POST } from "../route";

const ROOT = "@example-org/planner-agent";
const CONNECTOR = "@example-org/mail-connector";
const OTHER = "@example-org/note-skill";
const SKILL = "@example-org/tool-skill";
/** The version a package resolves to here. The one asked for resolves to another than the request names. */
const ASKED = "1.2.3";
const versionOf = (name: string) => (name === ROOT ? "1.2.4" : "2.0.1");
const edge = (packageName: string, kind: string, edgeType: string, requirement: string) => ({ packageName, kind, edgeType, requirement, versionConstraint: { kind: "exact", version: versionOf(packageName) } });
/** The manifest of a package of the check's own tests that has no finding, under another name. */
const manifest = (name: string, kind: string, dependencies: unknown[] = []) => {
  const good = JSON.parse(readFileSync(join(process.cwd(), `packages/extensions/check/test-packages/${kind}-good/package.json`), "utf8"));
  return { ...good, name, version: versionOf(name), cinatra: { ...good.cinatra, dependencies } };
};
const needs = (...dependencies: unknown[]) => void (seams.manifests[ROOT] = manifest(ROOT, "agent", dependencies));

/** What the check says of each package that is installed. */
const checks: Record<string, unknown> = {};
const installed: string[] = [];
const clean = { state: "checked", total: 0, warnings: [] };
const warned = { state: "checked", total: 1, warnings: [{ rule: "manifest.license-missing", file: "package.json", sentence: "Set license in package.json to the package’s license and include its matching text in LICENSE." }], note: "a note" };

beforeEach(() => {
  seams.rows = [];
  seams.reads = [];
  installed.length = 0;
  for (const name of Object.keys(checks)) delete checks[name];
  seams.manifests = {
    [CONNECTOR]: manifest(CONNECTOR, "connector"),
    [OTHER]: manifest(OTHER, "skill"),
    [SKILL]: manifest(SKILL, "skill"),
  };
  needs();
  seams.deps = {
    isGatekeptInstallEnabled: () => false,
    getActiveGrantContext: () => null,
    withGlobalLifecycleLock: (run: () => unknown) => run(),
    withSagaOwnedFanout: (_root: string, run: () => unknown) => run(),
    withPackageInstallLock: (_name: string, run: () => unknown) => run(),
    plan: (input: Parameters<typeof planDependencyInstall>[0]) =>
      planDependencyInstall(input, {
        fetchSummary: async (name) => ({ resolvedVersion: versionOf(name), kind: seams.manifests[name]!.cinatra.kind, manifest: seams.manifests[name] }) as never,
        parseEdges: (manifest, name) => parseManifestDependencyEdges(manifest, { packageName: name }).edges,
        isAutoInstallableEdge,
        readInstalledRows: async () => [],
      }),
    triggerAgentRuntimeReload: async () => ({ ok: true }),
    agentRuntimeNotLoaded: async () => null,
    installMember: async ({ packageName }: { packageName: string }) => {
      installed.push(packageName);
      return checks[packageName];
    },
    isMemberProtected: async () => false,
    listScopedRowIds: async (name: string) => (installed.includes(name) ? [`row-${name}`] : []),
    readInstallOp: async () => null,
    readLiveRowVersion: async () => ({ present: false }),
    ledger: { begin: async (batch: object) => batch, setPhase: async () => null, updateMember: async () => null, listActive: async () => [] },
    now: () => Date.now(),
  };
});

const answer = async () => {
  const request = new Request("https://inst.example/api/cli/extensions/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packageName: ROOT, version: ASKED }) });
  const response = await POST(request);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

describe("the check of the package", () => {
  it.each([
    ["a warning", warned],
    ["no warning", clean],
    ["a check that could not run", { state: "could-not-run", sentence: "could not run" }],
    ["a check that stopped", { state: "stopped-after-20-seconds", sentence: "stopped" }],
  ])("is in the answer: %s", async (_what, check) => {
    if (check === warned) delete seams.manifests[ROOT]!.license;
    checks[ROOT] = check;
    const body = await answer();
    expect(body.checkWarnings).toEqual(check);
    expect(body).not.toHaveProperty("dependencyCheckWarnings");
    expect(installed).toEqual([ROOT]);
  });
});

it("names a dependency installed with it that has warnings, and one without a result", async () => {
  needs(edge(OTHER, "skill", "runtime", "required"), edge(SKILL, "skill", "runtime", "required"));
  delete seams.manifests[OTHER]!.license;
  Object.assign(checks, { [ROOT]: clean, [OTHER]: warned, [SKILL]: { state: "could-not-run", sentence: "could not run" } });
  expect(await answer()).toMatchObject({
    checkWarnings: clean,
    dependencyCheckWarnings: { withWarnings: { total: 1, packageNames: [OTHER] }, withoutResult: { total: 1, packageNames: [SKILL] } },
  });
});

describe("the dependencies an install does not bring", () => {
  it("are listed when they are missing, read from the installed version, and the same packages are installed", async () => {
    needs(edge(CONNECTOR, "connector", "peer", "required"), edge("@example-org/wish", "skill", "runtime", "optional"), edge(SKILL, "skill", "runtime", "required"));
    seams.rows = [{ id: "row-1", packageName: CONNECTOR, status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-1" }];
    const body = await answer();
    expect(body.notInstalledDependencies).toEqual([{ packageName: "@example-org/wish", kind: "skill", edgeType: "runtime", requirement: "optional", version: "2.0.1" }]);
    expect(seams.reads).toEqual([`${ROOT}@1.2.4`]);
    expect(installed).toEqual([SKILL, ROOT]);
  });

  it("are said to be unread when the manifest cannot be read, and the install stands", async () => {
    seams.manifests[ROOT] = null as never;
    (seams.deps as { plan: unknown }).plan = async () => ({ ordered: [{ packageName: ROOT, version: versionOf(ROOT), typeId: "agent", action: "install", alreadyInstalled: false }] });
    const body = await answer();
    expect(body.dependenciesNotRead).toContain(ROOT);
    expect(body).not.toHaveProperty("notInstalledDependencies");
  });
});

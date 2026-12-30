// cinatra#7014: after an install, the optional and the peer dependencies of the
// package that are not installed are named. The install records below are in
// memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => rows.filter((row) => row.packageName === name)),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, rows.filter((row) => row.packageName === name)]))),
}));

import { readInstalledExtensionsByPackageName, readInstalledExtensionsByPackageNames } from "../canonical-store";

// Loaded before each test, so that without the module each test fails on its absence.
// red-first-expect: Cannot find module
let readNotInstalledDependencies: typeof import("../not-installed-dependencies").readNotInstalledDependencies;

const ROOT = "@acme/root-agent";
const ORG_A = { ownerLevel: "organization", ownerId: "org-a", organizationId: "org-a" } as const;
const PLATFORM = { ownerLevel: "platform", ownerId: null, organizationId: null } as const;
const WORKSPACE = { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } as const;
const edge = (packageName: string, edgeType: string, requirement: string, versionConstraint: object = { kind: "semver-range", range: "^1.0.0" }) => ({
  packageName,
  kind: "connector",
  edgeType,
  requirement,
  versionConstraint,
});
const install = (packageName: string, more: Record<string, unknown> = {}) =>
  rows.push({ id: `${packageName}-${rows.length}`, packageName, status: "active", isDefault: true, ownerLevel: "organization", organizationId: "org-a", dependencies: [], ...more });

beforeEach(async () => {
  ({ readNotInstalledDependencies } = await import("../not-installed-dependencies"));
  rows.length = 0;
});

describe("readNotInstalledDependencies", () => {
  it("names each optional and each peer dependency that is not installed", async () => {
    install(ROOT, {
      dependencies: [
        edge("@acme/wish-connector", "runtime", "optional"),
        edge("@acme/setup-connector", "install-time", "optional", { kind: "exact", version: "2.0.0" }),
        edge("@acme/peer-connector", "peer", "required"),
        { ...edge("@acme/may-connector", "peer", "optional"), kind: undefined },
        edge("@acme/must-connector", "runtime", "required"),
      ],
    });
    expect(await readNotInstalledDependencies(ROOT, ORG_A)).toEqual({
      notInstalledDependencies: [
        { packageName: "@acme/wish-connector", kind: "connector", edgeType: "runtime", requirement: "optional", version: "^1.0.0" },
        { packageName: "@acme/setup-connector", kind: "connector", edgeType: "install-time", requirement: "optional", version: "2.0.0" },
        { packageName: "@acme/peer-connector", kind: "connector", edgeType: "peer", requirement: "required", version: "^1.0.0" },
        { packageName: "@acme/may-connector", kind: null, edgeType: "peer", requirement: "optional", version: "^1.0.0" },
      ],
    });
  });

  it("leaves out what the package can already use, and only that", async () => {
    const names = ["own", "platform", "workspace", "locked", "other", "archived"].map((name) => `@acme/${name}-connector`);
    install(ROOT, { dependencies: names.map((name) => edge(name, "peer", "required")) });
    install("@acme/own-connector");
    install("@acme/platform-connector", { ownerLevel: "platform", organizationId: null });
    install("@acme/workspace-connector", WORKSPACE);
    install("@acme/locked-connector", { status: "locked" });
    install("@acme/other-connector", { organizationId: "org-b" });
    install("@acme/archived-connector", { status: "archived" });
    const answer = await readNotInstalledDependencies(ROOT, ORG_A);
    expect(answer.notInstalledDependencies?.map((dependency) => dependency.packageName)).toEqual([
      "@acme/other-connector",
      "@acme/archived-connector",
    ]);
  });

  it("looks from the place of the install: one for the platform cannot use what an organization has", async () => {
    install(ROOT, { ...PLATFORM, dependencies: [edge("@acme/own-connector", "peer", "required")] });
    install("@acme/own-connector");
    const answer = await readNotInstalledDependencies(ROOT, PLATFORM);
    expect(answer.notInstalledDependencies?.map((dependency) => dependency.packageName)).toEqual(["@acme/own-connector"]);
  });

  it("counts an agent for a workspace install where such an agent is installed: in the installer's organization", async () => {
    const agents = ["own", "foreign", "platform"].map((name) => ({ ...edge(`@acme/${name}-agent`, "runtime", "optional"), kind: "agent" }));
    const untold = { ...edge("@acme/untold", "runtime", "optional"), kind: undefined };
    install(ROOT, { ...WORKSPACE, dependencies: [...agents, untold, edge("@acme/own-connector", "runtime", "optional")] });
    install("@acme/own-agent");
    install("@acme/untold");
    install("@acme/foreign-agent", { organizationId: "org-b" });
    install("@acme/platform-agent", PLATFORM);
    install("@acme/own-connector");
    const answer = await readNotInstalledDependencies(ROOT, WORKSPACE, "org-a");
    expect(answer.notInstalledDependencies?.map((dependency) => dependency.packageName)).toEqual(["@acme/foreign-agent", "@acme/own-connector"]);
  });

  it("reads the installation that was made, whatever other one of the package stands beside it", async () => {
    // Each has one peer named after it; the rows come in both orders.
    const made = { platform: PLATFORM, workspace: WORKSPACE, organization: ORG_A };
    const all = [
      ...Object.entries(made).map(([name, anchor]) => ({ name, more: { ...anchor, status: name === "platform" ? "locked" : "active" } as Record<string, unknown> })),
      { name: "foreign", more: { organizationId: "org-b" } },
      { name: "second-version", more: { ...WORKSPACE, isDefault: false } },
      { name: "archived", more: { ...WORKSPACE, status: "archived" } },
    ];
    for (const order of [all, [...all].reverse()]) {
      rows.length = 0;
      for (const { name, more } of order) install(ROOT, { ...more, dependencies: [edge(`@acme/${name}-connector`, "peer", "required")] });
      for (const [name, anchor] of Object.entries(made)) {
        const answer = await readNotInstalledDependencies(ROOT, anchor);
        expect(answer.notInstalledDependencies?.map((dependency) => dependency.packageName)).toEqual([`@acme/${name}-connector`]);
      }
    }
  });

  it("does not answer with another installation when the one that was made is not there", async () => {
    install(ROOT, PLATFORM);
    expect(await readNotInstalledDependencies(ROOT, WORKSPACE)).toEqual({ dependenciesNotRead: expect.stringContaining(ROOT) });
  });

  it("answers an empty list when nothing is missing", async () => {
    install(ROOT);
    expect(await readNotInstalledDependencies(ROOT, ORG_A)).toEqual({ notInstalledDependencies: [] });
  });

  it("says that nobody looked when the records cannot be read or hold no such package", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await readNotInstalledDependencies(ROOT, ORG_A)).toEqual({ dependenciesNotRead: expect.stringContaining(ROOT) });
    // The first read is of the package, the second of its dependencies.
    install(ROOT, { dependencies: [edge("@acme/peer-connector", "peer", "required")] });
    for (const read of [readInstalledExtensionsByPackageName, readInstalledExtensionsByPackageNames]) {
      vi.mocked(read).mockRejectedValueOnce(new Error("connection refused at db.internal"));
      expect(await readNotInstalledDependencies(ROOT, ORG_A)).toEqual({ dependenciesNotRead: "The installed extensions could not be read." });
    }
  });
});

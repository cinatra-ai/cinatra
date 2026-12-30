// cinatra#7014: after an install, the optional and the peer dependencies of the
// package that are not installed are named. The store below is in memory and has
// no writer, so a write would fail the test.
// red-first-expect: Cannot find module
import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => rows.filter((row) => row.packageName === name)),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, rows.filter((row) => row.packageName === name)]))),
}));

import { readInstalledExtensionsByPackageName } from "../canonical-store";
import { readNotInstalledDependencies } from "../not-installed-dependencies";

const ROOT = "@acme/root-agent";
const edge = (packageName: string, edgeType: string, requirement: string, versionConstraint: object = { kind: "semver-range", range: "^1.0.0" }) => ({
  packageName,
  kind: "connector",
  edgeType,
  requirement,
  versionConstraint,
});
const install = (packageName: string, more: Record<string, unknown> = {}) =>
  rows.push({ id: `${packageName}-${rows.length}`, packageName, status: "active", organizationId: "org-a", dependencies: [], ...more });

beforeEach(() => {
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
    expect(await readNotInstalledDependencies(ROOT, "org-a")).toEqual({
      notInstalledDependencies: [
        { packageName: "@acme/wish-connector", kind: "connector", edgeType: "runtime", requirement: "optional", version: "^1.0.0" },
        { packageName: "@acme/setup-connector", kind: "connector", edgeType: "install-time", requirement: "optional", version: "2.0.0" },
        { packageName: "@acme/peer-connector", kind: "connector", edgeType: "peer", requirement: "required", version: "^1.0.0" },
        { packageName: "@acme/may-connector", kind: null, edgeType: "peer", requirement: "optional", version: "^1.0.0" },
      ],
    });
  });

  it("leaves out what the package can already use, and only that", async () => {
    const names = ["own", "platform", "locked", "other", "archived"].map((name) => `@acme/${name}-connector`);
    install(ROOT, { dependencies: names.map((name) => edge(name, "peer", "required")) });
    install("@acme/own-connector");
    install("@acme/platform-connector", { organizationId: null });
    install("@acme/locked-connector", { status: "locked" });
    install("@acme/other-connector", { organizationId: "org-b" });
    install("@acme/archived-connector", { status: "archived" });
    const answer = await readNotInstalledDependencies(ROOT, "org-a");
    expect(answer.notInstalledDependencies?.map((dependency) => dependency.packageName)).toEqual([
      "@acme/other-connector",
      "@acme/archived-connector",
    ]);
  });

  it("looks from the place of the install: one for the platform cannot use what an organization has", async () => {
    install(ROOT, { organizationId: null, dependencies: [edge("@acme/own-connector", "peer", "required")] });
    install("@acme/own-connector");
    expect((await readNotInstalledDependencies(ROOT, "org-a")).notInstalledDependencies).toHaveLength(1);
  });

  it("answers an empty list when nothing is missing", async () => {
    install(ROOT);
    expect(await readNotInstalledDependencies(ROOT, "org-a")).toEqual({ notInstalledDependencies: [] });
  });

  it("says that nobody looked when the records cannot be read or hold no such package", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await readNotInstalledDependencies(ROOT, "org-a")).toEqual({ dependenciesNotRead: expect.stringContaining(ROOT) });
    vi.mocked(readInstalledExtensionsByPackageName).mockRejectedValueOnce(new Error("connection refused at db.internal"));
    const answer = await readNotInstalledDependencies(ROOT, "org-a");
    expect(answer).toEqual({ dependenciesNotRead: "The installed extensions could not be read." });
  });
});

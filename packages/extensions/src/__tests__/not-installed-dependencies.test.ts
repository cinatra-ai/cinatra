// cinatra#7014: after an install, the optional and the peer dependencies that the
// installed version declares and that are not installed are named: by the reader
// itself, and in the answer of the install tool. The install records are in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";

const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, rows.filter((row) => row.packageName === name)]))),
}));
const registry = vi.hoisted(() => ({ resolved: vi.fn(), fetched: vi.fn(), install: vi.fn() }));
vi.mock("@cinatra-ai/registries", async (importOriginal) => ({ ...(await importOriginal<object>()), getPublishedExtensionSummary: registry.resolved }));
vi.mock("../index", () => ({ extensionRegistry: {} }));
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: registry.install,
  fetchRegistryExtensionSummary: registry.fetched,
}));

import { readInstalledExtensionsByPackageNames } from "../canonical-store";
import { readNotInstalledDependencies } from "../manifest-dependencies";
import { createExtensionsPrimitiveHandlers } from "../mcp/handlers";

const ROOT = "@acme/root-connector";
const ORG_A = { ownerLevel: "organization", organizationId: "org-a" } as const;
const PLATFORM = { ownerLevel: "platform", organizationId: null } as const;
const WORKSPACE = { ownerLevel: "workspace", organizationId: null } as const;
const edge = (packageName: string, edgeType: string, requirement: string, more: Record<string, unknown> = {}) => ({
  packageName,
  kind: "connector",
  edgeType,
  requirement,
  versionConstraint: { kind: "semver-range", range: "^1.0.0" },
  ...more,
});
const peer = (name: string, more?: Record<string, unknown>) => edge(`@acme/${name}`, "peer", "required", more);
const manifestOf = (...dependencies: unknown[]) => ({ name: ROOT, version: "1.2.0", cinatra: { kind: "connector", dependencies } });
const install = (name: string, more: Record<string, unknown>) =>
  rows.push({ id: `row-${rows.length}`, packageName: `@acme/${name}`, status: "active", isDefault: true, ...more });
const read = (manifest: unknown, anchor: Parameters<typeof readNotInstalledDependencies>[2] = ORG_A) =>
  readNotInstalledDependencies(ROOT, () => manifest, anchor);
const namesIn = (answer: { notInstalledDependencies?: Array<{ packageName: string }> }) =>
  answer.notInstalledDependencies?.map((dependency) => dependency.packageName);

beforeEach(() => {
  rows.length = 0;
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

// A made-up address with a credential, put together here because the secret scan reads each line.
const ADDRESS = ["https://someone", "made-up-token@git.example/repo.git"].join(":");

describe("readNotInstalledDependencies", () => {
  it("names each optional and each peer dependency, and no required one that an install brings", async () => {
    const manifest = manifestOf(
      edge("@acme/wish", "runtime", "optional"),
      edge("@acme/setup", "install-time", "optional", { versionConstraint: { kind: "exact", version: "2.0.0" } }),
      peer("peer", { kind: "skill" }),
      edge("@acme/may", "peer", "optional", { kind: undefined }),
      edge("@acme/must", "runtime", "required"),
      edge("@acme/must-first", "install-time", "required"),
    );
    expect(await read(manifest)).toEqual({
      notInstalledDependencies: [
        { packageName: "@acme/wish", kind: "connector", edgeType: "runtime", requirement: "optional", version: "^1.0.0" },
        { packageName: "@acme/setup", kind: "connector", edgeType: "install-time", requirement: "optional", version: "2.0.0" },
        { packageName: "@acme/peer", kind: "skill", edgeType: "peer", requirement: "required", version: "^1.0.0" },
        { packageName: "@acme/may", kind: null, edgeType: "peer", requirement: "optional", version: "^1.0.0" },
      ],
    });
  });

  it("leaves out what the package can use from its place, and nothing else", async () => {
    install("own", ORG_A);
    install("locked", { ...ORG_A, status: "locked" });
    install("platform", PLATFORM);
    install("workspace", WORKSPACE);
    install("foreign", { ownerLevel: "organization", organizationId: "org-b" });
    install("archived", { ...ORG_A, status: "archived" });
    const manifest = manifestOf(...["own", "locked", "platform", "workspace", "foreign", "archived"].map((name) => peer(name)));
    expect(namesIn(await read(manifest))).toEqual(["@acme/foreign", "@acme/archived"]);
    // Outside every organization, what one organization has is not there.
    expect(namesIn(await read(manifest, PLATFORM))).toEqual(["@acme/own", "@acme/locked", "@acme/foreign", "@acme/archived"]);
  });

  it.each([
    { kind: "git-ref", ref: ADDRESS },
    { kind: "git-ref", ref: "main" },
    { kind: "git-ref", ref: "1234567" },
    { kind: "semver-range", range: `1.0.0${" || 1.0.0".repeat(60)}` },
    { kind: "semver-range", range: `git+${ADDRESS}` },
    { kind: "exact", version: "made-up-token" },
    { kind: "exact", version: "1234567" },
    { kind: "exact", version: "^1.2.3" },
  ])("names a missing dependency without the text that is no version: %j", async (versionConstraint) => {
    expect(await read(manifestOf(edge("@acme/wish", "runtime", "optional", { versionConstraint })))).toEqual({
      notInstalledDependencies: [{ packageName: "@acme/wish", kind: "connector", edgeType: "runtime", requirement: "optional" }],
    });
  });

  it("names a missing dependency by each form of a package name", async () => {
    const names = ["@acme/_helper", "@_acme/other", "@acme/a.b_c~d", "@a-b/-c", "plain.name", "node_modules-of", "@acme/node_modules", `@acme/${"a".repeat(208)}`];
    expect(namesIn(await read(manifestOf(...names.map((name) => edge(name, "runtime", "optional")))))).toEqual(names);
  });

  it.each([ADDRESS, "node_modules", "favicon.ico", "Node_Modules", "_made-up", "@acme/.made-up", "@../made-up", "/srv/made-up/store", "../made-up", "@acme/wish\nmade up", `@acme/${"a".repeat(209)}`])(
    "says that nobody could look when the name of a missing dependency is no package name: %j",
    async (name) => {
      expect(await read(manifestOf(edge(name, "runtime", "optional"), edge("@acme/wish", "runtime", "optional")))).toEqual({
        dependenciesNotRead: `The optional and peer dependencies of ${ROOT} could not be compared with what is installed.`,
      });
    },
  );

  it("answers an empty list when all are installed, and when none is declared", async () => {
    install("own", ORG_A);
    expect(await read(manifestOf(peer("own")))).toEqual({ notInstalledDependencies: [] });
    expect(await read(manifestOf())).toEqual({ notInstalledDependencies: [] });
  });

  it.each([["agent"], [undefined]])("does not say that a dependency of the kind %j is missing in a workspace install", async (kind) => {
    const manifest = manifestOf(peer("helper", { kind }), peer("tool"));
    expect(await read(manifest, WORKSPACE)).toEqual({ dependenciesNotRead: expect.stringContaining(ROOT) });
    // It does where it looks everywhere such an agent can be, or finds it.
    expect(namesIn(await read(manifest, ORG_A))).toEqual(["@acme/helper", "@acme/tool"]);
    install("helper", PLATFORM);
    expect(namesIn(await read(manifest, WORKSPACE))).toEqual(["@acme/tool"]);
  });

  it("says that nobody could look, without the error, when the manifest or the records cannot be read", async () => {
    const notRead = { dependenciesNotRead: `The optional and peer dependencies of ${ROOT} could not be compared with what is installed.` };
    expect(await read(null)).toEqual(notRead);
    expect(await read(manifestOf({ packageName: "@acme/half" }))).toEqual(notRead);
    const failing = () => {
      throw new Error("connection refused at registry.internal");
    };
    expect(await readNotInstalledDependencies(ROOT, failing, ORG_A)).toEqual(notRead);
    vi.mocked(readInstalledExtensionsByPackageNames).mockRejectedValueOnce(new Error("connection refused at db.internal"));
    expect(await read(manifestOf(peer("own")))).toEqual(notRead);
  });
});

describe("the answer of extensions_install", () => {
  const CHECK = { state: "could-not-run", sentence: "The check could not run." };
  const actor: Actor = { actorType: "model", userId: "user-1", source: "agent", orgId: "org-a" };
  const call = (caller: Actor = actor) =>
    createExtensionsPrimitiveHandlers().extensions_install({ packageName: ROOT, packageVersion: "latest" }, caller);
  const manifest = manifestOf(peer("own"), peer("platform"), edge("@acme/wish", "runtime", "optional", { kind: "skill", versionConstraint: { kind: "semver-range", range: "^2.0.0" } }));
  const listed = (name: string, edgeType: string, requirement: string) => ({
    packageName: `@acme/${name}`, edgeType, requirement, ...(name === "wish" ? { kind: "skill", version: "^2.0.0" } : { kind: "connector", version: "^1.0.0" }),
  });

  beforeEach(() => {
    registry.resolved.mockReset().mockResolvedValue({ kind: "connector", resolvedVersion: "1.2.0", manifest });
    registry.fetched.mockReset().mockRejectedValue(new Error("not asked for"));
    registry.install.mockReset().mockResolvedValue({ checks: [{ packageName: ROOT, check: CHECK }] });
    install("own", ORG_A);
    install("platform", PLATFORM);
  });

  it("names what is not installed for the caller's organization, and asks for one install as before", async () => {
    expect(await call()).toEqual({
      success: true,
      packageName: ROOT,
      packageVersion: "1.2.0",
      checkWarnings: CHECK,
      notInstalledDependencies: [listed("wish", "runtime", "optional")],
    });
    expect(registry.install.mock.calls).toEqual([[{ packageName: ROOT, version: "1.2.0", actor }]]);
  });

  it("looks outside every organization for a caller without one", async () => {
    expect(await call({ ...actor, orgId: undefined })).toMatchObject({
      notInstalledDependencies: [listed("own", "peer", "required"), listed("wish", "runtime", "optional")],
    });
  });

  it("looks when the install is finished, not while it runs", async () => {
    let finish = (_result: object) => {};
    registry.install.mockReturnValue(new Promise<object>((resolve) => (finish = resolve)));
    const answer = call();
    await vi.waitFor(() => expect(registry.install).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Installed by someone else while this install still runs.
    install("wish", ORG_A);
    finish({ checks: [{ packageName: ROOT, check: CHECK }] });
    expect(await answer).toMatchObject({ success: true, notInstalledDependencies: [] });
  });

  it("reads the manifest of the installed version when resolving the version gave none", async () => {
    registry.resolved.mockResolvedValue({ kind: "connector", resolvedVersion: "1.2.0", manifest: null });
    registry.fetched.mockResolvedValue({ resolvedVersion: "1.2.0", kind: "connector", manifest });
    expect(await call()).toMatchObject({ notInstalledDependencies: [listed("wish", "runtime", "optional")] });
    expect(registry.fetched.mock.calls).toEqual([[ROOT, "1.2.0"]]);
  });

  it("stays a success when nobody could look", async () => {
    registry.resolved.mockResolvedValue({ kind: "connector", resolvedVersion: "1.2.0", manifest: null });
    expect(await call()).toEqual({ success: true, packageName: ROOT, packageVersion: "1.2.0", checkWarnings: CHECK, dependenciesNotRead: expect.stringContaining(ROOT) });
  });

  // red-first-pin: names nothing after an install that did not happen
  it("names nothing after an install that did not happen", async () => {
    registry.install.mockRejectedValue(Object.assign(new Error("requires a host rebuild"), { code: "REQUIRES_REBUILD" }));
    const answer = await call();
    expect(answer).toMatchObject({ success: false, requiresRebuild: true });
    expect(answer).not.toHaveProperty("notInstalledDependencies");
    expect(answer).not.toHaveProperty("dependenciesNotRead");
  });
});

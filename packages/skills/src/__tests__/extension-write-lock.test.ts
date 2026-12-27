import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { cloneConfiguredGitHubSkillRepository, installSkillPackageFromGitHub } from "../github";
import {
  deleteAgentSkillsForSlugs, setSkillPackageInstalledBy, syncInstalledSkillsToDatabase, uninstallSkillPackage,
  upsertSkill, writeSkillPackageAccessPolicy,
} from "../skills-store";

import { installedSkillPackages } from "../skill-packages";

const state = vi.hoisted(() => ({ root: "", replace: vi.fn(), revoke: vi.fn(), enqueue: vi.fn() }));
vi.mock("../extension-store-root", () => ({ getExtensionStoreSkillRootPath: () => state.root }));
vi.mock("../agent-skill-assignability", () => ({
  withSkillAssignmentTeardown: (_id: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("../skill-packages", async (original) => ({
  ...await original<typeof import("../skill-packages")>(),
  removeAllSkillPackageCoOwners: vi.fn(), removeAllSkillCoOwnersForPackage: vi.fn(),
  removeAllPolymorphicSkillPermissionsForPackage: vi.fn(), rebuildSkillsCatalog: vi.fn(),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({ deleteExtensionPermissions: vi.fn() }));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: state.enqueue, BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/anthropic-skill-config-service", () => ({ revokeSkillPackageUploadConsent: state.revoke }));
vi.mock("@/lib/agents-store", () => ({ matchAgentsToSkills: vi.fn() }));
vi.mock("../verdaccio", () => ({ installSkillPackageFromVerdaccio: vi.fn() }));
vi.mock("../skills-registry", () => ({ listInstalledSkills: vi.fn() }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: () => ({ dataPath: state.root, storePath: state.root }),
  readSkillCatalogFromDatabase: () => state.replace.mock.calls.at(-1)?.[0] ?? { skillPackages: [], skills: [] },
  replaceSkillCatalogInDatabase: state.replace,
}));
vi.mock("@/lib/skill-bundle-store", () => ({ isRedundantSkillBundleWrite: () => false }));
vi.mock("../storage/git-commit", () => ({ commitSkillChange: async () => {} }));
vi.mock("@/lib/connector-client-providers", () => ({
  resolveGitHubConnectionClient: () => null,
  requireGitHubConnectionClient: () => ({
    openRepositoryClient: async () => ({
      repository: { owner: "acme", repo: "example" },
      client: { rest: {
        repos: {
          get: async () => ({ data: { default_branch: "main" } }),
          getBranch: async () => ({ data: { commit: { commit: { tree: { sha: "tree" } } } } }),
        },
        git: {
          getTree: async () => ({ data: { tree: [
            { path: "skills", type: "tree" },
            { path: "skills/example/SKILL.md", type: "blob", mode: "100755", sha: "blob" },
          ] } }),
          getBlob: async () => ({ data: { content: "# Example" } }),
        },
      } },
    }),
  }),
}));

it.each([
  ["sync", "marker directory", 7], ["sync", "sync marker", 8],
  ["scan", "catalog", 1], ["scan", "prefill job", 2],
  ["uninstall", "catalog", 1], ["uninstall", "directory", 2],
  ["consent", "upload consent", 1], ["access", "package access", 1], ["installer", "package installer", 1],
  ["github", "remove old checkout", 1], ["github", "create checkout", 2],
  ["github", "create tree", 3], ["github", "create blob parent", 4],
  ["github", "write blob", 5], ["github", "chmod", 6], ["github", "write marker", 7],
  ["github", "repository catalog", 8],
  ["delete", "catalog", 1], ["delete", "skill directory", 2], ["delete", "empty parent", 3],
  ["agent", "replace catalog", 1], ["agent", "mkdir", 2], ["agent", "write SKILL.md", 3],
] as const)("%s stops before %s", async (source, _write, boundary) => {
  const lockModule = "@cinatra-ai/agents/extension-lifecycle-database-lock";
  const guard = await import(lockModule).catch(() => undefined);
  expect(guard).toBeDefined();
  state.root = await mkdtemp(path.join(tmpdir(), "skill-lock-"));
  state.replace.mockClear();
  state.enqueue.mockClear();
  state.revoke.mockClear();
  const repo = path.join(state.root, "workspace/acme/example");
  if (source === "github") {
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, ".cinatra-skill-source.json"), JSON.stringify({ packageId: "github:acme/example" }));
  }
  if (source === "scan") {
    await mkdir(path.join(repo, "skills/example"), { recursive: true });
    await writeFile(path.join(repo, "skills/example/SKILL.md"), "# Example");
    installedSkillPackages.push({
      packageId: "example", name: "example", slug: "example", description: "example", repositoryPath: repo,
    } as never);
  }
  if (source === "uninstall" || source === "access" || source === "installer") {
    await mkdir(repo, { recursive: true });
    state.replace({ skillPackages: [{
      id: "github:acme/example", packageId: "github:acme/example", isCustom: true, name: "example",
      slug: "example", description: "example", repositoryPath: repo, level: "workspace",
    }], skills: [] });
  }
  if (source === "delete") {
    await upsertSkill({ type: "agent", packageName: "example", name: "example", content: "# Example", prefillText: "-" });
  }
  const snapshot = async () => {
    const paths = (await readdir(state.root, { recursive: true })).sort();
    const modes = await Promise.all(paths.map(async (file) => (await stat(path.join(state.root, file))).mode));
    return { paths, modes, revoked: state.revoke.mock.calls.length, jobs: state.enqueue.mock.calls.length, writes: state.replace.mock.calls.length };
  };
  let before: unknown;
  let calls = 0;
  const spy = vi.spyOn(guard, "assertExtensionLifecycleLockHeld").mockImplementation(async () => {
    if (++calls < boundary) return;
    before ??= await snapshot();
    throw new guard.ExtensionLockLost();
  });
  try {
    const operation = source === "github" ? installSkillPackageFromGitHub("acme/example")
      : source === "sync" ? cloneConfiguredGitHubSkillRepository()
      : source === "scan" ? syncInstalledSkillsToDatabase()
      : source === "uninstall" ? uninstallSkillPackage("github:acme/example")
      : source === "consent" ? (await import("../extension-handler")).createSkillExtensionHandler().uninstall(
        { packageName: "acme/example", version: "1.0.0", registryUrl: "" }, {} as never,
      )
      : source === "access" ? writeSkillPackageAccessPolicy("github:acme/example", null)
      : source === "installer" ? setSkillPackageInstalledBy("github:acme/example", "admin")
      : source === "delete" ? deleteAgentSkillsForSlugs(["example"])
      : upsertSkill({ type: "agent", packageName: "@acme/example", name: "example", content: "# Example", prefillText: "-" });
    await operation.catch((error) => expect(error).toBeInstanceOf(guard.ExtensionLockLost));
    expect(calls).toBeGreaterThanOrEqual(boundary);
    expect(await snapshot()).toEqual(before);
  } finally {
    if (source === "scan") installedSkillPackages.pop();
    spy.mockRestore();
    await rm(state.root, { recursive: true, force: true });
  }
});

/**
 * Symlink / realpath containment test for github.ts's `assertWithinSkillsRoot`
 * guard (#300).
 *
 * github.ts's module graph (./skills-store -> @/lib/database -> notifications /
 * background-jobs) needs the full DB chain, so — exactly like github.test.ts —
 * we MOCK ./skills-store and the network deps rather than loading them. The
 * only skills-store surface the guard touches is `getSkillsDataRootPath`, which
 * we pin to a real temp directory so the guard canonicalizes against an on-disk
 * root we control and can plant a symlinked ancestor under.
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const tmpBase = mkdtempSync(path.join(os.tmpdir(), "cinatra-gh-symlink-guard-"));
const skillsRoot = path.join(tmpBase, "data", "skills");
const outsideDir = path.join(tmpBase, "outside");
mkdirSync(skillsRoot, { recursive: true });
mkdirSync(outsideDir, { recursive: true });
// On macOS /tmp -> /private/tmp; the guard's canonical root is the realpath.
const realSkillsRoot = realpathSync.native(skillsRoot);

vi.mock("server-only", () => ({}));

const { octokitInstance } = vi.hoisted(() => ({
  octokitInstance: {
    rest: {
      repos: { get: vi.fn(), getBranch: vi.fn() },
      git: { getTree: vi.fn(), getBlob: vi.fn() },
    },
  },
}));

vi.mock("@/lib/connector-client-providers", () => ({
  requireGitHubConnectionClient: () => ({
    getAccessToken: vi.fn(async () => ({ accessToken: "ghp_test", connection: {} })),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(async () => ({ selectedRepositoryFullName: null })),
  }),
  resolveGitHubConnectionClient: () => ({
    getAccessToken: vi.fn(async () => ({ accessToken: "ghp_test", connection: {} })),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(async () => ({ selectedRepositoryFullName: null })),
  }),
}));

vi.mock("octokit", () => ({
  Octokit: function MockOctokit() {
    return octokitInstance;
  },
}));

vi.mock("./skills-store", () => ({
  upsertRepositoryBackedSkillPackage: vi.fn(),
  getSkillsDataRootPath: vi.fn(() => skillsRoot),
}));

vi.mock("./compile-agent-skills", () => ({
  compileAndRegisterAgentSkillsForRepo: vi.fn(),
}));

import { assertWithinSkillsRoot, installSkillPackageFromGitHub } from "./github";

afterAll(() => {
  rmSync(tmpBase, { recursive: true, force: true });
});

describe("assertWithinSkillsRoot realpath/symlink containment (#300)", () => {
  const ERR = "escape";

  it("sanity: the mocked skills root resolves to our temp tree", () => {
    expect(realSkillsRoot).toBe(realpathSync.native(skillsRoot));
  });

  it("accepts a legitimate non-symlink directory inside the skills data root", () => {
    const dir = path.join(skillsRoot, "workspace", "owner", "repo");
    mkdirSync(dir, { recursive: true });
    expect(assertWithinSkillsRoot(dir, ERR)).toBe(path.resolve(dir));
  });

  it("accepts a not-yet-existing leaf inside the skills data root (nearest-ancestor realpath)", () => {
    const parent = path.join(skillsRoot, "workspace", "owner2");
    mkdirSync(parent, { recursive: true });
    const missingLeaf = path.join(parent, "repo-not-created");
    expect(assertWithinSkillsRoot(missingLeaf, ERR)).toBe(path.resolve(missingLeaf));
  });

  it("accepts the skills data root itself", () => {
    expect(assertWithinSkillsRoot(skillsRoot, ERR)).toBe(path.resolve(skillsRoot));
  });

  it("REJECTS a path whose ANCESTOR is a symlink pointing outside the root", () => {
    // <skillsRoot>/workspace/escape-link -> <outsideDir>. The lexical prefix
    // check passes (string is inside skillsRoot) but the real path is
    // <outsideDir>/owner/repo, outside the root — the realpath layer rejects.
    const linkParent = path.join(skillsRoot, "workspace");
    mkdirSync(linkParent, { recursive: true });
    const link = path.join(linkParent, "escape-link");
    try {
      rmSync(link, { force: true });
    } catch {
      /* noop */
    }
    symlinkSync(outsideDir, link, "dir");
    const target = path.join(link, "owner", "repo");
    expect(() => assertWithinSkillsRoot(target, ERR)).toThrow(ERR);
  });

  it("REJECTS the symlinked directory itself when it points outside", () => {
    const link = path.join(skillsRoot, "self-escape-link");
    try {
      rmSync(link, { force: true });
    } catch {
      /* noop */
    }
    symlinkSync(outsideDir, link, "dir");
    expect(() => assertWithinSkillsRoot(link, ERR)).toThrow(ERR);
  });
});

// ---------------------------------------------------------------------------
// Tree install (installSkillPackageFromGitHub) — per-entry containment skip.
// A tree entry whose path resolves outside the clone target is SKIPPED (its
// blob is never fetched or written) while a legitimate entry beside it is
// written inside the target.
// ---------------------------------------------------------------------------
describe("installSkillPackageFromGitHub per-entry containment skip (#300)", () => {
  it("skips tree entries that resolve outside the clone target and still writes the good entry", async () => {
    const target = path.join(skillsRoot, "workspace", "octo", "tree-repo");
    // Climbs out of the target into the workspace dir (still under the root).
    const escapeInRoot = path.resolve(target, "..", "..", "escape-in-root.txt");
    // Climbs out of the skills root entirely, into the outside directory.
    const escapeOutside = path.join(outsideDir, "escape-outside.txt");

    octokitInstance.rest.repos.get.mockResolvedValue({
      data: { default_branch: "main", description: "d", html_url: "https://example.invalid/r", license: null, owner: { login: "octo" } },
    });
    octokitInstance.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { commit: { tree: { sha: "tree-sha" } } } },
    });
    octokitInstance.rest.git.getTree.mockResolvedValue({
      data: {
        truncated: false,
        tree: [
          { path: "SKILL.md", type: "blob", sha: "sha-good", mode: "100644" },
          { path: "../../escape-in-root.txt", type: "blob", sha: "sha-escape-1", mode: "100644" },
          { path: "../../../../../outside/escape-outside.txt", type: "blob", sha: "sha-escape-2", mode: "100644" },
        ],
      },
    });
    octokitInstance.rest.git.getBlob.mockImplementation(async ({ file_sha }: { file_sha: string }) => ({
      data: { encoding: "utf8", content: file_sha === "sha-good" ? "GOOD BODY" : "ESCAPE PAYLOAD" },
    }));

    await installSkillPackageFromGitHub("octo/tree-repo");

    expect(readFileSync(path.join(target, "SKILL.md"), "utf8")).toBe("GOOD BODY");
    expect(existsSync(escapeInRoot)).toBe(false);
    expect(existsSync(escapeOutside)).toBe(false);
    const fetched = octokitInstance.rest.git.getBlob.mock.calls.map((c) => c[0].file_sha);
    expect(fetched).toEqual(["sha-good"]);
  });
});

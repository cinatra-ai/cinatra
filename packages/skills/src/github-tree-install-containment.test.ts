/**
 * Per-entry containment skip of the tree install (#300). A tree entry whose
 * path resolves outside the clone target is skipped (its blob is never fetched
 * or written) while a legitimate entry beside it is written inside the target.
 *
 * github.ts pulls in the DB chain through ./skills-store, so the skills store,
 * the connector client and its repository client are mocked; the skills data root is pinned
 * to a real temp directory.
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const tmpBase = mkdtempSync(path.join(os.tmpdir(), "cinatra-gh-tree-containment-"));
const skillsRoot = path.join(tmpBase, "data", "skills");
const outsideDir = path.join(tmpBase, "outside");
mkdirSync(skillsRoot, { recursive: true });
mkdirSync(outsideDir, { recursive: true });

const { octokitInstance } = vi.hoisted(() => ({
  octokitInstance: {
    rest: {
      repos: { get: vi.fn(), getBranch: vi.fn() },
      git: { getTree: vi.fn(), getBlob: vi.fn() },
    },
  },
}));

// Before the fix core asked the connector for a token (getAccessToken) and
// built its own client; the connector mock here offers only the repository
// client, so the earlier code fails at that call.
// red-first-expect: installSkillPackageFromRepository is not a function
vi.mock("server-only", () => ({}));

vi.mock("@/lib/connector-client-providers", () => ({
  requireGitHubConnectionClient: () => ({
    openRepositoryClient: vi.fn(async () => ({ client: octokitInstance, connection: {}, repository: null })),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(async () => ({ selectedRepositoryFullName: null })),
  }),
  resolveGitHubConnectionClient: () => ({
    openRepositoryClient: vi.fn(async () => ({ client: octokitInstance, connection: {}, repository: null })),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(async () => ({ selectedRepositoryFullName: null })),
  }),
}));


vi.mock("./skills-store", () => ({
  upsertRepositoryBackedSkillPackage: vi.fn(),
  getSkillsDataRootPath: vi.fn(() => skillsRoot),
}));

vi.mock("./compile-agent-skills", () => ({
  compileAndRegisterAgentSkillsForRepo: vi.fn(),
}));

import { installSkillPackageFromRepository } from "./github";

afterAll(() => {
  rmSync(tmpBase, { recursive: true, force: true });
});

describe("installSkillPackageFromRepository per-entry containment skip (#300)", () => {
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

    await installSkillPackageFromRepository("octo/tree-repo");

    expect(readFileSync(path.join(target, "SKILL.md"), "utf8")).toBe("GOOD BODY");
    expect(existsSync(escapeInRoot)).toBe(false);
    expect(existsSync(escapeOutside)).toBe(false);
    const fetched = octokitInstance.rest.git.getBlob.mock.calls.map((c) => c[0].file_sha);
    expect(fetched).toEqual(["sha-good"]);
  });
});

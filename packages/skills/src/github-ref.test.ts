/**
 * Hermetic tests for the GitHub-skill install path:
 *  - parseRepositoryReference rejects non-github hosts
 *  - installSkillPackageFromRepository clones at the resolved tree sha when a
 *    ref is supplied (annotated tag, lightweight tag, branch)
 *
 * The tests fully mock the connector repository client and the store layer — no network, no DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Before the fix core asked the connector for a token (getAccessToken) and
// built its own client; the connector mock here offers only the repository
// client, so the earlier code fails at that call.
// red-first-expect: parseRepositoryReference is not a function
vi.mock("server-only", () => ({}));

const {
  upsertMock,
  compileMock,
  getGitHubAccessTokenMock,
  getGitHubOAuthSettingsMock,
  octokitInstance,
} = vi.hoisted(() => {
  const upsertMock = vi.fn();
  const compileMock = vi.fn();
  const getGitHubAccessTokenMock = vi.fn();
  const getGitHubOAuthSettingsMock = vi.fn();
  const octokitInstance = {
    rest: {
      repos: {
        get: vi.fn(),
        getBranch: vi.fn(),
      },
      git: {
        getRef: vi.fn(),
        getTag: vi.fn(),
        getCommit: vi.fn(),
        getTree: vi.fn(),
        getBlob: vi.fn(),
      },
    },
  };
  return {
    upsertMock,
    compileMock,
    getGitHubAccessTokenMock,
    getGitHubOAuthSettingsMock,
    octokitInstance,
  };
});

vi.mock("@/lib/connector-client-providers", () => ({
  requireGitHubConnectionClient: () => ({
    openRepositoryClient: vi.fn(async () => ({ client: octokitInstance, connection: {}, repository: null })),
    getStatus: vi.fn(),
    getOAuthSettings: getGitHubOAuthSettingsMock,
  }),
  resolveGitHubConnectionClient: () => ({
    openRepositoryClient: vi.fn(async () => ({ client: octokitInstance, connection: {}, repository: null })),
    getStatus: vi.fn(),
    getOAuthSettings: getGitHubOAuthSettingsMock,
  }),
}));


vi.mock("./skills-store", () => ({
  upsertRepositoryBackedSkillPackage: upsertMock,
  getSkillsDataRootPath: vi.fn(() => path.join(process.cwd(), "data", "skills")),
}));

vi.mock("./compile-agent-skills", () => ({
  compileAndRegisterAgentSkillsForRepo: compileMock,
}));

// The actions module reads these at its top level.
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/agents-store", () => ({ readAgentsForSkillMatching: vi.fn() }));

import {
  parseRepositoryReference,
  parseRepositoryArchiveLink,
  repositoryArchiveZipUrl,
  installSkillPackageFromRepository,
} from "./github";

describe("parseRepositoryReference (host validation)", () => {
  it("accepts the owner/repo shorthand", () => {
    expect(parseRepositoryReference("owner/repo")).toEqual({ owner: "owner", repo: "repo" });
  });

  it("accepts https://github.com URLs", () => {
    expect(parseRepositoryReference("https://github.com/owner/repo")).toEqual({
      owner: "owner",
      repo: "repo",
    });
  });

  it("strips a trailing .git from the repo segment", () => {
    expect(parseRepositoryReference("https://github.com/owner/repo.git")).toEqual({
      owner: "owner",
      repo: "repo",
    });
  });

  it("rejects non-github hosts", () => {
    expect(parseRepositoryReference("https://gitlab.com/owner/repo")).toBeNull();
    expect(parseRepositoryReference("https://example.com/owner/repo")).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(parseRepositoryReference("")).toBeNull();
    expect(parseRepositoryReference("owner")).toBeNull();
  });

  // Path-injection guard (js/path-injection, code-scanning): owner/repo flow
  // verbatim into path.join(storeRoot, "workspace", owner, repo). The legacy
  // owner/repo regex accepted ".." as a path component, letting a reference
  // like "../.." escape the skills-store sandbox up to the data-root parent
  // and reach the clobber-guard fs reads (existsSync/readdirSync/readFileSync)
  // and the destructive rm/writeFile. The parser MUST reject any traversal.
  it("rejects path-traversal owner/repo segments", () => {
    expect(parseRepositoryReference("../..")).toBeNull();
    expect(parseRepositoryReference("..")).toBeNull();
    expect(parseRepositoryReference("owner/..")).toBeNull();
    expect(parseRepositoryReference("../repo")).toBeNull();
    expect(parseRepositoryReference(".../...")).toBeNull();
    expect(parseRepositoryReference("owner/.")).toBeNull();
    expect(parseRepositoryReference("https://github.com/owner/..%2F..%2Fevil")).toBeNull();
    expect(parseRepositoryReference("git@github.com:owner/../../x.git")).toBeNull();
    // Backslash separators (Windows-style traversal) must also be rejected.
    expect(parseRepositoryReference("owner/..\\..\\evil")).toBeNull();
  });

  it("still accepts legitimate owner/repo names with dots, dashes, underscores", () => {
    expect(parseRepositoryReference("octo-org/my.repo_name-2")).toEqual({
      owner: "octo-org",
      repo: "my.repo_name-2",
    });
  });
});

// ---------------------------------------------------------------------------
// THE ARCHIVE LINK (cinatra#3204 fix leg)
//
// The maintainer's ruling, in their words: "Anyone can download a ZIP of
// origin/main of a repo or a ZIP of a release - no need to be logged in at
// GitHub. The user provides that link and Cinatra gets the ZIP."
//
// So the link itself has to say everything the download needs: which
// repository, which ref (none = the default branch), and whether the link named
// a RELEASE - because a release's source archive lives under `refs/tags/`.
// ---------------------------------------------------------------------------
describe("parseRepositoryArchiveLink (the link says which archive to fetch)", () => {
  it("takes a repository page and names no ref", () => {
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: null,
      archive: "repository",
    });
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing.git")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: null,
      archive: "repository",
    });
    expect(parseRepositoryArchiveLink("acme/thing")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: null,
      archive: "repository",
    });
  });

  it("takes a branch page, including a branch name with slashes", () => {
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/tree/main")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: "main",
      archive: "repository",
    });
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/tree/feature/nested-name"),
    ).toEqual({ host: "github.com", owner: "acme", repo: "thing", ref: "feature/nested-name", archive: "repository" });
  });

  it("takes a release page and remembers that the ref is a TAG", () => {
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/releases/tag/sample-release-tag")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: "sample-release-tag",
      archive: "release",
    });
  });

  it("takes a direct source-archive ZIP link and KEEPS the namespace it named", () => {
    // A link that says refs/heads asked for a BRANCH, and one that says
    // refs/tags asked for a TAG. A repository carrying both a branch and a tag
    // called "main" has two different archives, so the qualification survives
    // the parse instead of being collapsed to the bare name.
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/archive/refs/heads/main.zip"),
    ).toEqual({ host: "github.com", owner: "acme", repo: "thing", ref: "refs/heads/main", archive: "repository" });
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/archive/refs/tags/sample-release-tag.zip"),
    ).toEqual({ host: "github.com", owner: "acme", repo: "thing", ref: "refs/tags/sample-release-tag", archive: "release" });
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/archive/main.zip")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: "main",
      archive: "repository",
    });
    expect(parseRepositoryArchiveLink("https://codeload.github.com/acme/thing/zip/HEAD")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "thing",
      ref: null,
      archive: "repository",
    });
  });

  it("REFUSES a link whose ref segments are present but unreadable, never falling back to the default branch", () => {
    // Every one of these SAYS it names a ref. Reading them as "no ref" would
    // download the default branch - other bytes than the operator pasted.
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/tree/%ZZ")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/tree/")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/archive/%ZZ.zip")).toBeNull();
    // An empty path segment is not a shape the host serves, and collapsing it
    // would silently change which ref was asked for.
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/tree/main//other")).toBeNull();
    // A qualified archive path with no ref after the namespace.
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/archive/refs/heads.zip"),
    ).toBeNull();
  });

  it("names the host it parsed, the site's own name for each of its front doors (cinatra#5070)", () => {
    for (const link of [
      "https://github.com/acme/thing",
      "https://www.github.com/acme/thing/tree/main",
      "https://codeload.github.com/acme/thing/zip/HEAD",
      "git@github.com:acme/thing.git",
      "acme/thing",
    ]) {
      expect(parseRepositoryArchiveLink(link)?.host, link).toBe("github.com");
    }
  });

  it("refuses a link outside the repository host", () => {
    expect(parseRepositoryArchiveLink("https://gitlab.com/acme/thing")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.example.com/acme/thing")).toBeNull();
    expect(parseRepositoryArchiveLink("https://example.com/acme/thing/archive/main.zip")).toBeNull();
  });

  it("refuses a link that names no repository, an unknown shape, or a traversing ref", () => {
    expect(parseRepositoryArchiveLink("")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.com/acme")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/issues/12")).toBeNull();
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing/releases")).toBeNull();
    // A percent-encoded traversal survives URL normalization, so the ref guard
    // is what has to refuse it.
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/tree/%2e%2e%2f%2e%2e%2fevil"),
    ).toBeNull();
    expect(
      parseRepositoryArchiveLink("https://github.com/acme/thing/archive/refs/heads/main.tar.gz"),
    ).toBeNull();
  });
});

describe("repositoryArchiveZipUrl (where the bytes come from)", () => {
  it("fetches the default branch when the link named no ref", () => {
    expect(
      repositoryArchiveZipUrl({ owner: "acme", repo: "thing", ref: null, archive: "repository" }),
    ).toBe("https://codeload.github.com/acme/thing/zip/HEAD");
  });

  it("fetches the named branch or tag, and a release under refs/tags", () => {
    expect(
      repositoryArchiveZipUrl({ owner: "acme", repo: "thing", ref: "main", archive: "repository" }),
    ).toBe("https://codeload.github.com/acme/thing/zip/main");
    expect(
      repositoryArchiveZipUrl({
        owner: "acme",
        repo: "thing",
        ref: "feature/nested-name",
        archive: "repository",
      }),
    ).toBe("https://codeload.github.com/acme/thing/zip/feature/nested-name");
    expect(
      repositoryArchiveZipUrl({ owner: "acme", repo: "thing", ref: "sample-release-tag", archive: "release" }),
    ).toBe("https://codeload.github.com/acme/thing/zip/refs/tags/sample-release-tag");
  });

  it("keeps an already-qualified ref exactly as the link qualified it", () => {
    expect(
      repositoryArchiveZipUrl({
        owner: "acme",
        repo: "thing",
        ref: "refs/heads/main",
        archive: "repository",
      }),
    ).toBe("https://codeload.github.com/acme/thing/zip/refs/heads/main");
    expect(
      repositoryArchiveZipUrl({
        owner: "acme",
        repo: "thing",
        ref: "refs/tags/sample-release-tag",
        archive: "release",
      }),
    ).toBe("https://codeload.github.com/acme/thing/zip/refs/tags/sample-release-tag");
  });
});

describe("installSkillPackageFromRepository (ref resolution)", () => {
  let refSuiteTmpRoot: string;
  let refSuiteCwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Isolate <cwd>/data/skills/<slug>/ writes per test — see clobber-guard
    // describe for rationale.
    refSuiteTmpRoot = await mkdtemp(path.join(os.tmpdir(), "cinatra-ref-"));
    refSuiteCwdSpy = vi.spyOn(process, "cwd").mockReturnValue(refSuiteTmpRoot);
    getGitHubAccessTokenMock.mockResolvedValue({ accessToken: "ghp_test", connection: {} });
    getGitHubOAuthSettingsMock.mockResolvedValue({ selectedRepositoryFullName: null });

    octokitInstance.rest.repos.get.mockResolvedValue({
      data: {
        default_branch: "main",
        description: "Test repo",
        html_url: "https://github.com/owner/repo",
        license: { spdx_id: "MIT" },
        owner: { login: "owner" },
      },
    });
    octokitInstance.rest.git.getTree.mockResolvedValue({
      data: { truncated: false, tree: [] },
    });
    upsertMock.mockResolvedValue({ skillPackage: { id: "github:owner/repo" }, skills: [] });
    compileMock.mockResolvedValue({ registered: [], skipped: [] });
  });

  afterEach(async () => {
    refSuiteCwdSpy.mockRestore();
    await rm(refSuiteTmpRoot, { recursive: true, force: true });
  });

  it("uses the default-branch tree sha when no ref is given (back-compat)", async () => {
    octokitInstance.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { commit: { tree: { sha: "default-branch-tree-sha" } } } },
    });

    await installSkillPackageFromRepository("owner/repo");

    expect(octokitInstance.rest.repos.getBranch).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      branch: "main",
    });
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree_sha: "default-branch-tree-sha" }),
    );
    // Ref-resolution endpoints should not be touched on the default-branch path.
    expect(octokitInstance.rest.git.getRef).not.toHaveBeenCalled();
  });

  it("resolves an annotated tag via getRef → getTag → getCommit", async () => {
    octokitInstance.rest.git.getRef.mockResolvedValue({
      data: { object: { type: "tag", sha: "annotated-tag-sha" } },
    });
    octokitInstance.rest.git.getTag.mockResolvedValue({
      data: { object: { sha: "commit-sha-from-tag" } },
    });
    octokitInstance.rest.git.getCommit.mockResolvedValue({
      data: { tree: { sha: "annotated-tag-tree-sha" } },
    });

    await installSkillPackageFromRepository("owner/repo", { ref: "release-1.2.3" });

    expect(octokitInstance.rest.git.getRef).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      ref: "tags/release-1.2.3",
    });
    expect(octokitInstance.rest.git.getTag).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      tag_sha: "annotated-tag-sha",
    });
    expect(octokitInstance.rest.git.getCommit).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      commit_sha: "commit-sha-from-tag",
    });
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree_sha: "annotated-tag-tree-sha" }),
    );
    // Default-branch path must NOT be taken when a ref is given.
    expect(octokitInstance.rest.repos.getBranch).not.toHaveBeenCalled();
  });

  it("resolves a lightweight tag (object.type === 'commit') without calling getTag", async () => {
    octokitInstance.rest.git.getRef.mockResolvedValue({
      data: { object: { type: "commit", sha: "lightweight-commit-sha" } },
    });
    octokitInstance.rest.git.getCommit.mockResolvedValue({
      data: { tree: { sha: "lightweight-tag-tree-sha" } },
    });

    await installSkillPackageFromRepository("owner/repo", { ref: "release-0.1.0" });

    expect(octokitInstance.rest.git.getTag).not.toHaveBeenCalled();
    expect(octokitInstance.rest.git.getCommit).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      commit_sha: "lightweight-commit-sha",
    });
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree_sha: "lightweight-tag-tree-sha" }),
    );
  });

  it("falls back to branch lookup when getRef returns a 404 for the tag", async () => {
    octokitInstance.rest.git.getRef.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
    octokitInstance.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { commit: { tree: { sha: "develop-branch-tree-sha" } } } },
    });

    await installSkillPackageFromRepository("owner/repo", { ref: "develop" });

    expect(octokitInstance.rest.repos.getBranch).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      branch: "develop",
    });
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree_sha: "develop-branch-tree-sha" }),
    );
  });

  it("throws a descriptive error when neither tag nor branch nor sha resolves", async () => {
    octokitInstance.rest.git.getRef.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
    octokitInstance.rest.repos.getBranch.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));

    await expect(installSkillPackageFromRepository("owner/repo", { ref: "ghost" })).rejects.toThrow(
      /GitHub ref "ghost" could not be resolved/,
    );
  });

  it("resolves a short commit sha via the sha fallback path", async () => {
    octokitInstance.rest.git.getRef.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
    octokitInstance.rest.repos.getBranch.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
    octokitInstance.rest.git.getCommit.mockResolvedValue({
      data: { tree: { sha: "short-sha-tree-sha" } },
    });

    await installSkillPackageFromRepository("owner/repo", { ref: "abc1234" });

    expect(octokitInstance.rest.git.getCommit).toHaveBeenCalledWith({
      owner: "owner",
      repo: "repo",
      commit_sha: "abc1234",
    });
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalledWith(
      expect.objectContaining({ tree_sha: "short-sha-tree-sha" }),
    );
  });

  it.each([404, 422])(
    "ends in the could-not-be-resolved error when the raw sha lookup answers %i (a sha GitHub does not know)",
    async (status) => {
      octokitInstance.rest.git.getRef.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
      octokitInstance.rest.repos.getBranch.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
      octokitInstance.rest.git.getCommit.mockRejectedValue(Object.assign(new Error("No commit found"), { status }));

      await expect(installSkillPackageFromRepository("owner/repo", { ref: "abc1234" })).rejects.toThrow(
        /GitHub ref "abc1234" could not be resolved/,
      );
    },
  );

  it.each([401, 403, 500])(
    "rethrows a %i from the raw sha lookup instead of reporting the ref as unresolved",
    async (status) => {
      octokitInstance.rest.git.getRef.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
      octokitInstance.rest.repos.getBranch.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
      octokitInstance.rest.git.getCommit.mockRejectedValue(Object.assign(new Error(`GitHub answered ${status}`), { status }));

      await expect(installSkillPackageFromRepository("owner/repo", { ref: "abc1234" })).rejects.toThrow(
        `GitHub answered ${status}`,
      );
    },
  );

  it("propagates non-404 errors from the tag lookup (does NOT classify as miss)", async () => {
    // 403 (rate-limit / auth) errors must propagate instead of being
    // classified as ref misses. The implementation uses Octokit's `status`
    // field to preserve security and observability signals.
    octokitInstance.rest.git.getRef.mockRejectedValue(
      Object.assign(new Error("API rate limit exceeded"), { status: 403 }),
    );

    await expect(installSkillPackageFromRepository("owner/repo", { ref: "release-1.0.0" })).rejects.toThrow(
      /API rate limit exceeded/,
    );
    expect(octokitInstance.rest.repos.getBranch).not.toHaveBeenCalled();
  });
});

describe("installSkillPackageFromRepository (clobber guard)", () => {
  let tmpRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Stub process.cwd() rather than chdir-ing — vitest runs test files in
    // parallel workers, and process.chdir leaks across files inside the
    // same worker. spyOn keeps the change local to this suite.
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cinatra-clobber-"));
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmpRoot);

    getGitHubAccessTokenMock.mockResolvedValue({ accessToken: "ghp_test", connection: {} });
    getGitHubOAuthSettingsMock.mockResolvedValue({ selectedRepositoryFullName: null });
    octokitInstance.rest.repos.get.mockResolvedValue({
      data: {
        default_branch: "main",
        description: "Test repo",
        html_url: "https://github.com/owner/repo",
        license: { spdx_id: "MIT" },
        owner: { login: "owner" },
      },
    });
    octokitInstance.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { commit: { tree: { sha: "default-tree-sha" } } } },
    });
    octokitInstance.rest.git.getTree.mockResolvedValue({
      data: { truncated: false, tree: [] },
    });
    upsertMock.mockResolvedValue({ skillPackage: { id: "github:owner/repo" }, skills: [] });
    compileMock.mockResolvedValue({ registered: [], skipped: [] });
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes a .cinatra-skill-source.json marker after a successful install", async () => {
    const result = await installSkillPackageFromRepository("owner/repo");
    const markerPath = path.join(result.repositoryPath, ".cinatra-skill-source.json");
    const raw = await readFile(markerPath, "utf8");
    const marker = JSON.parse(raw);
    expect(marker.packageId).toBe("github:owner/repo");
    expect(marker.repository).toBe("owner/repo");
    expect(marker.ref).toBeNull();
    expect(typeof marker.installedAt).toBe("string");
  });

  it("refuses to overwrite when an existing marker points at a different packageId", async () => {
    // Stage a marker that claims the slug belongs to a different repo.
    // GitHub installs land in the ownership-first layout
    // (getSkillsDataRootPath()/workspace/<owner>/<repo>), so the clobber guard
    // inspects THAT directory — stage the pre-existing state there.
    const targetDir = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    await mkdir(targetDir, { recursive: true });
    await writeFile(
      path.join(targetDir, ".cinatra-skill-source.json"),
      JSON.stringify({ packageId: "github:other-owner/other-repo" }),
      "utf8",
    );

    await expect(installSkillPackageFromRepository("owner/repo")).rejects.toThrow(
      /Refusing to overwrite an existing skill package at data\/skills\/owner-repo/,
    );
    // Octokit's tree fetch must not have been called when the guard fires.
    expect(octokitInstance.rest.git.getTree).not.toHaveBeenCalled();
  });

  it("allows reinstalling when the existing marker matches the same packageId", async () => {
    // GitHub installs land in the ownership-first layout
    // (getSkillsDataRootPath()/workspace/<owner>/<repo>), so the clobber guard
    // inspects THAT directory — stage the pre-existing state there.
    const targetDir = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    await mkdir(targetDir, { recursive: true });
    await writeFile(
      path.join(targetDir, ".cinatra-skill-source.json"),
      JSON.stringify({ packageId: "github:owner/repo" }),
      "utf8",
    );

    await expect(installSkillPackageFromRepository("owner/repo")).resolves.toBeDefined();
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalled();
  });

  it("refuses to install when a malformed marker cannot prove package provenance", async () => {
    // GitHub installs land in the ownership-first layout
    // (getSkillsDataRootPath()/workspace/<owner>/<repo>), so the clobber guard
    // inspects THAT directory — stage the pre-existing state there.
    const targetDir = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, ".cinatra-skill-source.json"), "{not-valid-json", "utf8");

    await expect(installSkillPackageFromRepository("owner/repo")).rejects.toThrow(
      /has no provenance marker/,
    );
    expect(octokitInstance.rest.git.getTree).not.toHaveBeenCalled();
  });

  it("refuses to install when a manually staged target dir is non-empty and has no marker", async () => {
    // GitHub installs land in the ownership-first layout
    // (getSkillsDataRootPath()/workspace/<owner>/<repo>), so the clobber guard
    // inspects THAT directory — stage the pre-existing state there.
    const targetDir = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, "SOMETHING.md"), "manual content", "utf8");

    await expect(installSkillPackageFromRepository("owner/repo")).rejects.toThrow(
      /has no provenance marker/,
    );
    expect(octokitInstance.rest.git.getTree).not.toHaveBeenCalled();
  });

  it("proceeds when target dir exists but is empty (half-finished install)", async () => {
    // GitHub installs land in the ownership-first layout
    // (getSkillsDataRootPath()/workspace/<owner>/<repo>), so the clobber guard
    // inspects THAT directory — stage the pre-existing state there.
    const targetDir = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    await mkdir(targetDir, { recursive: true });
    // No files dropped — dir is empty.

    await expect(installSkillPackageFromRepository("owner/repo")).resolves.toBeDefined();
    expect(octokitInstance.rest.git.getTree).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Path-injection containment for the clone/install fs writes
// (js/path-injection, code-scanning).
//
// The fail-closed `assertWithinSkillsRoot` barrier confines the install
// targetDirectory and the cloneGitHubRepoToDirectory rm/mkdir to the skills
// data root; the per-entry guard confines each materialized tree entry. These
// tests assert legitimate installs are byte-identical AND a GitHub-tree entry
// that tries to escape the clone target is never written outside it.
// ---------------------------------------------------------------------------
describe("installSkillPackageFromRepository (path-injection containment)", () => {
  let tmpRoot: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "cinatra-pathinj-"));
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tmpRoot);

    getGitHubAccessTokenMock.mockResolvedValue({ accessToken: "ghp_test", connection: {} });
    getGitHubOAuthSettingsMock.mockResolvedValue({ selectedRepositoryFullName: null });
    octokitInstance.rest.repos.get.mockResolvedValue({
      data: {
        default_branch: "main",
        description: "Test repo",
        html_url: "https://github.com/owner/repo",
        license: { spdx_id: "MIT" },
        owner: { login: "owner" },
      },
    });
    octokitInstance.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { commit: { tree: { sha: "default-tree-sha" } } } },
    });
    upsertMock.mockResolvedValue({ skillPackage: { id: "github:owner/repo" }, skills: [] });
    compileMock.mockResolvedValue({ registered: [], skipped: [] });
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("confines a legitimate install to <root>/workspace/<owner>/<repo> and writes the blob there", async () => {
    octokitInstance.rest.git.getTree.mockResolvedValue({
      data: {
        truncated: false,
        tree: [{ path: "SKILL.md", type: "blob", sha: "blob-sha", mode: "100644" }],
      },
    });
    octokitInstance.rest.git.getBlob.mockResolvedValue({
      data: { encoding: "utf8", content: "hello-skill" },
    });

    const result = await installSkillPackageFromRepository("owner/repo");

    const expectedTarget = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    expect(result.repositoryPath).toBe(expectedTarget);
    const written = await readFile(path.join(expectedTarget, "SKILL.md"), "utf8");
    expect(written).toBe("hello-skill");
  });

  it("skips a GitHub-tree entry whose path tries to escape the clone target", async () => {
    octokitInstance.rest.git.getTree.mockResolvedValue({
      data: {
        truncated: false,
        tree: [
          { path: "../../escape.md", type: "blob", sha: "evil-sha", mode: "100644" },
          { path: "ok.md", type: "blob", sha: "ok-sha", mode: "100644" },
        ],
      },
    });
    octokitInstance.rest.git.getBlob.mockImplementation(async ({ file_sha }: { file_sha: string }) => ({
      data: { encoding: "utf8", content: file_sha === "evil-sha" ? "ESCAPED" : "safe" },
    }));

    await installSkillPackageFromRepository("owner/repo");

    const target = path.join(tmpRoot, "data", "skills", "workspace", "owner", "repo");
    // The escaping entry must NOT have been written above the workspace dir.
    expect(existsSync(path.join(tmpRoot, "data", "skills", "workspace", "escape.md"))).toBe(false);
    expect(existsSync(path.join(tmpRoot, "data", "skills", "escape.md"))).toBe(false);
    // The legitimate sibling entry IS materialized inside the confined target.
    expect(await readFile(path.join(target, "ok.md"), "utf8")).toBe("safe");
  });
});

describe("repository install exports", () => {
  it("no longer carries the upload-form actions or the release lookup that only they called", async () => {
    const actions = await import("./actions");
    const github = await import("./github");
    const exported = [...Object.keys(actions), ...Object.keys(github)];

    expect(exported).not.toContain("fetchGitHubSkillRepoMetadata");
    expect(exported).not.toContain("installGitHubSkillExtension");
    expect(exported).not.toContain("fetchGitHubRepoMetadata");
  });
});

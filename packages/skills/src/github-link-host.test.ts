// red-first-expect: parseRepositoryArchiveLink is not a function
/**
 * Hermetic: the link parser only (no network, no store). Octokit and the store
 * layer are mocked so the module loads.
 *
 * cinatra#5070 — the host a link names is recorded exactly as the link wrote it:
 * lower case, an explicit non-default port kept, the default port dropped, never
 * user info. What the parser accepts is unchanged: it reads `url.hostname`
 * against its list, so a link with an explicit port was already accepted.
 */
import { describe, it, expect, vi } from "vitest";
import path from "node:path";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/connector-client-providers", () => ({
  requireGitHubConnectionClient: () => ({
    getAccessToken: vi.fn(),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(),
  }),
  resolveGitHubConnectionClient: () => ({
    getAccessToken: vi.fn(),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(),
  }),
}));

vi.mock("octokit", () => ({
  Octokit: function MockOctokit() {
    return {};
  },
}));

vi.mock("./skills-store", () => ({
  upsertRepositoryBackedSkillPackage: vi.fn(),
  getSkillsDataRootPath: vi.fn(() => path.join(process.cwd(), "data", "skills")),
}));

vi.mock("./compile-agent-skills", () => ({
  compileAndRegisterAgentSkillsForRepo: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/agents-store", () => ({ readAgentsForSkillMatching: vi.fn() }));

import { parseRepositoryArchiveLink } from "./github";

describe("parseRepositoryArchiveLink records the host the link wrote (cinatra#5070)", () => {
  it("accepts a link with an explicit non-default port, as it always did", () => {
    const link = parseRepositoryArchiveLink("https://github.com:8443/acme/thing/tree/main");
    expect(link).not.toBeNull();
    expect(link).toMatchObject({ owner: "acme", repo: "thing", ref: "main" });
  });

  it("records that host WITH its port", () => {
    expect(parseRepositoryArchiveLink("https://github.com:8443/acme/thing")?.host).toBe("github.com:8443");
    expect(parseRepositoryArchiveLink("https://www.github.com:8443/acme/thing")?.host).toBe("github.com:8443");
    expect(parseRepositoryArchiveLink("https://codeload.github.com:8443/acme/thing/zip/HEAD")?.host).toBe("github.com:8443");
  });

  it("reads :443 as no port", () => {
    expect(parseRepositoryArchiveLink("https://github.com:443/acme/thing")?.host).toBe("github.com");
    expect(parseRepositoryArchiveLink("https://github.com/acme/thing")?.host).toBe("github.com");
  });

  it("writes the host in lower case", () => {
    expect(parseRepositoryArchiveLink("https://GitHub.COM/acme/thing")?.host).toBe("github.com");
    expect(parseRepositoryArchiveLink("https://GITHUB.com:8443/acme/thing")?.host).toBe("github.com:8443");
  });

  it("never records user info", () => {
    const link = parseRepositoryArchiveLink("https://user:secret@github.com/acme/thing");
    expect(link?.host).toBe("github.com");
    expect(JSON.stringify(link)).not.toContain("secret");
  });

  it("still refuses a look-alike host, a user-info trick and a foreign host with a port", () => {
    for (const link of [
      "https://github.com.example.test/acme/thing",
      "https://evilgithub.com/acme/thing",
      "https://github.example.com/acme/thing",
      "https://github.com@example.test/acme/thing",
      "https://example.test:8443/acme/thing",
      "https://gitlab.com:8443/acme/thing",
    ]) {
      expect(parseRepositoryArchiveLink(link), link).toBeNull();
    }
  });
});

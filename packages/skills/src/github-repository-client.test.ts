// red-first-expect: getRepositoryClient is not a function
/**
 * cinatra#5069: the skill store and the repository install get their GitHub
 * REST client from the GitHub connector (`openRepositoryClient`), never from a
 * client library of core's own. Hermetic: the connector client and the store
 * layer are mocked, nothing reaches the network.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const { openRepositoryClientMock, connectorClient, connector } = vi.hoisted(() => ({
  openRepositoryClientMock: vi.fn(),
  connectorClient: { rest: { repos: {}, git: {} } },
  // false: the installed connector predates the repository client.
  connector: { offersRepositoryClient: true },
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/connector-client-providers", () => {
  const withoutRepositoryClient = {
    // The token road core used before; kept so the test reads the client core
    // returns rather than a missing member.
    getAccessToken: vi.fn(async () => ({ accessToken: "ghp_test", connection: { id: "token-road" } })),
    getStatus: vi.fn(),
    getOAuthSettings: vi.fn(async () => ({ selectedRepositoryFullName: null })),
  };
  const client = { ...withoutRepositoryClient, openRepositoryClient: openRepositoryClientMock };
  const current = () => (connector.offersRepositoryClient ? client : withoutRepositoryClient);
  return {
    requireGitHubConnectionClient: current,
    resolveGitHubConnectionClient: current,
  };
});

vi.mock("./skills-store", () => ({
  upsertRepositoryBackedSkillPackage: vi.fn(),
  getSkillsDataRootPath: vi.fn(() => path.join(process.cwd(), "data", "skills")),
}));

vi.mock("./compile-agent-skills", () => ({
  compileAndRegisterAgentSkillsForRepo: vi.fn(),
}));

import { getRepositoryClient } from "./github";

describe("getRepositoryClient opens the GitHub connector's repository client", () => {
  beforeEach(() => {
    connector.offersRepositoryClient = true;
    openRepositoryClientMock.mockReset();
    openRepositoryClientMock.mockResolvedValue({
      client: connectorClient,
      connection: { id: "conn-1" },
      repository: { owner: "acme", repo: "skills" },
    });
  });

  it("returns the connector's client and connection, and passes a named connection", async () => {
    const opened = await getRepositoryClient({ connectionId: "conn-1" });

    expect(openRepositoryClientMock).toHaveBeenCalledTimes(1);
    expect(openRepositoryClientMock).toHaveBeenCalledWith({ connectionId: "conn-1" });
    expect(opened.client).toBe(connectorClient);
    expect(opened.connection).toEqual({ id: "conn-1" });
  });

  it("never passes an empty connection id: an empty or blank one means no connection named", async () => {
    await getRepositoryClient({ connectionId: "" });
    await getRepositoryClient({ connectionId: "   " });
    await getRepositoryClient();

    expect(openRepositoryClientMock).toHaveBeenCalledTimes(3);
    for (const [input] of openRepositoryClientMock.mock.calls) {
      expect(input).toEqual({});
    }
  });

  it("returns the stored repository selection the connector reads, validated by core", async () => {
    const opened = await getRepositoryClient();
    expect(opened.repository).toEqual({ owner: "acme", repo: "skills" });

    openRepositoryClientMock.mockResolvedValueOnce({
      client: connectorClient,
      connection: null,
      repository: { owner: "acme", repo: "../escape" },
    });
    const unsafe = await getRepositoryClient();
    expect(unsafe.repository).toBeNull();
  });

  it("refuses with a clear reason when the installed connector offers no repository client", async () => {
    connector.offersRepositoryClient = false;
    await expect(getRepositoryClient()).rejects.toThrow(/does not offer a repository client/);
  });
});

describe("the skills package carries no GitHub client library", () => {
  it("does not depend on octokit", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const declared = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    expect(Object.keys(declared).filter((name) => name === "octokit" || name.startsWith("@octokit/"))).toEqual([]);
  });
});

/**
 * Pins the `detailPath` field + `markFirstPublishedIfCurrentScope` call site
 * on BOTH publish handlers (`agent_source_publish` and
 * `agent_registry_publish`).
 *
 * The chat assistant's publish instructions tell the LLM to
 * `[open](<detailPath>)`, so without the field on the response the LLM falls
 * back to constructing the broken `/agents/<packageName>` URL.
 *
 * This test pins both wires so regressions are caught. Mocks mirror the
 * source write-file rescoping setup; the only additional mocks are the
 * publish-path dependencies (license, destination resolver, dev-extensions
 * override).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockMarkFirstPublishedIfCurrentScope, mockReadInstanceIdentity } = vi.hoisted(() => ({
  mockMarkFirstPublishedIfCurrentScope: vi.fn(),
  mockReadInstanceIdentity: vi.fn(() => null as unknown),
}));

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: mockReadInstanceIdentity,
  markFirstPublishedIfCurrentScope: mockMarkFirstPublishedIfCurrentScope,
}));

const { mockPublishAgentPackageFromGitDir, mockPublishAgentPackage } = vi.hoisted(() => ({
  mockPublishAgentPackageFromGitDir: vi.fn(),
  mockPublishAgentPackage: vi.fn(),
}));

vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: mockPublishAgentPackage,
  publishAgentPackageFromGitDir: mockPublishAgentPackageFromGitDir,
}));

vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: vi.fn(async () => ({ tier: "permissive", spdxId: "MIT", reason: null })),
  LicenseDetectionRejectedError: class extends Error { code = "LICENSE_DETECTION_REJECTED"; },
  LicenseAcknowledgementRequiredError: class extends Error {
    code = "LICENSE_ACKNOWLEDGEMENT_REQUIRED";
    spdxId: string;
    constructor(spdxId: string) { super(`acknowledge ${spdxId}`); this.spdxId = spdxId; }
  },
}));

vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: vi.fn(async () => ({
    registryUrl: "http://127.0.0.1:4873",
    token: "ci-test-token",
    packageScope: "@cinatra",
    destinationId: "local",
  })),
  PublishDestinationNotConfiguredError: class extends Error { code = "PUBLISH_DESTINATION_NOT_CONFIGURED"; },
}));

vi.mock("@/lib/dev-extensions", () => ({
  readEffectivePublishScopeOverride: vi.fn(() => null),
}));

vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => ({
    registryUrl: "http://127.0.0.1:4873",
    token: "ci-test-token",
    packageScope: "@cinatra",
  })),
}));

// The claim preflight reads the database as soon as a package.json stands on disk.
vi.mock("../agent-template-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-template-identity")>()),
  preflightAgentPublishClaim: vi.fn(async () => null),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn(async () => undefined) }));

// Mock triggerWayflowReload so publish-handler tests can assert
// reload-call-count and verify the installedPendingReload path.
const { mockTriggerWayflowReload } = vi.hoisted(() => ({
  mockTriggerWayflowReload: vi.fn(),
}));
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: mockTriggerWayflowReload,
}));

// Heavyweight transitive mocks — copied from
// agent-source-write-files-name-rescoping.test.ts. Required to keep the
// import graph from pulling in openai / @anthropic-ai/sdk / recharts /
// etc., which aren't installed in worktree symlinked node_modules.
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill: vi.fn(),
  parseFrontmatter: vi.fn(),
  readLocalPackageSkillContent: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn(() => ({})) }));
vi.mock("@cinatra-ai/llm", () => ({
  getActorContext: () => null,
  getActorContextOrThrow: () => { throw new Error("not used"); },
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
  resolveProviderAdapter: () => null,
  ANTHROPIC_API_LOG_DIRECTORY: "/tmp",
  setAnthropicLoggingEnabled: () => {},
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
// The run preflight is replaced; the shared reading of a reload report
// (`agentRuntimeNotLoaded`, cinatra#5586) runs as it is.
vi.mock("../wayflow-preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wayflow-preflight")>()),
  preflightWayflowAgent: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(() => ({ riskLevel: "low", toolAccess: [], hasApprovalGates: false })),
}));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(() => process.cwd()),
  resolveDevExtensionSourceRoot: vi.fn(() => process.cwd()),
}));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: vi.fn((p: unknown) => p),
  injectCinatraLlmIntoApiNodes: vi.fn(),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("@/lib/mcp-pagination", () => ({
  decodeCursor: vi.fn(() => 0),
  buildListPage: vi.fn(() => ({ items: [], nextCursor: null })),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => true),
  requireAuthSession: vi.fn(),
  // Both people of the publish tests are members of the organization a session names.
  resolveOrgRoleForUser: vi.fn(async (orgId: string, userId: string) =>
    orgId === "org-session" && ["u-admin", "u-other"].includes(userId) ? "member" : undefined),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error { statusCode = 403; reason = "denied"; },
  can: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(async () => undefined),
  actorContextFromMcpRequest: vi.fn(() => null),
}));
const { mockReadAgentTemplateById, mockReadAgentVersionsByTemplate } = vi.hoisted(() => ({
  mockReadAgentTemplateById: vi.fn(),
  mockReadAgentVersionsByTemplate: vi.fn(),
}));

vi.mock("../store", () => ({
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
  // Mocks the registry-publish handler exercises:
  readAgentTemplateById: mockReadAgentTemplateById,
  readAgentVersionsByTemplate: mockReadAgentVersionsByTemplate,
  // Catch-all stubs for the broader store surface imported by handlers.ts.
  // Permissive to keep this test stable across sibling-handler refactors.
  createAgentTemplate: vi.fn(),
  createAgentVersion: vi.fn(),
  createAgentRun: vi.fn(),
  readAgentTemplates: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunsByTemplateRaw: vi.fn(),
  readAgentRunMessages: vi.fn(),
  appendAgentRunMessage: vi.fn(),
  transitionRunStatus: vi.fn(),
  RunTransitionError: class extends Error {},
  updateAgentTemplate: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentTemplateVersions: vi.fn(),
  readAgentTemplateVersionById: vi.fn(async () => null),
  diffSnapshots: vi.fn(),
  createAgentTemplateVersionIfChanged: vi.fn(),
  rollbackAgentTemplateToVersion: vi.fn(),
  setAgentTemplatePackageName: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  resolveRunCoOwnerUserIds: vi.fn(async () => []),
  readAgentTemplateByPackageName: vi.fn(async () => null),
}));
// cinatra#6316: a package published to the private destination installs
// through the shared install road; that road is replaced here.
const { mockInstallExtensionWithDependencies } = vi.hoisted(() => ({
  mockInstallExtensionWithDependencies: vi.fn(async () => ({})),
}));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
}));
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: mockInstallExtensionWithDependencies,
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  invokePrimitive: vi.fn(),
  createInProcessPrimitiveTransport: vi.fn(),
  PrimitiveInvocationError: class extends Error {},
}));

import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { resolvePublishDestination } from "@cinatra-ai/extensions/destination-resolver";
import { updateAgentTemplateOrigin } from "../store";
import { getAuthSession, resolveOrgRoleForUser } from "@/lib/auth-session";
import { preflightAgentPublishClaim } from "../agent-template-identity";
import { installAgentFromPackage } from "../install-from-package";

const TEST_SLUG = "source-publish-freeze-test";
let tmpRoot: string;
let originalCwd: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "source-publish-detail-freeze-"));
  originalCwd = process.cwd();
  process.chdir(tmpRoot);

  // resolveAgentRootDirForRead probes `<installDir>/cinatra-ai/<slug>/cinatra/oas.json`
  // — `installDir` is mocked above to return `process.cwd()` (== tmpRoot).
  // The vendor segment is `cinatra-ai/`. Create the minimum disk shape so the
  // handler proceeds past the directory existence check and the review gate.
  const agentDir = path.join(tmpRoot, "cinatra-ai", TEST_SLUG, "cinatra");
  await fs.mkdir(agentDir, { recursive: true });
  // Minimal valid OAS Flow so runDeterministicReview returns no blockers.
  const oasFixture = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: `${TEST_SLUG}-flow`,
    name: "Restore Test Agent",
    description: "Fixture for source-publish freeze publish-handler test.",
    metadata: { cinatra: { type: "node" } },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "Inputs",
        metadata: { cinatra: { required: ["url"] } },
        inputs: [{ title: "url", type: "string", format: "uri" }],
      },
      end: { component_type: "EndNode", id: "end" },
    },
  };
  await fs.writeFile(path.join(agentDir, "oas.json"), JSON.stringify(oasFixture));

  mockMarkFirstPublishedIfCurrentScope.mockReset();
  mockPublishAgentPackageFromGitDir.mockReset();
  mockPublishAgentPackage.mockReset();
  mockReadAgentTemplateById.mockReset();
  mockReadAgentVersionsByTemplate.mockReset();
  // Default to ok:false/no_token so reload doesn't affect existing assertions
  // on response shape. Tests that want a specific reload result override
  // per-call.
  mockTriggerWayflowReload.mockReset();
  mockTriggerWayflowReload.mockResolvedValue({ ok: false, reason: "no_token" });
});

afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

function buildSourcePublishRequest() {
  return {
    primitiveName: "agent_source_publish",
    input: { packageSlug: TEST_SLUG, destination: "private" as const },
    actor: {
      actorType: "user" as const,
      source: "ui" as const,
      userId: "u-admin",
      platformRole: "platform_admin",
    },
    mode: "deterministic" as const,
  };
}

function getSourcePublishHandler(): (req: unknown) => Promise<unknown> {
  return createAgentBuilderPrimitiveHandlers()["agent_source_publish"];
}

describe("agent_source_publish — detailPath + freeze-on-publish wiring", () => {
  it("returns detailPath of shape /agents/<vendor>/<slug>/new on published: true", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });

    const handler = getSourcePublishHandler();
    const result = (await handler(buildSourcePublishRequest())) as {
      error?: string;
      detailPath?: string;
      published?: boolean;
      packageName?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.published).toBe(true);
    expect(result.detailPath).toBe(`/agents/cinatra/${TEST_SLUG}/new`);
  });

  it("returns detailPath on alreadyPublished: true (republish path)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: true,
    });

    const handler = getSourcePublishHandler();
    const result = (await handler(buildSourcePublishRequest())) as {
      detailPath?: string;
      alreadyPublished?: boolean;
    };

    expect(result.alreadyPublished).toBe(true);
    expect(result.detailPath).toBe(`/agents/cinatra/${TEST_SLUG}/new`);
  });

  it("calls markFirstPublishedIfCurrentScope on published: true", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });

    const handler = getSourcePublishHandler();
    await handler(buildSourcePublishRequest());

    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledTimes(1);
    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledWith(`@cinatra/${TEST_SLUG}`);
  });

  it("calls markFirstPublishedIfCurrentScope on alreadyPublished: true (covers republish freeze gap)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: true,
    });

    const handler = getSourcePublishHandler();
    await handler(buildSourcePublishRequest());

    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledTimes(1);
    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledWith(`@cinatra/${TEST_SLUG}`);
  });

  it("surfaces namespaceFreezeWarning when the freeze call throws (best-effort, never rejects publish)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
    mockMarkFirstPublishedIfCurrentScope.mockImplementationOnce(() => {
      throw new Error("identity-store down");
    });

    const handler = getSourcePublishHandler();
    const result = (await handler(buildSourcePublishRequest())) as {
      published?: boolean;
      namespaceFreezeWarning?: string;
    };

    expect(result.published).toBe(true);
    expect(result.namespaceFreezeWarning).toBe("identity-store down");
  });

  // Catches: reading the membership again after the gate, where a failed read escapes as an error.
  it("reads the caller's organization once, so a later failed read does not stop the publish", async () => {
    vi.mocked(getAuthSession).mockResolvedValue({ user: { id: "u-admin", role: "admin" }, session: { activeOrganizationId: "org-session" } } as never);
    mockInstallExtensionWithDependencies.mockClear();
    vi.mocked(resolveOrgRoleForUser).mockReset().mockResolvedValueOnce("member" as never).mockRejectedValueOnce(new Error("membership read failed"));
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://registry.test",
      published: true,
      alreadyPublished: false,
    });
    try {
      const answer = await Promise.resolve(getSourcePublishHandler()(buildSourcePublishRequest())).catch((error: unknown) => ({ rejected: String(error) }));
      expect(answer).toMatchObject({ published: true });
      expect(resolveOrgRoleForUser).toHaveBeenCalledTimes(1);
      expect(vi.mocked(preflightAgentPublishClaim).mock.lastCall![0]).toMatchObject({ publisherOrgId: "org-session" });
      expect(mockInstallExtensionWithDependencies).toHaveBeenCalledTimes(1);
      expect(mockInstallExtensionWithDependencies).toHaveBeenCalledWith(expect.objectContaining({
        actor: expect.objectContaining({ orgId: "org-session" }),
        rowOwnership: { ownerLevel: "organization", ownerId: "org-session", organizationId: "org-session" },
      }));
    } finally {
      vi.mocked(getAuthSession).mockResolvedValue(null);
      vi.mocked(resolveOrgRoleForUser).mockReset();
    }
  });

  it("does NOT call markFirstPublishedIfCurrentScope when publish fails (neither published nor alreadyPublished)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: false,
    });

    const handler = getSourcePublishHandler();
    await handler(buildSourcePublishRequest());

    expect(mockMarkFirstPublishedIfCurrentScope).not.toHaveBeenCalled();
  });
});

// cinatra#6177 — the instance identity names the package in the file writer; the
// publisher sends that name, and the recorded origin must carry its scope. Both
// handlers are real; the publisher answers with the name it finds on disk.
describe("agent_source_write_files → agent_source_publish — one name", () => {
  it.each([
    ["equal to the namespace", "@acme"],
    ["different from the namespace", "@other"],
    ["of the build default", "@cinatra-ai"],
  ])("records the published scope when the registry config has a scope %s", async (_case, packageScope) => {
    mockReadInstanceIdentity.mockReturnValue({ instanceNamespace: "acme" });
    try {
      const handlers = createAgentBuilderPrimitiveHandlers();
      const { actor, mode } = buildSourcePublishRequest();
      const oas = await fs.readFile(path.join(tmpRoot, "cinatra-ai", TEST_SLUG, "cinatra", "oas.json"), "utf8");
      const written = await handlers["agent_source_write_files"]({
        primitiveName: "agent_source_write_files",
        input: {
          packageSlug: TEST_SLUG,
          packageJson: JSON.stringify({ name: "@proposed/x", version: "0.1.0", license: "MIT" }),
        },
        actor,
        mode,
      } as never);
      expect(written).not.toHaveProperty("error");
      await fs.writeFile(path.join(tmpRoot, "acme", TEST_SLUG, "cinatra", "oas.json"), oas);

      vi.mocked(resolvePublishDestination).mockResolvedValueOnce({
        registryUrl: "http://127.0.0.1:4873",
        uiUrl: "http://127.0.0.1:4873",
        token: "ci-test-token",
        packageScope,
      });
      mockPublishAgentPackageFromGitDir.mockImplementationOnce(async ({ agentDir }: { agentDir: string }) => {
        const { name } = JSON.parse(await fs.readFile(path.join(agentDir, "package.json"), "utf8"));
        return { packageName: name, packageVersion: "0.1.0", registryUrl: "http://127.0.0.1:4873", published: true, alreadyPublished: false };
      });
      vi.mocked(updateAgentTemplateOrigin).mockClear();
      const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as { packageName?: string };

      expect(result.packageName).toBe(`@acme/${TEST_SLUG}`);
      expect(vi.mocked(updateAgentTemplateOrigin).mock.calls[0]?.slice(0, 2)).toMatchObject([
        `@acme/${TEST_SLUG}`,
        { packageName: `@acme/${TEST_SLUG}`, scope: "@acme", visibility: "private" },
      ]);
    } finally {
      mockReadInstanceIdentity.mockReturnValue(null);
    }
  });

  it("keeps the scope of the config for a package of another namespace", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@someone/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
    vi.mocked(updateAgentTemplateOrigin).mockClear();
    await getSourcePublishHandler()(buildSourcePublishRequest());
    expect(vi.mocked(updateAgentTemplateOrigin).mock.calls[0]?.[1]).toMatchObject({ scope: "@cinatra" });
  });
});

// ---------------------------------------------------------------------------
// agent_registry_publish — symmetric coverage.
//
// Without these, a future revert that strips detailPath or the freeze call
// from the registry-publish return slips through the suite. The registry
// handler exercises a different code path (DB-saved templates, not on-disk
// source packages), but both handlers expose the same two surfaces, so the
// regression risk is symmetric.
// ---------------------------------------------------------------------------

function buildRegistryPublishRequest() {
  return {
    primitiveName: "agent_registry_publish",
    input: { templateId: "tmpl-test-1", semver: "0.1.0", changelog: "Initial release" },
    actor: {
      actorType: "user" as const,
      source: "ui" as const,
      userId: "u-admin",
      platformRole: "platform_admin",
    },
    mode: "deterministic" as const,
  };
}

function getRegistryPublishHandler(): (req: unknown) => Promise<unknown> {
  return createAgentBuilderPrimitiveHandlers()["agent_registry_publish"];
}

function setupRegistryTemplateMocks(): void {
  mockReadAgentTemplateById.mockResolvedValueOnce({
    id: "tmpl-test-1",
    name: "Registry Test Template",
    description: "Fixture for registry-publish regression test.",
    packageName: `@cinatra/${TEST_SLUG}`,
    packageVersion: null,
    executionProvider: "default",
    agentDependencies: null,
  });
  mockReadAgentVersionsByTemplate.mockResolvedValueOnce([
    {
      id: "ver-test-1",
      templateId: "tmpl-test-1",
      versionNumber: 1,
      contentHash: "fake-hash",
      snapshot: { name: "Registry Test Template", type: "node" },
    },
  ]);
}

describe("agent_registry_publish — detailPath + freeze-on-publish wiring", () => {
  it("returns detailPath of shape /agents/<vendor>/<slug>/new on published: true", async () => {
    setupRegistryTemplateMocks();
    mockPublishAgentPackage.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });

    const result = (await getRegistryPublishHandler()(buildRegistryPublishRequest())) as {
      error?: string;
      detailPath?: string;
      published?: boolean;
    };

    expect(result.error).toBeUndefined();
    expect(result.published).toBe(true);
    expect(result.detailPath).toBe(`/agents/cinatra/${TEST_SLUG}/new`);
  });

  it("returns detailPath on alreadyPublished: true (republish path)", async () => {
    setupRegistryTemplateMocks();
    mockPublishAgentPackage.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: true,
    });

    const result = (await getRegistryPublishHandler()(buildRegistryPublishRequest())) as {
      alreadyPublished?: boolean;
      detailPath?: string;
    };

    expect(result.alreadyPublished).toBe(true);
    expect(result.detailPath).toBe(`/agents/cinatra/${TEST_SLUG}/new`);
  });

  it("calls markFirstPublishedIfCurrentScope on published: true", async () => {
    setupRegistryTemplateMocks();
    mockPublishAgentPackage.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });

    await getRegistryPublishHandler()(buildRegistryPublishRequest());

    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledTimes(1);
    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledWith(`@cinatra/${TEST_SLUG}`);
  });

  it("calls markFirstPublishedIfCurrentScope on alreadyPublished: true", async () => {
    setupRegistryTemplateMocks();
    mockPublishAgentPackage.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: true,
    });

    await getRegistryPublishHandler()(buildRegistryPublishRequest());

    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledTimes(1);
    expect(mockMarkFirstPublishedIfCurrentScope).toHaveBeenCalledWith(`@cinatra/${TEST_SLUG}`);
  });

  it("surfaces namespaceFreezeWarning when the freeze call throws", async () => {
    setupRegistryTemplateMocks();
    mockPublishAgentPackage.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
    mockMarkFirstPublishedIfCurrentScope.mockImplementationOnce(() => {
      throw new Error("identity-store down");
    });

    const result = (await getRegistryPublishHandler()(buildRegistryPublishRequest())) as {
      published?: boolean;
      namespaceFreezeWarning?: string;
    };

    expect(result.published).toBe(true);
    expect(result.namespaceFreezeWarning).toBe("identity-store down");
  });
});

// ---------------------------------------------------------------------------
// agent_source_publish wires triggerWayflowReload exactly once per top-level
// publish call, and surfaces failure as installedPendingReload without rolling
// back the publish.
// ---------------------------------------------------------------------------

describe("agent_source_publish — reload wiring", () => {
  it("calls triggerWayflowReload exactly once on successful publish", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        added: [`cinatra/${TEST_SLUG}`],
        changed: [],
        removed: [],
        failed: [],
        agents: 5,
        last_reload_at: "2026-05-12T22:00:00+00:00",
      },
    });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      published?: boolean;
      installedPendingReload?: boolean;
      wayflowReload?: { ok: boolean };
    };

    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
    expect(result.published).toBe(true);
    expect(result.installedPendingReload).toBeUndefined();
    expect(result.wayflowReload?.ok).toBe(true);
    // cinatra#6316: the private publish installs through the shared install road.
    expect(mockInstallExtensionWithDependencies).toHaveBeenCalledWith(
      expect.objectContaining({
        packageName: `@cinatra/${TEST_SLUG}`,
        version: "0.1.0",
        allowedRootKinds: ["agent"],
      }),
    );
  });

  it("surfaces installedPendingReload:true when reload fails (publish stays durable)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: false,
      reason: "timeout",
      detail: "aborted after 10000ms",
    });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      published?: boolean;
      installedPendingReload?: boolean;
      wayflowReload?: { ok: boolean; reason?: string };
    };

    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
    expect(result.published).toBe(true);
    expect(result.installedPendingReload).toBe(true);
    expect(result.wayflowReload?.ok).toBe(false);
    expect(result.wayflowReload?.reason).toBe("timeout");
  });

  it("does NOT call triggerWayflowReload when publish fails (neither published nor alreadyPublished)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: false,
    });

    await getSourcePublishHandler()(buildSourcePublishRequest());

    expect(mockTriggerWayflowReload).not.toHaveBeenCalled();
  });

  it("does NOT call triggerWayflowReload when publishAgentPackageFromGitDir throws", async () => {
    mockPublishAgentPackageFromGitDir.mockRejectedValueOnce(
      new Error("verdaccio is down"),
    );

    const result = (await getSourcePublishHandler()(
      buildSourcePublishRequest(),
    )) as { error?: string };

    expect(result.error).toMatch(/verdaccio is down/);
    expect(mockTriggerWayflowReload).not.toHaveBeenCalled();
  });

  it("calls triggerWayflowReload on alreadyPublished republish (so a stale runtime can catch up)", async () => {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: false,
      alreadyPublished: true,
    });
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        added: [],
        changed: [],
        removed: [],
        failed: [],
        agents: 5,
        last_reload_at: "2026-05-12T22:01:00+00:00",
      },
    });

    await getSourcePublishHandler()(buildSourcePublishRequest());

    expect(mockTriggerWayflowReload).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// cinatra#5586 — agent_source_publish reads the runtime's reload report for the
// agent it published and warns, with the runtime's reason, when the runtime
// could not mount it. The publish stays durable.
// ---------------------------------------------------------------------------

describe("agent_source_publish — an agent the runtime could not mount is reported (cinatra#5586)", () => {
  const DEMO = "@example-org/demo-agent";

  function publishedDemo() {
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: DEMO,
      packageVersion: "0.1.0",
      registryUrl: "http://127.0.0.1:4873",
      published: true,
      alreadyPublished: false,
    });
  }

  it("warns with the runtime's reason when the report lists the published agent as failed", async () => {
    publishedDemo();
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        added: [],
        changed: [],
        removed: [],
        failed: [
          {
            label: "example-org/demo-agent",
            kind: "agent",
            error: "ValueError: unknown component type 'NoSuchNode'",
          },
        ],
        agents: 3,
        last_reload_at: "2026-12-07T00:00:00+00:00",
      },
    });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      error?: string;
      published?: boolean;
      warnings?: string[];
    };

    expect(result.error).toBeUndefined();
    expect(result.published).toBe(true);
    expect(result.warnings).toEqual([
      "The agent is installed, but the flow runtime has not loaded it (the runtime refused to mount example-org/demo-agent: ValueError: unknown component type 'NoSuchNode'), so it may not run until the runtime reloads or restarts.",
    ]);
  });

  it("warns when the reload was not delivered, and the publish stays durable", async () => {
    publishedDemo();
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: false,
      reason: "timeout",
      detail: "aborted after 10000ms",
    });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      published?: boolean;
      installedPendingReload?: boolean;
      warnings?: string[];
    };

    expect(result.published).toBe(true);
    expect(result.installedPendingReload).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toContain("the runtime reload did not succeed: timeout");
  });

  it("a report that cannot be read is a warning, never a failed publish", async () => {
    publishedDemo();
    // A delivered answer without its report: reading it throws.
    mockTriggerWayflowReload.mockResolvedValueOnce({ ok: true, report: null });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      error?: string;
      published?: boolean;
      warnings?: string[];
    };

    expect(result.error).toBeUndefined();
    expect(result.published).toBe(true);
    expect(result.warnings).toEqual([
      "The agent is installed, but the flow runtime's report on it could not be read, so it may not run until the runtime reloads or restarts.",
    ]);
  });

  // This case passes before cinatra#5586 too (no warning was ever given), so it
  // is declared for the red-first check.
  // red-first-pin: gives no warning when the report lists the published agent as added
  it("gives no warning when the report lists the published agent as added", async () => {
    publishedDemo();
    mockTriggerWayflowReload.mockResolvedValueOnce({
      ok: true,
      report: {
        added: ["example-org/demo-agent"],
        changed: [],
        removed: [],
        failed: [{ label: "example-org/other-agent", kind: "agent", error: "boom" }],
        agents: 3,
        last_reload_at: "2026-12-07T00:00:00+00:00",
      },
    });

    const result = (await getSourcePublishHandler()(buildSourcePublishRequest())) as {
      published?: boolean;
      warnings?: string[];
    };

    expect(result.published).toBe(true);
    expect(result.warnings).toBeUndefined();
  });
});

describe("agent_source_publish: the organization of the publisher", () => {
  /** A public publish by `u-admin`, who states no organization, while `signedIn` is signed in. */
  async function publishBeside(signedIn: string) {
    vi.mocked(getAuthSession).mockResolvedValue({ user: { id: signedIn }, session: { activeOrganizationId: "org-session" } } as never);
    vi.mocked(installAgentFromPackage).mockClear();
    vi.mocked(preflightAgentPublishClaim).mockClear();
    await fs.writeFile(
      path.join(tmpRoot, "cinatra-ai", TEST_SLUG, "package.json"),
      JSON.stringify({ name: `@cinatra/${TEST_SLUG}`, version: "0.1.0" }),
    );
    mockPublishAgentPackageFromGitDir.mockResolvedValueOnce({
      packageName: `@cinatra/${TEST_SLUG}`,
      packageVersion: "0.1.0",
      registryUrl: "http://registry.invalid",
      published: true,
      alreadyPublished: false,
    });
    const request = buildSourcePublishRequest();
    try {
      const result = await getSourcePublishHandler()({
        ...request,
        input: { ...request.input, destination: "public", licenseAcknowledged: true },
      });
      expect(result).toMatchObject({ published: true });
    } finally {
      vi.mocked(getAuthSession).mockResolvedValue(null);
    }
    expect(installAgentFromPackage).toHaveBeenCalledTimes(1);
    return {
      claimedFor: vi.mocked(preflightAgentPublishClaim).mock.calls[0]?.[0].publisherOrgId,
      installed: vi.mocked(installAgentFromPackage).mock.calls[0]?.[0],
    };
  }

  // Catches: asking for the organization without naming the publisher, so the claim
  // before the publish sees none and the installed agent belongs to the person.
  // red-first-pin: a public publish belongs to the organization of the publisher's own session
  it("a public publish belongs to the organization of the publisher's own session", async () => {
    const { claimedFor, installed } = await publishBeside("u-admin");
    expect(claimedFor).toBe("org-session");
    expect(installed).toMatchObject({ orgId: "org-session", ownerLevel: "organization", ownerId: "org-session" });
  });

  // Catches: publishing for the organization of another person who is signed in.
  it("a public publish beside another person's session does not belong to that person's organization", async () => {
    const { claimedFor, installed } = await publishBeside("u-other");
    expect(claimedFor).toBeUndefined();
    expect(installed).toMatchObject({ orgId: undefined, ownerLevel: "user", ownerId: "u-admin" });
  });
});

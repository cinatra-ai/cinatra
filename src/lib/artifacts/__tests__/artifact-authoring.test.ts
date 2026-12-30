/**
 * Artifact-authoring service unit tests.
 *
 *   npx vitest run src/lib/artifacts/__tests__/artifact-authoring.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  listArtifactsMock,
  registerAllObjectTypesMock,
  createSemanticArtifactMock,
  assertSemanticTypeMock,
  recordAuthoringInvocationMock,
  markCommittedMock,
  markAbortedMock,
  tombstoneArtifactMock,
  findFinalizedDeclarativeMock,
  runScopeQueryMock,
  recordLlmEmitMock,
  restampReusedRevisionMock,
  resolveAuthoringEdgeMock,
} = vi.hoisted(() => ({
  listArtifactsMock: vi.fn(),
  registerAllObjectTypesMock: vi.fn(),
  createSemanticArtifactMock: vi.fn(),
  assertSemanticTypeMock: vi.fn(),
  recordAuthoringInvocationMock: vi.fn(),
  markCommittedMock: vi.fn(),
  markAbortedMock: vi.fn(),
  tombstoneArtifactMock: vi.fn(),
  findFinalizedDeclarativeMock: vi.fn(async (): Promise<unknown> => null),
  runScopeQueryMock: vi.fn(async () => ({
    rows: [{ template_id: "template-1", owner_level: "organization", owner_id: "org-a", project_id: null as string | null }],
  })),
  recordLlmEmitMock: vi.fn(async () => undefined),
  restampReusedRevisionMock: vi.fn(async () => undefined),
  resolveAuthoringEdgeMock: vi.fn(
    async (): Promise<{ skillId: string; packageName: string } | null> => null,
  ),
}));

vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { listArtifacts: listArtifactsMock },
}));
// cinatra#2090 S3 — the authoring skill id is re-keyed onto the extension's
// declared `role:"authoring"` edge. Default: NO declared edge (an extension
// that still ships its own bundle), so the manifest list stands.
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForPackage: resolveAuthoringEdgeMock,
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: registerAllObjectTypesMock,
}));
vi.mock("../artifact-creation", () => ({
  createSemanticArtifact: createSemanticArtifactMock,
}));
vi.mock("../semantic-assertion-store", () => ({
  assertSemanticType: assertSemanticTypeMock,
}));
vi.mock("../authoring-recursion-ledger", () => ({
  recordAuthoringInvocation: recordAuthoringInvocationMock,
  markAuthoringInvocationCommitted: markCommittedMock,
  markAuthoringInvocationAborted: markAbortedMock,
  getAuthoringChain: vi.fn(),
}));
vi.mock("../artifact-service", () => ({
  tombstoneArtifact: vi.fn(),
}));
// cinatra#1428: the assertion-failure rollback is an internal COMPENSATING
// action — it tombstones through the retention layer directly (the actor was
// already authorized to create the row), never through the service's
// canonical `object.delete` gate, which would strand org-owned orphans for
// plain members.
vi.mock("../artifact-retention", () => ({
  tombstoneArtifact: tombstoneArtifactMock,
}));
// The uniform extension-access gate reads installed_extension (DB). These
// tests exercise search scoring / manifest shape, not access — allow all.
vi.mock("../artifact-extension-access", () => ({
  canAccessArtifactExtension: async () => true,
}));
// The generated map of declared names depends on the extensions on disk. Here no
// extension declares one, so the label follows from the id.
vi.mock("@/lib/generated/artifact-kind-labels", () => ({ GENERATED_ARTIFACT_KIND_LABELS: {} }));
// The in-run emits resolve the run and its installed scope before dedupe.
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/db/pooled", () => ({
  getPooledDb: () => ({ query: runScopeQueryMock }),
}));
// WARN-phase declarative dedupe (cinatra#923) — advisory ledger surface.
vi.mock("../materialization-ledger", () => ({
  restampReusedRevision: restampReusedRevisionMock,
  findFinalizedDeclarativeMaterialization: findFinalizedDeclarativeMock,
  recordLlmEmitMaterialization: recordLlmEmitMock,
}));

import {
  authorArtifact,
  searchArtifactExtensions,
  getArtifactExtension,
  TEXT_AUTHORING_COMPATIBLE_MIMES,
} from "../artifact-authoring";
import { ARTIFACT_BINDING_AUTHORABLE_MIMES } from "@cinatra-ai/agents/artifact-binding";
import type { ActorContext } from "@/lib/authz/actor-context";

const ACTOR: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-1",
  organizationId: "org-a",
  teamIds: [],
  projectIds: [],
  authSource: "ui",
  policyVersion: "v2",
};

function makeIcpDef(over: { authoring?: string[] } = {}) {
  return {
    type: "@cinatra-ai/marketing-icp-artifact:artifact",
    isArtifact: {
      accepts: {
        file: { mimeTypes: ["text/markdown", "text/plain"] },
      },
      skills: {
        authoring: over.authoring ?? [
          "@cinatra-ai/marketing-icp-artifact:marketing-icp-author",
        ],
        matchers: [
          "@cinatra-ai/marketing-icp-artifact:marketing-icp-matcher",
        ],
      },
    },
  };
}

function makeBinaryDef() {
  return {
    type: "@cinatra-ai/screenshot-artifact:artifact",
    isArtifact: {
      accepts: {
        file: { mimeTypes: ["image/png", "image/jpeg"] },
      },
      skills: {
        authoring: ["@cinatra-ai/screenshot-artifact:author"],
      },
    },
  };
}

function makeNoAuthoringDef() {
  // An extension that has matchers but NO authoring skill must be refused
  // to block the self-classification smuggle path.
  return {
    type: "@cinatra-ai/brand-voice-artifact:artifact",
    isArtifact: {
      accepts: {
        file: { mimeTypes: ["text/markdown"] },
      },
      skills: {
        matchers: ["@cinatra-ai/brand-voice-artifact:brand-voice-matcher"],
      },
    },
  };
}

describe("authorArtifact — happy path", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    createSemanticArtifactMock.mockReset();
    assertSemanticTypeMock.mockReset();
    recordAuthoringInvocationMock.mockReset();
    markCommittedMock.mockReset();
    markAbortedMock.mockReset();
    tombstoneArtifactMock.mockReset();
    createSemanticArtifactMock.mockResolvedValue({
      objectId: "art-1",
      artifactId: "art-1",
      resourceId: "res-1",
      representationRevisionId: "rep-1",
      representationRevision: 1,
      ref: { artifactId: "art-1", representationRevisionId: "rep-1" },
    });
    assertSemanticTypeMock.mockReturnValue({ inserted: true });
    recordAuthoringInvocationMock.mockReturnValue({
      ok: true,
      stepId: "aut_root",
      depth: 0,
    });
  });

  it("emits the artifact, types it 'authoring_skill', and commits the ledger", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: "# ACME Corp ICP\n\nAt least one paragraph of real content.",
      declaredMime: "text/markdown",
      title: "ACME Corp ICP",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.artifactId).toBe("art-1");
    expect(res.depth).toBe(0);
    expect(res.authoringStepId).toBe("aut_root");

    // assertedBy is server-decided and must be "authoring_skill".
    expect(assertSemanticTypeMock).toHaveBeenCalledWith({
      orgId: "org-a",
      artifactId: "art-1",
      extension: "@cinatra-ai/marketing-icp-artifact",
      assertedBy: "authoring_skill",
      principal: "user-1",
    });

    // Authoring writes skip fallback classification.
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(1);
    const createCall = createSemanticArtifactMock.mock.calls[0][0];
    expect(createCall.skipFallbackClassification).toBe(true);
    // originKind reuses the existing agent-generated enum value.
    expect(createCall.originKind).toBe("agent_generated");

    // The ledger was opened and committed, not aborted.
    expect(recordAuthoringInvocationMock).toHaveBeenCalledTimes(1);
    expect(markCommittedMock).toHaveBeenCalledWith("org-a", "aut_root");
    expect(markAbortedMock).not.toHaveBeenCalled();
  });
});

describe("authorArtifact — validation failures (NO ledger / NO write)", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    createSemanticArtifactMock.mockReset();
    assertSemanticTypeMock.mockReset();
    recordAuthoringInvocationMock.mockReset();
    markCommittedMock.mockReset();
    markAbortedMock.mockReset();
    tombstoneArtifactMock.mockReset();
  });

  it("rejects with extension-not-found", async () => {
    listArtifactsMock.mockReturnValue([]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/nonexistent-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("extension-not-found");
    // No ledger, no write.
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("rejects with mime-not-accepted when declaredMime is not in manifest", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: "x",
      declaredMime: "application/pdf", // ICP manifest does NOT include pdf in this fixture
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("mime-not-accepted");
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
  });

  it("rejects binary-only extensions with mime-not-accepted when input MIME is text", async () => {
    listArtifactsMock.mockReturnValue([makeBinaryDef()]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/screenshot-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("mime-not-accepted");
  });

  it("rejects binary MIME with mime-not-text-authorable for a text-content/binary-MIME smuggle", async () => {
    listArtifactsMock.mockReturnValue([makeBinaryDef()]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/screenshot-artifact",
      content: "this is text",
      declaredMime: "image/png", // binary mime + text content — refused
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("mime-not-text-authorable");
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
  });

  it("refuses extensions with no authoring skill to block self-classification smuggling", async () => {
    listArtifactsMock.mockReturnValue([makeNoAuthoringDef()]);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/brand-voice-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("extension-has-no-authoring-skill");
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("rejects with content-too-large when content exceeds 10MB cap", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const large = "x".repeat(10 * 1024 * 1024 + 1);
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: large,
      declaredMime: "text/markdown",
      title: "X",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("content-too-large");
    if (res.reason !== "content-too-large") return;
    expect(res.bytes).toBeGreaterThan(10 * 1024 * 1024);
    expect(res.capBytes).toBe(10 * 1024 * 1024);
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
  });
});

describe("authorArtifact — ledger refusals", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    createSemanticArtifactMock.mockReset();
    assertSemanticTypeMock.mockReset();
    recordAuthoringInvocationMock.mockReset();
    markCommittedMock.mockReset();
    markAbortedMock.mockReset();
    tombstoneArtifactMock.mockReset();
  });

  it("refuses on cycle (does NOT write artifact)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    recordAuthoringInvocationMock.mockReturnValue({
      ok: false,
      reason: "cycle",
      chain: [],
      detail: "@cinatra-ai/marketing-icp-artifact already in chain at depth 0",
    });
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
      parentStepId: "aut_parent",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("cycle");
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
    expect(markCommittedMock).not.toHaveBeenCalled();
  });

  it("refuses on depth-cap-exceeded (does NOT write artifact)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    recordAuthoringInvocationMock.mockReturnValue({
      ok: false,
      reason: "depth-cap-exceeded",
      chain: [],
      detail: "attempted depth 9 exceeds cap 8",
    });
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
      parentStepId: "aut_deep",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("depth-cap-exceeded");
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("refuses on parent-not-found for a dangling parentStepId", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    recordAuthoringInvocationMock.mockReturnValue({
      ok: false,
      reason: "parent-not-found",
      chain: [],
      detail: 'parentStepId "aut_spoofed" did not resolve',
    });
    const res = await authorArtifact({
      orgId: "org-a",
      actor: ACTOR,
      extension: "@cinatra-ai/marketing-icp-artifact",
      content: "x",
      declaredMime: "text/markdown",
      title: "X",
      parentStepId: "aut_spoofed",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe("parent-not-found");
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });
});

describe("authorArtifact — abort on infra failure", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    createSemanticArtifactMock.mockReset();
    assertSemanticTypeMock.mockReset();
    recordAuthoringInvocationMock.mockReset();
    markCommittedMock.mockReset();
    markAbortedMock.mockReset();
    tombstoneArtifactMock.mockReset();
    recordAuthoringInvocationMock.mockReturnValue({
      ok: true,
      stepId: "aut_root",
      depth: 0,
    });
  });

  it("marks ledger aborted when createSemanticArtifact throws", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    createSemanticArtifactMock.mockRejectedValue(new Error("blob store down"));
    await expect(
      authorArtifact({
        orgId: "org-a",
        actor: ACTOR,
        extension: "@cinatra-ai/marketing-icp-artifact",
        content: "x",
        declaredMime: "text/markdown",
        title: "X",
      }),
    ).rejects.toThrow(/blob store down/);
    expect(markAbortedMock).toHaveBeenCalledWith("org-a", "aut_root");
    expect(markCommittedMock).not.toHaveBeenCalled();
  });

  it("marks ledger aborted AND tombstones the orphan artifact when assertSemanticType throws", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    createSemanticArtifactMock.mockResolvedValue({
      objectId: "art-x",
      artifactId: "art-x",
      resourceId: "res-x",
      representationRevisionId: "rep-x",
      representationRevision: 1,
      ref: { artifactId: "art-x", representationRevisionId: "rep-x" },
    });
    assertSemanticTypeMock.mockImplementation(() => {
      throw new Error("assertion service down");
    });
    await expect(
      authorArtifact({
        orgId: "org-a",
        actor: ACTOR,
        extension: "@cinatra-ai/marketing-icp-artifact",
        content: "x",
        declaredMime: "text/markdown",
        title: "X",
      }),
    ).rejects.toThrow(/assertion service down/);
    expect(markAbortedMock).toHaveBeenCalledWith("org-a", "aut_root");
    expect(markCommittedMock).not.toHaveBeenCalled();
    expect(tombstoneArtifactMock).toHaveBeenCalledWith({
      artifactId: "art-x",
      orgId: "org-a",
      // Retention-layer signature: `actor` is the audit-trail principal
      // string (the service-layer {actor, auditActor} pair does not apply).
      actor: "user-1",
    });
  });

  it("tombstone-failure does NOT mask the original assertion error", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    createSemanticArtifactMock.mockResolvedValue({
      objectId: "art-y",
      artifactId: "art-y",
      resourceId: "res-y",
      representationRevisionId: "rep-y",
      representationRevision: 1,
      ref: { artifactId: "art-y", representationRevisionId: "rep-y" },
    });
    assertSemanticTypeMock.mockImplementation(() => {
      throw new Error("primary: assertion failure");
    });
    tombstoneArtifactMock.mockImplementation(() => {
      throw new Error("secondary: tombstone failure");
    });
    await expect(
      authorArtifact({
        orgId: "org-a",
        actor: ACTOR,
        extension: "@cinatra-ai/marketing-icp-artifact",
        content: "x",
        declaredMime: "text/markdown",
        title: "X",
      }),
    ).rejects.toThrow(/primary: assertion failure/);
  });
});

describe("searchArtifactExtensions", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
  });

  it("ranks marketing-icp first for query 'icp'", async () => {
    listArtifactsMock.mockReturnValue([
      makeIcpDef(),
      {
        type: "@cinatra-ai/brand-voice-artifact:artifact",
        isArtifact: {
          accepts: { file: { mimeTypes: ["text/markdown"] } },
          skills: {},
        },
      },
    ]);
    const results = await searchArtifactExtensions({ query: "icp" });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].packageName).toBe(
      "@cinatra-ai/marketing-icp-artifact",
    );
    expect(results[0].hasAuthoringSkill).toBe(true);
  });

  it("returns empty array for nonsense query", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const results = await searchArtifactExtensions({ query: "zzzzznothere" });
    expect(results).toEqual([]);
  });

  it("supports multi-token queries (matches on any token)", async () => {
    listArtifactsMock.mockReturnValue([
      makeIcpDef(),
      {
        type: "@cinatra-ai/brand-voice-artifact:artifact",
        isArtifact: {
          accepts: { file: { mimeTypes: ["text/markdown"] } },
          skills: {},
        },
      },
    ]);
    const results = await searchArtifactExtensions({ query: "brand voice" });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].packageName).toBe(
      "@cinatra-ai/brand-voice-artifact",
    );
  });
});

describe("searchArtifactExtensions — hasAuthoringSkill is the RE-KEYED set", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    resolveAuthoringEdgeMock.mockReset();
    resolveAuthoringEdgeMock.mockResolvedValue(null);
  });

  it("reports TRUE when the declared authoring edge resolves", async () => {
    listArtifactsMock.mockReturnValue([
      makeIcpDef({
        authoring: ["@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring"],
      }),
    ]);
    resolveAuthoringEdgeMock.mockResolvedValue({
      skillId: "@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring",
      packageName: "@cinatra-ai/marketing-icp-authoring-skill",
    });
    const [hit] = await searchArtifactExtensions({ query: "marketing icp" });
    expect(hit.hasAuthoringSkill).toBe(true);
  });

  it("reports FALSE for a migrated manifest whose provider does not resolve", async () => {
    // The chat's documented ladder is "hasAuthoringSkill: true → read
    // authoringSkillIds[0] and follow it". A `true` here with an empty
    // re-keyed set would send it to fetch a skill that does not exist.
    listArtifactsMock.mockReturnValue([
      makeIcpDef({
        authoring: ["@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring"],
      }),
    ]);
    resolveAuthoringEdgeMock.mockResolvedValue(null);
    const [hit] = await searchArtifactExtensions({ query: "marketing icp" });
    expect(hit.hasAuthoringSkill).toBe(false);
  });

  it("still reports TRUE for an un-migrated same-package authoring id", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    resolveAuthoringEdgeMock.mockResolvedValue(null);
    const [hit] = await searchArtifactExtensions({ query: "marketing icp" });
    expect(hit.hasAuthoringSkill).toBe(true);
  });
});

describe("getArtifactExtension", () => {
  beforeEach(() => {
    listArtifactsMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    resolveAuthoringEdgeMock.mockReset();
    resolveAuthoringEdgeMock.mockResolvedValue(null);
  });

  it("returns the manifest view for an installed extension", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const view = await getArtifactExtension(
      "@cinatra-ai/marketing-icp-artifact",
    );
    expect(view).not.toBeNull();
    if (!view) return;
    expect(view.label).toBe("Marketing Icp Artifact");
    expect(view.authoringSkillIds).toEqual([
      "@cinatra-ai/marketing-icp-artifact:marketing-icp-author",
    ]);
    expect(view.matcherSkillIds.length).toBe(1);
    expect(view.acceptedMimes).toContain("text/markdown");
    expect(view.agentDependencies).toEqual([]);
  });

  // cinatra#2090 S3 — the RESOLVED authoring edge is authoritative. A manifest
  // string is only a claim once the bundle lives in a different package.
  it("re-keys authoringSkillIds onto the RESOLVED declared authoring edge", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    resolveAuthoringEdgeMock.mockResolvedValue({
      skillId: "@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring",
      packageName: "@cinatra-ai/marketing-icp-authoring-skill",
    });
    const view = await getArtifactExtension("@cinatra-ai/marketing-icp-artifact");
    expect(resolveAuthoringEdgeMock).toHaveBeenCalledWith(
      "@cinatra-ai/marketing-icp-artifact",
      "authoring",
    );
    expect(view?.authoringSkillIds).toEqual([
      "@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring",
    ]);
  });

  it("falls back to the manifest list when NO authoring edge is declared (rolling migration)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    resolveAuthoringEdgeMock.mockResolvedValue(null);
    const view = await getArtifactExtension("@cinatra-ai/marketing-icp-artifact");
    expect(view?.authoringSkillIds).toEqual([
      "@cinatra-ai/marketing-icp-artifact:marketing-icp-author",
    ]);
  });

  it("a MIGRATED manifest whose provider does not resolve yields NO authoring skill (fail-closed)", async () => {
    // `null` also covers a MISSING / tombstoned / ambiguous provider. A
    // manifest string naming a foreign package must not be honoured there —
    // it would let an extension nominate any package's skill at
    // `authoring_skill` precedence, which outranks the matcher.
    listArtifactsMock.mockReturnValue([
      makeIcpDef({
        authoring: ["@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring"],
      }),
    ]);
    resolveAuthoringEdgeMock.mockResolvedValue(null);
    const view = await getArtifactExtension("@cinatra-ai/marketing-icp-artifact");
    expect(view?.authoringSkillIds).toEqual([]);
  });

  it("an UNAVAILABLE resolver (scan failed) degrades to the manifest list, even for a MIGRATED id", async () => {
    // Absent vs unavailable: a scan failure must not turn into the same
    // fail-closed outcome as a deliberate non-declaration, or an fs blip
    // silently refuses an extension that was authoring fine a moment earlier.
    listArtifactsMock.mockReturnValue([
      makeIcpDef({
        authoring: ["@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring"],
      }),
    ]);
    resolveAuthoringEdgeMock.mockRejectedValue(new Error("scan exploded"));
    const view = await getArtifactExtension("@cinatra-ai/marketing-icp-artifact");
    expect(view?.authoringSkillIds).toEqual([
      "@cinatra-ai/marketing-icp-authoring-skill:marketing-icp-authoring",
    ]);
  });

  it("returns null for a not-installed extension", async () => {
    listArtifactsMock.mockReturnValue([]);
    const view = await getArtifactExtension(
      "@cinatra-ai/nonexistent-artifact",
    );
    expect(view).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// WARN-phase declarative dedupe (cinatra#923).
// ---------------------------------------------------------------------------

describe("authorArtifact — WARN-phase declarative dedupe (cinatra#923)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findFinalizedDeclarativeMock.mockResolvedValue(null);
    recordLlmEmitMock.mockResolvedValue(undefined);
    createSemanticArtifactMock.mockResolvedValue({
      objectId: "art-1",
      artifactId: "art-1",
      resourceId: "res-1",
      representationRevisionId: "rep-1",
      representationRevision: 1,
      ref: { artifactId: "art-1", representationRevisionId: "rep-1" },
    });
    assertSemanticTypeMock.mockReturnValue({ inserted: true });
    recordAuthoringInvocationMock.mockReturnValue({
      ok: true,
      stepId: "aut_root",
      depth: 0,
    });
  });

  // red-first-expect: the emit takes the scope of its run
  it("writes an in-run emit for the scope of its run (cinatra#7632)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const row = { template_id: "template-1", owner_level: "project", owner_id: "project-a", project_id: null };
    for (let read = 0; read < 5; read += 1) runScopeQueryMock.mockResolvedValueOnce({ rows: [row] });
    const { resolveRunScopeOwnership } = await import("../run-artifact-materializer");
    const scope = await resolveRunScopeOwnership({ templateId: "template-1", runId: "run-1", orgId: "org-a" });
    expect(await authorArtifact(RUN_EMIT)).toMatchObject({ ok: true });
    expect(createSemanticArtifactMock.mock.calls[0]?.[0], "the emit takes the scope of its run").toMatchObject({
      ownerLevel: scope.ownerLevel, ownerId: scope.ownerId, visibility: scope.visibility, runScopeProjectId: scope.projectId,
    });
  });

  const RUN_EMIT = {
    orgId: "org-a",
    actor: ACTOR,
    extension: "@cinatra-ai/marketing-icp-artifact",
    content: "declared bytes",
    declaredMime: "text/markdown" as const,
    title: "LLM transcription of the declared output",
    runId: "run-1",
  };

  it("absorbs an in-run emit whose bytes a declared binding already materialized", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    findFinalizedDeclarativeMock.mockResolvedValue({
      artifactId: "art-declared",
      representationRevisionId: "rep-declared",
    });
    const res = await authorArtifact(RUN_EMIT);
    expect(res).toEqual({
      ok: true,
      artifactId: "art-declared",
      representationRevisionId: "rep-declared",
      depth: 0,
      authoringStepId: null,
      dedupedFromDeclarativeMaterialization: true,
    });
    // NO second write path, NO authoring ledger step, NO typed assertion.
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });

  it("an absorbed emit restamps the declared revision for its attempt, and a refused restamp is its answer, never a second write (cinatra#4762)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    findFinalizedDeclarativeMock.mockResolvedValue({ artifactId: "art-declared", representationRevisionId: "rep-declared" });
    await authorArtifact(RUN_EMIT);
    expect(restampReusedRevisionMock).toHaveBeenCalledWith({
      runId: "run-1", orgId: "org-a", artifactId: "art-declared", representationRevisionId: "rep-declared",
    });
    restampReusedRevisionMock.mockRejectedValueOnce(Object.assign(new Error("in flight"), { code: "publish_call_in_flight" }));
    await expect(authorArtifact(RUN_EMIT)).rejects.toMatchObject({ code: "publish_call_in_flight" });
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("absorbs BEFORE the authoring-skill refusal (declarative-only extension)", async () => {
    // brand-voice declares NO authoring skill — a residual prompt emit
    // against it must be absorbed, not errored, when the declarative row
    // exists.
    listArtifactsMock.mockReturnValue([makeNoAuthoringDef()]);
    findFinalizedDeclarativeMock.mockResolvedValue({
      artifactId: "art-declared",
      representationRevisionId: "rep-declared",
    });
    const res = await authorArtifact({
      ...RUN_EMIT,
      extension: "@cinatra-ai/brand-voice-artifact",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dedupedFromDeclarativeMaterialization).toBe(true);
  });

  it("never suppresses without a finalized declarative row (distinct emits stay legitimate)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    findFinalizedDeclarativeMock.mockResolvedValue(null);
    const res = await authorArtifact(RUN_EMIT);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dedupedFromDeclarativeMaterialization).toBeUndefined();
    expect(res.artifactId).toBe("art-1");
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("skips the lookup entirely for chat emits (no runId)", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const res = await authorArtifact({ ...RUN_EMIT, runId: null });
    expect(res.ok).toBe(true);
    expect(findFinalizedDeclarativeMock).not.toHaveBeenCalled();
    expect(recordLlmEmitMock).not.toHaveBeenCalled();
  });

  it("a lookup failure is advisory — the normal emit proceeds", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    findFinalizedDeclarativeMock.mockRejectedValue(new Error("db down"));
    const res = await authorArtifact(RUN_EMIT);
    expect(res.ok).toBe(true);
    expect(createSemanticArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("records a best-effort llm_emit provenance row on a successful in-run emit", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    const res = await authorArtifact(RUN_EMIT);
    expect(res.ok).toBe(true);
    expect(recordLlmEmitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "org-a",
        runId: "run-1",
        authoringStepId: "aut_root",
        extension: "@cinatra-ai/marketing-icp-artifact",
        artifactId: "art-1",
        representationRevisionId: "rep-1",
      }),
    );
  });

  it("a provenance-row failure never fails the committed emit", async () => {
    listArtifactsMock.mockReturnValue([makeIcpDef()]);
    recordLlmEmitMock.mockRejectedValue(new Error("ledger down"));
    const res = await authorArtifact(RUN_EMIT);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.artifactId).toBe("art-1");
  });
});

describe("authorable-mime universe stays in lockstep (cinatra#923)", () => {
  it("TEXT_AUTHORING_COMPATIBLE_MIMES equals the grammar module's byte-mirror", () => {
    expect([...TEXT_AUTHORING_COMPATIBLE_MIMES].sort()).toEqual(
      [...ARTIFACT_BINDING_AUTHORABLE_MIMES].sort(),
    );
  });
});

/**
 * The artifact-edit-text tile works for ANY object type: after authoring the new
 * artifact, the action writes the configured field through the REAL generic
 * object update (`createSessionObjectsClient` → `objects_update` handler), which
 * runs its own object.update check and draft-lock gate and records a change
 * set. Only the storage layer, the session and the artifact authoring are
 * stubbed. The object type and the artifact extension are made up.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const ORG = "org-example";
const TYPE = "@example-org/notes:note";
const EXTENSION = "@example-org/notes-artifact";

const h = vi.hoisted(() => ({
  enforceSpy: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
  row: {
    id: "note-1",
    type: "@example-org/notes:note",
    parentId: null,
    parentType: null,
    data: { heading: "Kept", bodyArtifactId: "art-current" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    createdBy: "u-1",
    orgId: "org-example",
    source: "ui",
    runId: null,
    agentId: null,
    packageVersion: null,
    agentSpecVersion: null,
    ownerLevel: "organization",
    ownerId: "org-example",
    visibility: "organization",
    version: 1,
    deletedAt: null,
  } as Record<string, unknown>,
  upsertSpy: vi.fn(),
  draftLockSpy: vi.fn(async () => undefined),
  authorSpy: vi.fn(async () => ({
    ok: true,
    artifactId: "art-new",
    representationRevisionId: "rev-new",
    depth: 0,
    authoringStepId: "s1",
  })),
  getArtifactSpy: vi.fn(() => ({
    artifactId: "art-current",
    title: "Current",
    mime: "text/markdown",
    primaryExtension: "@example-org/notes-artifact",
    eligibleExtensions: [],
  })),
}));

vi.mock("@/lib/dashboards/portlet-authz", () => ({
  resolvePortletAuthz: vi.fn(async () => ({
    orgId: "org-example",
    primitiveActor: { actorType: "human", source: "ui", userId: "u-1", orgId: "org-example" },
    roleHints: { orgRole: "member" },
    actorContext: {
      principalType: "HumanUser",
      principalId: "u-1",
      organizationId: "org-example",
      orgRole: "member",
    },
  })),
  resolvePortletPrimitiveActor: vi.fn(async () => ({
    actorType: "human",
    source: "ui",
    userId: "u-1",
    orgId: "org-example",
  })),
  objectResourceCheck: (row: { id: string }) => ({ resourceType: "object", resourceId: row.id }),
}));
vi.mock("@/lib/objects-store", () => ({
  getObjectById: vi.fn(() => h.row),
  upsertObjectAndEnqueue: h.upsertSpy,
  listObjectsByFilter: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));
vi.mock("@/lib/authz/enforce-resource-access", () => ({
  enforceResourceAccess: h.enforceSpy,
  kernelActorForRead: (a: unknown) => a,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: h.draftLockSpy }));
vi.mock("@/lib/artifacts/artifact-authoring", () => ({ authorArtifact: h.authorSpy }));
vi.mock("@/lib/artifacts/artifact-service", () => ({ getArtifact: h.getArtifactSpy }));
vi.mock("@cinatra-ai/agents/mcp-client", () => ({ createDeterministicAgentsClient: vi.fn() }));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: vi.fn(async () => {
    throw new Error("the classifier is not used by an update");
  }),
  runResolvedDeterministicLlmTask: vi.fn(),
  parseStructuredJson: vi.fn(),
}));

import { editArtifactTextAction } from "../portlet-actions";

beforeEach(() => {
  h.enforceSpy.mockReset();
  h.enforceSpy.mockResolvedValue(undefined);
  h.upsertSpy.mockReset();
  h.upsertSpy.mockImplementation((args: { upsertInput: Record<string, unknown> }) => ({
    ...h.row,
    ...args.upsertInput,
    version: 2,
    changeSetId: "cs-note-1",
  }));
  h.draftLockSpy.mockClear();
  h.authorSpy.mockClear();
});

describe("artifact-edit-text writes through the generic object update", () => {
  it("changes the configured field of a non-blog object and records a change set", async () => {
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      title: "New body",
      content: "# Hello",
    });
    expect(res).toEqual({ ok: true, artifactId: "art-new" });
    expect(h.authorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG, extension: EXTENSION, declaredMime: "text/markdown", content: "# Hello" }),
    );
    // The handler ran its own object.update check (after the action's) and the
    // draft-lock gate before the write.
    const ops = h.enforceSpy.mock.calls.map((c) => c[2]);
    expect(ops.filter((op) => op === "object.update").length).toBe(2);
    expect(h.draftLockSpy).toHaveBeenCalledWith({ orgId: ORG, objectTypeId: TYPE, artifactId: "note-1" });
    // One write: the configured field swapped, every other field kept, the type unchanged.
    expect(h.upsertSpy).toHaveBeenCalledTimes(1);
    const written = h.upsertSpy.mock.calls[0][0] as { upsertInput: Record<string, unknown> };
    expect(written.upsertInput).toMatchObject({
      id: "note-1",
      type: TYPE,
      orgId: ORG,
      data: { heading: "Kept", bodyArtifactId: "art-new" },
    });
    const returned = h.upsertSpy.mock.results[0].value as { changeSetId?: string };
    expect(returned.changeSetId).toBe("cs-note-1");
  });

  it("an old config that still carries refSwapPrimitive works and the value is ignored", async () => {
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: "blog_post_update",
      title: "New body",
      content: "# Hello",
    });
    expect(res).toEqual({ ok: true, artifactId: "art-new" });
    const written = h.upsertSpy.mock.calls[0][0] as { upsertInput: { data: Record<string, unknown> } };
    expect(written.upsertInput.data.bodyArtifactId).toBe("art-new");
  });

  it("a person without object.update is refused before any artifact is created", async () => {
    h.enforceSpy.mockRejectedValueOnce(new Error("denied"));
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      title: "New body",
      content: "# Hello",
    });
    expect(res).toMatchObject({ ok: false, code: "forbidden" });
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });
});

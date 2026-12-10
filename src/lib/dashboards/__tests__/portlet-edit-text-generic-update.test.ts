// red-first-expect: Cannot find module
/**
 * The artifact-edit-text tile works for ANY object type: after authoring the new
 * artifact, the action writes the configured field through the REAL generic
 * object update (`createSessionObjectsClient` → `objects_update` handler), which
 * runs its own object.update check and draft-lock gate and records a change
 * set. The tile names its ref-swap primitive; the action resolves that name in
 * the declared primitives and refuses an unknown one, or a field the
 * declaration does not list, before any artifact is created. A made-up package
 * declares a primitive that pairs an artifact field with a revision field, and
 * both are written in that one update. Only the storage layer, the session and
 * the artifact authoring are stubbed. The object type, the package and the
 * artifact extension are made up.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
  draftLockSpy: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
  authorSpy: vi.fn<(input: unknown) => Promise<Record<string, unknown>>>(async () => ({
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
// The primitives module is loaded inside the tests, so a tree without it loads this file and fails each test.
const loadRefSwap = () => import("../ref-swap-primitives");

const PACKAGE = "@example-org/notes";
const PAIR_PRIMITIVE = `${PACKAGE}/body-swap`;

const BASE_ROW = { ...h.row };

beforeEach(() => {
  h.row = { ...BASE_ROW };
  h.enforceSpy.mockReset();
  h.enforceSpy.mockResolvedValue(undefined);
  h.upsertSpy.mockReset();
  h.upsertSpy.mockImplementation((args: { upsertInput: Record<string, unknown> }) => ({
    ...h.row,
    ...args.upsertInput,
    version: 2,
    changeSetId: "cs-note-1",
  }));
  h.draftLockSpy.mockReset();
  h.draftLockSpy.mockResolvedValue(undefined);
  h.authorSpy.mockClear();
});

afterEach(async () => {
  (await loadRefSwap()).unregisterRefSwapPrimitivesForPackage(PACKAGE);
});

describe("artifact-edit-text writes through the generic object update", () => {
  it("changes the configured field of a made-up object type and records a change set", async () => {
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: "objects_update",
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

  it("a primitive that nobody declared is refused before any artifact", async () => {
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: `${PACKAGE}/not-declared`,
      title: "New body",
      content: "# Hello",
    });
    expect(res).toMatchObject({ ok: false, code: "port_edit_text_unsupported_refswap" });
    expect((res as { message: string }).message).toContain(`${PACKAGE}/not-declared`);
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });

  it("a field the declared primitive does not list is refused before any artifact", async () => {
    const { registerRefSwapPrimitive } = await loadRefSwap();
    registerRefSwapPrimitive({
      name: PAIR_PRIMITIVE,
      sourcePackageName: PACKAGE,
      fields: { bodyArtifactId: "bodyRevisionId" },
    });
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "heading",
      refSwapPrimitive: PAIR_PRIMITIVE,
      title: "New body",
      content: "# Hello",
    });
    expect(res).toMatchObject({ ok: false, code: "port_edit_text_undeclared_field" });
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });

  it("a package may declare a primitive only under its own name", async () => {
    const { registerRefSwapPrimitive } = await loadRefSwap();
    expect(() =>
      registerRefSwapPrimitive({ name: "objects_update", sourcePackageName: PACKAGE }),
    ).toThrow(/must be named/);
    expect(() =>
      registerRefSwapPrimitive({ name: `${PACKAGE}-other/body-swap`, sourcePackageName: PACKAGE }),
    ).toThrow(/must be named/);
  });

  it("a declared primitive that pairs an artifact field with a revision field: both move together and the pair reads the new text", async () => {
    const { registerRefSwapPrimitive } = await loadRefSwap();
    registerRefSwapPrimitive({
      name: PAIR_PRIMITIVE,
      sourcePackageName: PACKAGE,
      fields: { bodyArtifactId: "bodyRevisionId" },
    });
    // The made-up type keeps the body as an artifact/revision pair. The read
    // below stands for a read keyed on BOTH ids (revision id AND artifact id),
    // which finds nothing when the pair points at two different artifacts.
    h.row = {
      ...h.row,
      data: { heading: "Kept", bodyArtifactId: "art-current", bodyRevisionId: "rev-current" },
    };
    const authored = new Map<string, string>([["rev-current|art-current", "old text"]]);
    h.authorSpy.mockImplementationOnce(async (input: unknown) => {
      authored.set("rev-new|art-new", (input as { content: string }).content);
      return { ok: true, artifactId: "art-new", representationRevisionId: "rev-new", depth: 0, authoringStepId: "s1" };
    });
    const readThroughPair = (data: Record<string, unknown>) =>
      authored.get(`${String(data.bodyRevisionId)}|${String(data.bodyArtifactId)}`) ?? null;

    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: PAIR_PRIMITIVE,
      title: "New body",
      content: "new text",
    });
    expect(res).toEqual({ ok: true, artifactId: "art-new" });
    expect(h.upsertSpy).toHaveBeenCalledTimes(1);
    const written = h.upsertSpy.mock.calls[0][0] as { upsertInput: { data: Record<string, unknown> } };
    expect(written.upsertInput.data).toEqual({ heading: "Kept", bodyArtifactId: "art-new", bodyRevisionId: "rev-new" });
    expect(readThroughPair(written.upsertInput.data)).toBe("new text");
    // Without the revision field the pair would read nothing.
    expect(readThroughPair({ bodyArtifactId: "art-new", bodyRevisionId: "rev-current" })).toBeNull();
  });

  it("a locked draft is refused before a new artifact is authored", async () => {
    h.draftLockSpy.mockRejectedValueOnce(Object.assign(new Error("the draft is published"), { code: "DRAFTABLE_LOCKED" }));
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: "objects_update",
      title: "New body",
      content: "# Hello",
    });
    expect(res).toMatchObject({ ok: false, code: "draft_locked" });
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });

  it("a person without object.update is refused before any artifact is created", async () => {
    h.enforceSpy.mockRejectedValueOnce(new Error("denied"));
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: "objects_update",
      title: "New body",
      content: "# Hello",
    });
    expect(res).toMatchObject({ ok: false, code: "forbidden" });
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });
});

describe("a stored tile that names the legacy alias (shrink-only, leaves with cinatra#4522)", () => {
  it("still saves and writes the artifact AND its revision in one update", async () => {
    h.row = {
      ...h.row,
      data: { heading: "Kept", postArtifactId: "art-current", postRepresentationRevisionId: "rev-current" },
    };
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "postArtifactId",
      refSwapPrimitive: "blog_post_update",
      title: "New body",
      content: "new text",
    });
    expect(res).toEqual({ ok: true, artifactId: "art-new" });
    expect(h.upsertSpy).toHaveBeenCalledTimes(1);
    const written = h.upsertSpy.mock.calls[0][0] as { upsertInput: { data: Record<string, unknown> } };
    expect(written.upsertInput.data).toEqual({
      heading: "Kept",
      postArtifactId: "art-new",
      postRepresentationRevisionId: "rev-new",
    });
  });

  it("refuses any other field before an artifact is created", async () => {
    const res = await editArtifactTextAction({
      parentObjectId: "note-1",
      parentObjectField: "bodyArtifactId",
      refSwapPrimitive: "blog_post_update",
      title: "New body",
      content: "new text",
    });
    expect(res).toMatchObject({ ok: false, code: "port_edit_text_undeclared_field" });
    expect(h.authorSpy).not.toHaveBeenCalled();
    expect(h.upsertSpy).not.toHaveBeenCalled();
  });
});

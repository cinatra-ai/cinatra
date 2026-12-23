/**
 * A JSON document form an artifact extension declares is authored as JSON
 * text on the chat path (cinatra#6285), and the write's rule agrees with the
 * agents' grammar for an `artifact_materialize` node.
 *
 *   pnpm exec vitest run src/lib/artifacts/__tests__/declared-json-authoring-6285.test.ts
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
// WARN-phase declarative dedupe (cinatra#923) — advisory ledger surface.
vi.mock("../materialization-ledger", () => ({
  restampReusedRevision: restampReusedRevisionMock,
  findFinalizedDeclarativeMaterialization: findFinalizedDeclarativeMock,
  recordLlmEmitMaterialization: recordLlmEmitMock,
}));

import { authorArtifact, getArtifactExtension } from "../artifact-authoring";
import { isArtifactMaterializeAuthorableMime } from "@cinatra-ai/agents/artifact-binding";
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

const EXT = "@fixture-scope/fixture-template-artifact";
const JSON_MIME = "application/vnd.fixture.template+json";

function makeDef(mimeTypes: string[]) {
  return {
    type: `${EXT}:artifact`,
    isArtifact: {
      accepts: { file: { mimeTypes } },
      skills: { authoring: [`${EXT}:fixture-template-author`] },
    },
  };
}

const EMIT = {
  orgId: "org-a",
  actor: ACTOR,
  extension: EXT,
  content: JSON.stringify({ tasks: [{ id: "t1", dueDay: 0 }] }),
  declaredMime: JSON_MIME,
  title: "Fixture template",
};

beforeEach(() => {
  vi.clearAllMocks();
  createSemanticArtifactMock.mockResolvedValue({
    objectId: "art-1",
    artifactId: "art-1",
    resourceId: "res-1",
    representationRevisionId: "rep-1",
    representationRevision: 1,
    ref: { artifactId: "art-1", representationRevisionId: "rep-1" },
  });
  assertSemanticTypeMock.mockReturnValue({ inserted: true });
  recordAuthoringInvocationMock.mockReturnValue({ ok: true, stepId: "aut_root", depth: 0 });
});

describe("authorArtifact: a declared application/<x>+json type (cinatra#6285)", () => {
  it("authors JSON content of a +json type the extension declares", async () => {
    listArtifactsMock.mockReturnValue([makeDef([JSON_MIME])]);
    const res = await authorArtifact(EMIT);
    expect(res).toMatchObject({ ok: true, artifactId: "art-1" });
    expect(createSemanticArtifactMock).toHaveBeenCalledWith(
      expect.objectContaining({ declaredMime: JSON_MIME }),
    );
  });

  it("refuses content of that type that does not parse as JSON, before any ledger step", async () => {
    listArtifactsMock.mockReturnValue([makeDef([JSON_MIME])]);
    const res = await authorArtifact({ ...EMIT, content: "tasks: t1" });
    expect(res).toMatchObject({ ok: false, reason: "content-not-json" });
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
    expect(createSemanticArtifactMock).not.toHaveBeenCalled();
  });

  it("still refuses a +xml type the extension declares", async () => {
    const XML_MIME = "application/vnd.fixture.template+xml";
    listArtifactsMock.mockReturnValue([makeDef([XML_MIME])]);
    const res = await authorArtifact({ ...EMIT, declaredMime: XML_MIME, content: "<a/>" });
    expect(res).toMatchObject({ ok: false, reason: "mime-not-text-authorable" });
    expect(recordAuthoringInvocationMock).not.toHaveBeenCalled();
  });

  it("names the declared +json type among the authorable mimes", async () => {
    listArtifactsMock.mockReturnValue([makeDef([JSON_MIME, "image/png"])]);
    const view = await getArtifactExtension(EXT);
    expect(view?.authorableMimes).toEqual([JSON_MIME]);
  });
});

describe("the write's rule agrees with the agents' grammar (cinatra#6285)", () => {
  const SAMPLES = [
    "text/markdown",
    "text/plain",
    "text/html",
    "application/json",
    "application/xml",
    JSON_MIME,
    "application/ld+json",
    "application/vnd.fixture.template+xml",
    "application/+json",
    "application/*+json",
    "application/vnd.Fixture+json",
    `${JSON_MIME}; charset=utf-8`,
    "text/vnd.fixture+json",
    "image/png",
    "application/pdf",
  ];
  // The write's answer for a type that declares exactly this mime, with JSON
  // content: refused as not text-authorable, or not.
  for (const mime of SAMPLES) {
    it(`agrees on ${mime}`, async () => {
      listArtifactsMock.mockReturnValue([makeDef([mime])]);
      const res = await authorArtifact({ ...EMIT, declaredMime: mime, content: "{}" });
      const writeAdmits = !(res.ok === false && res.reason === "mime-not-text-authorable");
      expect(isArtifactMaterializeAuthorableMime(mime)).toBe(writeAdmits);
    });
  }
  it("admits exactly the closed set and the declared +json forms of the samples", () => {
    expect(SAMPLES.filter((m) => isArtifactMaterializeAuthorableMime(m))).toEqual([
      "text/markdown",
      "text/plain",
      "text/html",
      "application/json",
      "application/xml",
      JSON_MIME,
      "application/ld+json",
    ]);
  });
});

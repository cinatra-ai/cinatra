import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#7871 — core names every artifact extension by the one rule of
// `artifact-kind-label.ts`: the declared name first, then the name derived from
// the package without its scope. Two made-up extensions with the same package
// name, one in core's own scope and one in another, therefore get the same
// label, the same default title and the same search results.

const { listArtifactsMock, createSemanticArtifactMock } = vi.hoisted(() => ({
  listArtifactsMock: vi.fn(),
  createSemanticArtifactMock: vi.fn(),
}));

vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { listArtifacts: listArtifactsMock, resolve: () => null },
}));
vi.mock("@cinatra-ai/skills", () => ({ resolveDeclaredSkillEdgeForPackage: async () => null }));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: vi.fn() }));
vi.mock("../artifact-creation", () => ({ createSemanticArtifact: createSemanticArtifactMock }));
vi.mock("../semantic-assertion-store", () => ({ assertSemanticType: vi.fn() }));
vi.mock("../authoring-recursion-ledger", () => ({
  recordAuthoringInvocation: vi.fn(),
  markAuthoringInvocationCommitted: vi.fn(),
  markAuthoringInvocationAborted: vi.fn(),
}));
vi.mock("../artifact-retention", () => ({ tombstoneArtifact: vi.fn() }));
vi.mock("../materialization-ledger", () => ({
  restampReusedRevision: vi.fn(),
  findFinalizedDeclarativeMaterialization: vi.fn(),
  recordLlmEmitMaterialization: vi.fn(),
}));
vi.mock("../artifact-extension-access", () => ({ canAccessArtifactExtension: async () => true }));
vi.mock("../resolve-bound-artifact-type", () => ({
  resolveBoundArtifactTarget: async ({ extension }: { extension: string }) => ({
    ok: true,
    target: { objectTypeId: `${extension}:artifact`, acceptedFileMimeTypes: ["text/markdown"] },
  }),
}));
// Both vendors declare a name for these packages and none for the others.
vi.mock("@/lib/generated/artifact-kind-labels", () => ({
  GENERATED_ARTIFACT_KIND_LABELS: {
    "@cinatra-ai/trip-log-artifact": "Journey",
    "@acme/trip-log-artifact": "Journey",
    "@cinatra-ai/report-artifact": "報告書",
    "@acme/report-artifact": "報告書",
    "@cinatra-ai/figure-artifact": "図",
    "@acme/figure-artifact": "図",
    "@cinatra-ai/menu-artifact": "Café Überblick",
    "@acme/menu-artifact": "Café Überblick",
    "@cinatra-ai/letter-artifact": "हिन्दी पत्र",
    "@acme/letter-artifact": "हिन्दी पत्र",
  },
}));

import type { ActorContext } from "@/lib/authz/actor-context";
import { getArtifactExtension, searchArtifactExtensions } from "../artifact-authoring";
import { materializeArtifactFromTemplate } from "../artifact-template";

const ACTOR: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-1",
  organizationId: "org-a",
  teamIds: [],
  projectIds: [],
  authSource: "ui",
  policyVersion: "v2",
};
const SCOPES = ["@cinatra-ai", "@acme"];
const both = (name: string) => SCOPES.map((scope) => `${scope}/${name}`).sort();
const found = async (query: string) =>
  (await searchArtifactExtensions({ query })).map((r) => r.packageName).sort();

beforeEach(() => {
  listArtifactsMock.mockReturnValue(
    [
      "field-note-artifact",
      "trip-log-artifact",
      "art-artifact",
      "report-artifact",
      "figure-artifact",
      "menu-artifact",
      "letter-artifact",
    ].flatMap(both).map((name) => ({
      type: `${name}:artifact`,
      isArtifact: { accepts: { file: { mimeTypes: ["text/markdown"] } }, skills: {} },
    })),
  );
  createSemanticArtifactMock.mockReset().mockResolvedValue({
    artifactId: "art-1",
    representationRevisionId: "rep-1",
  });
});

describe("one name rule for the artifact extensions of every vendor", () => {
  // red-first-expect: Field Note Artifact
  it.each(SCOPES)("derives the label of an extension of %s without its scope", async (scope) => {
    expect((await getArtifactExtension(`${scope}/field-note-artifact`))?.label).toBe("Field Note Artifact");
  });

  // red-first-expect: Journey
  it.each(SCOPES)("shows the name that an extension of %s declares", async (scope) => {
    expect((await getArtifactExtension(`${scope}/trip-log-artifact`))?.label).toBe("Journey");
  });

  // red-first-expect: starter
  it.each(SCOPES)("titles an artifact made from a template of %s by that name", async (scope) => {
    await materializeArtifactFromTemplate({
      orgId: "org-a",
      actor: ACTOR,
      extension: `${scope}/trip-log-artifact`,
    });
    const created = createSemanticArtifactMock.mock.calls[0][0];
    expect(created.title).toBe("Journey starter");
    const chunks: Uint8Array[] = [];
    for await (const chunk of created.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString("utf8").split("\n")[0]).toBe("# Journey");
  });

  // red-first-expect: to deeply equal
  it("finds the extensions of both vendors by the declared name, with the same label and score", async () => {
    for (const query of ["journey", "journey artifact"]) {
      const results = await searchArtifactExtensions({ query });
      expect(results.map((r) => r.packageName).sort()).toEqual(both("trip-log-artifact"));
      expect(results.map((r) => ({ label: r.label, score: r.score }))).toEqual([
        { label: "Journey", score: 1 },
        { label: "Journey", score: 1 },
      ]);
    }
  });

  // red-first-pin: finds both by a word of the package that the declared name does not hold
  it("finds both by a word of the package that the declared name does not hold", async () => {
    expect(await found("trip")).toEqual(both("trip-log-artifact"));
    expect(await found("note")).toEqual(both("field-note-artifact"));
  });

  // red-first-expect: to deeply equal
  it.each([
    ["報告書", "report-artifact"],
    ["報告書 artifact", "report-artifact"],
    ["図", "figure-artifact"],
    ["café überblick", "menu-artifact"],
    ["Café Überblick".normalize("NFD"), "menu-artifact"],
    ["हिन्दी पत्र", "letter-artifact"],
  ])("finds both by the declared name in any script: %s", async (query, name) => {
    const results = await searchArtifactExtensions({ query });
    expect(results.map((r) => ({ name: r.packageName, score: r.score }))).toEqual(
      expect.arrayContaining(both(name).map((packageName) => ({ name: packageName, score: 1 }))),
    );
    expect(results).toHaveLength(2);
  });

  // red-first-expect: to deeply equal
  it("compares no question with a scope or with the word artifact", async () => {
    expect(await found("acme")).toEqual([]);
    expect(await found("cinatra")).toEqual([]);
    expect(await found("artifact")).toEqual([]);
    expect(await found("artifacts")).toEqual([]);
    // The word is left out of the names too: "art" is a part of it.
    expect(await found("art")).toEqual(both("art-artifact"));
    // A word stays whole with its marks: this one shares single letters only.
    expect(await found("हवा")).toEqual([]);
  });
});

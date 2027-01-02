/**
 * Target-aware GTM pack matcher integration test.
 *
 * Mocks `runResolvedDeterministicLlmTask` with a TARGET-AWARE responder:
 * the mock matches IFF the user prompt contains the target package name
 * because the runtime constructs the user prompt with the candidate extension
 * package name literally. Asserts:
 *   - A `draft` (matcher) assertion lands on the target extension.
 *   - NO `draft` lands on the OTHER GTM-pack extensions even though their
 *     MIME also matches (text/markdown / text/plain / application/pdf are
 *     uniform across the pack).
 *
 *   npx vitest run src/lib/artifacts/__tests__/seed-pack-gtm-matcher.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  runPgMock,
  registerAllObjectTypesMock,
  matcherListMock,
  resolveRuntimeMock,
  runLlmMock,
  listSkillsMock,
  parseFrontmatterMock,
  buildPortsMock,
  assertSemanticTypeMock,
  lazyRegisterMock,
  resolveEdgeMock,
} = vi.hoisted(() => ({
  runPgMock: vi.fn(),
  registerAllObjectTypesMock: vi.fn(),
  matcherListMock: vi.fn(),
  resolveRuntimeMock: vi.fn(),
  runLlmMock: vi.fn(),
  listSkillsMock: vi.fn(),
  parseFrontmatterMock: vi.fn(),
  buildPortsMock: vi.fn(),
  assertSemanticTypeMock: vi.fn(),
  lazyRegisterMock: vi.fn(),
  resolveEdgeMock: vi.fn(
    async (
      _consumerPackageName: string,
      _role: string,
    ): Promise<{ skillId: string; packageName: string } | null> => null,
  ),
}));

// No installation keeps its own version here, so every reader takes the shared skill.
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: runPgMock }));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  ensurePostgresSchema: () => {},
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: registerAllObjectTypesMock,
}));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: {
    // cinatra#1891: the runtime validates the row's own type is a registered
    // artifact type.
    resolve: () => ({ isArtifact: {} }),
  },
  // cinatra#1891 A3: candidate discovery reads the MEANING-SURFACE channel.
  matcherManifestRegistry: {
    list: matcherListMock,
  },
}));
vi.mock("@cinatra-ai/llm", () => ({
  resolveConfiguredLlmRuntime: resolveRuntimeMock,
  runResolvedDeterministicLlmTask: runLlmMock,
}));
vi.mock("@cinatra-ai/skills", () => ({
  listInstalledSkills: listSkillsMock,
  parseFrontmatter: parseFrontmatterMock,
  // cinatra#2090 S3: the matcher runtime resolves each candidate's declared
  // `role:"matcher"` edge to decide WHICH package is allowed to own the
  // classifier row. Omitting it here would make every resolution throw, silently
  // collapsing the post-extraction anchor back onto the package-owned one.
  resolveDeclaredSkillEdgeForPackage: resolveEdgeMock,
  // cinatra#3091: the runtime asks for that resolution WITH the reason an empty
  // one is empty, so it can print which anchor it fell to. The staging below
  // still describes the RESOLUTION, which is what these packs are about; this
  // adapter lifts it into the outcome shape. Omitting it would make every
  // resolution throw — the same silent collapse the note above warns about.
  resolveDeclaredSkillEdgeForPackageWithReason: async (pkgName: string, role: string) => {
    const resolution = await resolveEdgeMock(pkgName, role);
    return resolution
      ? { resolution, reason: null }
      : { resolution: null, reason: "no-single-declared-edge-for-role" };
  },
}));
vi.mock("../attachment-resolver-ports", () => ({
  buildAttachmentResolverPorts: buildPortsMock,
}));
vi.mock("../semantic-assertion-store", () => ({
  assertSemanticType: assertSemanticTypeMock,
  // cinatra#3118 criterion 6 — the authoritative active-assertion read the
  // producer fast path keys on. No producer assertion here: these packs are
  // driven as UPLOADS, so every candidate is classified.
  listActiveAssertions: () => [],
}));
vi.mock("@/lib/extensions-dev-watcher", () => ({
  registerArtifactExtensionSkillsForPackage: lazyRegisterMock,
}));
// CG-4 (cinatra#661): matcher candidates pass through the install-active write
// gate; these seed packs are bundled (ungoverned) → allow all.
vi.mock("../artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: async () => true,
}));

import {
  runArtifactMatch,
  buildArtifactMatcherActorContext,
} from "../matcher-runtime";

import { marketingIcpArtifactManifest } from "../../../../extensions/cinatra-ai/marketing-icp-artifact/src/index";
import { marketingStrategyArtifactManifest } from "../../../../extensions/cinatra-ai/marketing-strategy-artifact/src/index";
import { brandVoiceArtifactManifest } from "../../../../extensions/cinatra-ai/brand-voice-artifact/src/index";
import { productPortfolioArtifactManifest } from "../../../../extensions/cinatra-ai/product-portfolio-artifact/src/index";
import { salesPlaybookArtifactManifest } from "../../../../extensions/cinatra-ai/sales-playbook-artifact/src/index";
import { competitiveAnalysisArtifactManifest } from "../../../../extensions/cinatra-ai/competitive-analysis-artifact/src/index";

const PAYLOAD = {
  orgId: "org-a",
  artifactId: "art-1",
  representationRevisionId: "rep-1",
};
const ACTOR = buildArtifactMatcherActorContext({ orgId: "org-a" });

type PackDef = {
  pkgName: string;
  manifest: typeof marketingIcpArtifactManifest;
};
const PACK_DEFS: PackDef[] = [
  { pkgName: "@cinatra-ai/marketing-icp-artifact", manifest: marketingIcpArtifactManifest },
  { pkgName: "@cinatra-ai/marketing-strategy-artifact", manifest: marketingStrategyArtifactManifest },
  { pkgName: "@cinatra-ai/brand-voice-artifact", manifest: brandVoiceArtifactManifest },
  { pkgName: "@cinatra-ai/product-portfolio-artifact", manifest: productPortfolioArtifactManifest },
  { pkgName: "@cinatra-ai/sales-playbook-artifact", manifest: salesPlaybookArtifactManifest },
  { pkgName: "@cinatra-ai/competitive-analysis-artifact", manifest: competitiveAnalysisArtifactManifest },
];

function stageAuthoritative(mime: string) {
  runPgMock.mockReturnValueOnce([
    {
      rows: [{ digest: "sha", mime, storage_key: "k", origin_kind: "upload", object_type: "@cinatra-ai/marketing-icp-artifact:artifact", classifier_signals: null }],
      rowCount: 1,
    },
  ]);
  runPgMock.mockReturnValue([{ rows: [{ "?column?": 1 }], rowCount: 1 }]);
}
function registerAllAsArtifactDefs() {
  // cinatra#1891 A3: the packs are candidates via the meaning-surface channel —
  // the channel key IS the owning package, and the threshold is resolved (the
  // real manifest value or the pack default 0.7).
  matcherListMock.mockReturnValue(
    PACK_DEFS.map((p) => ({
      packageName: p.pkgName,
      matcherSkillIds: p.manifest.skills!.matchers!,
      matcherConfidenceThreshold:
        typeof p.manifest.matcherConfidenceThreshold === "number"
          ? p.manifest.matcherConfidenceThreshold
          : 0.7,
      fileMimeTypes: p.manifest.accepts.file!.mimeTypes,
    })),
  );
}
/** The package that OWNS a matcher bundle: the namespace of its catalog id —
 *  the artifact itself while the bundle is co-located, the provider
 *  `-skill` package once cinatra#2090 S3 has extracted it. */
function matcherOwnerPackage(matcherSkillId: string): string {
  return matcherSkillId.split(":")[0] ?? "";
}

/** What `resolveDeclaredSkillEdgeForPackage(pkg, "matcher")` would return for a
 *  pack member: null while the bundle still ships inside the artifact (no
 *  role-carrying edge to resolve — the package-owned anchor applies), and the
 *  resolved provider edge once it has been extracted. */
function declaredMatcherEdge(p: PackDef) {
  const skillId = p.manifest.skills!.matchers![0]!;
  const owner = matcherOwnerPackage(skillId);
  if (owner === p.pkgName) return null;
  return {
    packageName: owner,
    slug: skillId.split(":")[1] ?? "",
    skillId,
    sourcePath: `/fixture/${owner}/skills/${skillId.split(":")[1] ?? ""}/SKILL.md`,
  };
}

function registerAllAsSkills() {
  listSkillsMock.mockResolvedValue(
    PACK_DEFS.map((p) => {
      const id = p.manifest.skills!.matchers![0]!;
      const owner = matcherOwnerPackage(id);
      return {
        id,
        packageName: owner,
        packageSlug: owner.replace("/", "-").replace("@", ""),
        content: `Classifier prompt body for ${p.pkgName}.`,
      };
    }),
  );
  resolveEdgeMock.mockImplementation(async (pkgName: string) => {
    const def = PACK_DEFS.find((p) => p.pkgName === pkgName);
    return def ? declaredMatcherEdge(def) : null;
  });
}

// ---------------------------------------------------------------------------
// cinatra#3118 — the matcher now composes ONE delimited, attributed request for
// the whole candidate set and reads back one verdict entry per candidate
// identity `(extension, matcherSkillId)`. These helpers answer exactly the
// candidates the runtime asked about, read off the composed prompt's roster.
// ---------------------------------------------------------------------------
type RosterEntry = { extension: string; matcherSkillId: string };

function rosterFromPrompt(user: string): RosterEntry[] {
  const out: RosterEntry[] = [];
  const re = /extension="([^"]+)" matcherSkillId="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(user)) !== null) {
    out.push({ extension: m[1]!, matcherSkillId: m[2]! });
  }
  return out;
}

function batchedLlmMock(
  verdictFor: (c: RosterEntry) => { matches: boolean; confidence: number },
) {
  runLlmMock.mockImplementation(async (input: { user: string }) => ({
    text: JSON.stringify({
      verdicts: rosterFromPrompt(input.user).map((c) => ({
        extension: c.extension,
        matcherSkillId: c.matcherSkillId,
        rationale: "r",
        ...verdictFor(c),
      })),
    }),
  }));
}

function targetAwareLlmMock(targetPkg: string) {
  batchedLlmMock((c) =>
    c.extension === targetPkg
      ? { matches: true, confidence: 0.85 }
      : { matches: false, confidence: 0.1 },
  );
}

describe("GTM pack — target-aware matcher integration", () => {
  beforeEach(() => {
    runPgMock.mockReset();
    registerAllObjectTypesMock.mockReset();
    matcherListMock.mockReset();
    resolveRuntimeMock.mockReset();
    runLlmMock.mockReset();
    listSkillsMock.mockReset();
    parseFrontmatterMock.mockReset();
    buildPortsMock.mockReset();
    assertSemanticTypeMock.mockReset();
    lazyRegisterMock.mockReset();
    resolveEdgeMock.mockReset();
    buildPortsMock.mockReturnValue({});
    parseFrontmatterMock.mockImplementation((c: string) => ({ body: c }));
    resolveRuntimeMock.mockResolvedValue({ provider: "openai", connection: {} });
    assertSemanticTypeMock.mockReturnValue({ inserted: true });
  });

  // All 6 GTM extensions accept text/markdown + text/plain + application/pdf,
  // so a single text/markdown upload triggers ALL 6 candidates — the test
  // proves only the target lands a draft.

  it("text/markdown upload + target=marketing-icp → 6 LLM calls, 1 assert (ICP only)", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/marketing-icp-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // cinatra#3118: the candidate cap still admits all 6 GTM candidates, but
    // they share ONE classification call carrying 6 keyed entries (10 -> 1 for
    // a markdown upload once the content and email/legal packs are counted).
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(6);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/marketing-icp-artifact",
        assertedBy: "matcher",
      }),
    );
  });

  it("application/pdf upload + target=sales-playbook → all 6 candidates, 1 assert (sales-playbook)", async () => {
    stageAuthoritative("application/pdf");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/sales-playbook-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(6);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/sales-playbook-artifact",
      }),
    );
  });

  // Floor invariant: no candidate matches → no draft.
  it("text/plain upload + ALL candidates return matches:false → NO draft asserts", async () => {
    stageAuthoritative("text/plain");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    batchedLlmMock(() => ({ matches: false, confidence: 0.1 }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(6);
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });

  // Threshold gate: confidence below 0.7 → no draft.
  it("text/markdown upload + target=brand-voice but confidence 0.5 < 0.7 → NO draft asserts", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    batchedLlmMock(() => ({ matches: true, confidence: 0.5 }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });

  // Regression coverage: two candidates BOTH clearing the threshold both land
  // drafts because exclusive matcher groups are not enforced here. This is
  // intentional: the floor invariant still holds because matcher assertions are
  // draft, not eligible; user confirmation resolves draft→eligible to a single
  // primary.
  it("two candidates BOTH passing → both draft (floor preserved by draft-not-eligible)", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    // Both ICP and marketing-strategy clear the threshold — INSIDE one batched
    // response, which is independent multi-label evaluation, not a ranking.
    const targets = [
      "@cinatra-ai/marketing-icp-artifact",
      "@cinatra-ai/marketing-strategy-artifact",
    ];
    batchedLlmMock((c) => ({
      matches: targets.includes(c.extension),
      confidence: targets.includes(c.extension) ? 0.85 : 0.1,
    }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // Both targets land matcher drafts because exclusivity is not enforced here
    // — from ONE call (cinatra#3118).
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(2);
    const calls = assertSemanticTypeMock.mock.calls.map((c) => c[0].extension);
    expect(new Set(calls)).toEqual(
      new Set([
        "@cinatra-ai/marketing-icp-artifact",
        "@cinatra-ai/marketing-strategy-artifact",
      ]),
    );
    // Every assert is `assertedBy:"matcher"` — which the assertion store
    // maps to state `draft`. Floor invariant holds.
    for (const call of assertSemanticTypeMock.mock.calls) {
      expect(call[0].assertedBy).toBe("matcher");
    }
  });
});

/**
 * Target-aware content-pack matcher integration test.
 *
 * Mocks `runResolvedDeterministicLlmTask` with a TARGET-AWARE responder:
 * the mock matches IFF the user prompt contains the target package name,
 * returns `{matches:false, confidence:0.1}` otherwise. Asserts:
 *   - A `draft` (matcher) assertion lands on the target extension.
 *   - NO `draft` lands on the OTHER content-pack extensions whose MIME
 *     happens to match the staged resource.
 *
 * The pack manifests are mocked into `matcherManifestRegistry.list()`
 * directly (we are NOT exercising the bridge here — that's the role of
 * `register-artifact-extensions.ts` tests). The point is the matcher
 * runtime's per-candidate dispatch + threshold gate + target identification.
 *
 *   npx vitest run src/lib/artifacts/__tests__/seed-pack-content-matcher.test.ts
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

// Content pack manifests under test.
import { blogPostArtifactManifest } from "../../../../extensions/cinatra-ai/blog-post-artifact/src/index";
import { blogIdeaArtifactManifest } from "../../../../extensions/cinatra-ai/blog-idea-artifact/src/index";
import { slideDeckArtifactManifest } from "../../../../extensions/cinatra-ai/slide-deck-artifact/src/index";
import { screenshotArtifactManifest } from "../../../../extensions/cinatra-ai/screenshot-artifact/src/index";

const PAYLOAD = {
  orgId: "org-a",
  artifactId: "art-1",
  representationRevisionId: "rep-1",
};
const ACTOR = buildArtifactMatcherActorContext({ orgId: "org-a" });

type PackDef = {
  pkgName: string;
  manifest: typeof blogPostArtifactManifest;
};
const PACK_DEFS: PackDef[] = [
  { pkgName: "@cinatra-ai/blog-post-artifact", manifest: blogPostArtifactManifest },
  { pkgName: "@cinatra-ai/blog-idea-artifact", manifest: blogIdeaArtifactManifest },
  { pkgName: "@cinatra-ai/slide-deck-artifact", manifest: slideDeckArtifactManifest },
  { pkgName: "@cinatra-ai/screenshot-artifact", manifest: screenshotArtifactManifest },
];

function stageAuthoritative(mime: string) {
  runPgMock.mockReturnValueOnce([
    {
      rows: [
        { digest: "sha", mime, storage_key: "k", origin_kind: "upload", object_type: "@cinatra-ai/blog-post-artifact:artifact", classifier_signals: null },
      ],
      rowCount: 1,
    },
  ]);
  // objectStillLive re-check default: live.
  runPgMock.mockReturnValue([{ rows: [{ "?column?": 1 }], rowCount: 1 }]);
}

function registerAllAsArtifactDefs() {
  // cinatra#1891 A3: candidates via the meaning-surface channel (channel key IS
  // the owning package; threshold resolved to the manifest value or default 0.7).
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

describe("Content pack — target-aware matcher integration", () => {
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

  // For each pack member, a target-aware case: when only one matcher signals
  // a match, exactly ONE draft assertion lands on that extension.

  it("text/markdown upload + target=blog-post-artifact → blog-post draft asserted, blog-idea NOT asserted", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/blog-post-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // text/markdown matches blog-post + blog-idea (NOT slide-deck or
    // screenshot) — two candidates, ONE call (cinatra#3118).
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(2);
    // Only the target asserts.
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/blog-post-artifact",
        assertedBy: "matcher",
      }),
    );
  });

  it("text/plain upload + target=blog-idea-artifact → only blog-idea draft asserts (no blog-post since MIME mismatch)", async () => {
    stageAuthoritative("text/plain");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/blog-idea-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // text/plain matches blog-idea ONLY (blog-post is markdown-only).
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/blog-idea-artifact",
      }),
    );
  });

  it("application/pdf upload + target=slide-deck-artifact → only slide-deck draft asserts", async () => {
    stageAuthoritative("application/pdf");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/slide-deck-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // application/pdf matches slide-deck ONLY in this pack.
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/slide-deck-artifact",
      }),
    );
  });

  it("image/png upload + target=screenshot-artifact → only screenshot draft asserts", async () => {
    stageAuthoritative("image/png");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock("@cinatra-ai/screenshot-artifact");
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "@cinatra-ai/screenshot-artifact",
      }),
    );
  });

  // Target-aware mock returning false for ALL candidates → no draft assertions
  // even though MIME matches. Floor invariant preserved.
  it("text/markdown upload + ALL candidates return matches:false → NO draft asserts (floor preserved)", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    batchedLlmMock(() => ({ matches: false, confidence: 0.1 }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // blog-post + blog-idea both classified (text/markdown matches both) in the
    // ONE batched call, both return no-match — no assert lands.
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(2);
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });

  // Below-threshold confidence does not assert.
  it("text/markdown upload + target=blog-post but confidence 0.5 < threshold 0.7 → NO draft asserts", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    batchedLlmMock(() => ({ matches: true, confidence: 0.5 }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });
});

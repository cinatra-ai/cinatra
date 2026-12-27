/**
 * Matcher runtime: target-aware arbitration between two candidates whose
 * accepted MIME types overlap (cinatra#3118, cinatra#4853).
 *
 * Both candidates are made-up manifests, so the test needs no extension
 * installed: one owns its matcher bundle itself, the other through a declared
 * matcher-skill edge. The runtime is unchanged; these cases pass before and
 * with the change (the facts of the pack that used to stand in here are now
 * proved in that pack's own repository).
 * red-first-pin: text/markdown upload + target=markdown-plain → both classified, only markdown-plain asserts
 * red-first-pin: text/plain upload + target=markdown-plain → only markdown-plain classified (pdf-markdown excludes text/plain)
 * red-first-pin: application/pdf upload + target=pdf-markdown → only pdf-markdown classified (markdown-plain excludes pdf)
 * red-first-pin: text/markdown upload + ALL candidates return matches:false → NO draft asserts (floor preserved)
 * red-first-pin: threshold gate: matches:true, confidence:0.5 < 0.7 → NO draft asserts
 *
 *   npx vitest run src/lib/artifacts/__tests__/matcher-mime-overlap-arbitration.test.ts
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

vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: runPgMock }));
vi.mock("@cinatra-ai/skills/run-skill", () => ({ runSkillEntry: async () => null }));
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

type CandidateManifest = {
  accepts: { file?: { mimeTypes: string[] } };
  skills?: { matchers?: string[] };
  matcherConfidenceThreshold?: number;
};

// This integration test exercises the matcher RUNTIME's multi-candidate
// arbitration (a markdown upload matches two candidates; text/plain narrows to
// one; pdf to the other) with fully mocked I/O — it needs two candidate
// manifests with the right MIME overlap, not a specific installed extension.
// The markdown+plain candidate owns its matcher bundle (package-owned anchor).
const markdownPlainArtifactManifest: CandidateManifest = {
  accepts: { file: { mimeTypes: ["text/markdown", "text/plain"] } },
  skills: {
    matchers: ["@example-vendor/markdown-plain-artifact:markdown-plain-matcher"],
  },
  matcherConfidenceThreshold: 0.7,
};
const MARKDOWN_PLAIN_PKG = "@example-vendor/markdown-plain-artifact";

// The pdf+markdown candidate's matcher bundle is owned by a separate skill
// package (the extracted provider edge, cinatra#2090 S3).
const pdfMarkdownArtifactManifest: CandidateManifest = {
  accepts: { file: { mimeTypes: ["text/markdown", "application/pdf"] } },
  skills: {
    matchers: ["@example-vendor/pdf-markdown-matcher-skill:pdf-markdown-matcher"],
  },
  matcherConfidenceThreshold: 0.7,
};
const PDF_MARKDOWN_PKG = "@example-vendor/pdf-markdown-artifact";

const PAYLOAD = {
  orgId: "org-a",
  artifactId: "art-1",
  representationRevisionId: "rep-1",
};
const ACTOR = buildArtifactMatcherActorContext({ orgId: "org-a" });

type PackDef = {
  pkgName: string;
  manifest: CandidateManifest;
};
const PACK_DEFS: PackDef[] = [
  { pkgName: MARKDOWN_PLAIN_PKG, manifest: markdownPlainArtifactManifest },
  { pkgName: PDF_MARKDOWN_PKG, manifest: pdfMarkdownArtifactManifest },
];

function stageAuthoritative(mime: string) {
  runPgMock.mockReturnValueOnce([
    {
      rows: [{ digest: "sha", mime, storage_key: "k", origin_kind: "upload", object_type: "@example-vendor/uploaded-artifact:artifact", classifier_signals: null }],
      rowCount: 1,
    },
  ]);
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

describe("matcher runtime — target-aware arbitration across overlapping MIME types", () => {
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

  it("text/markdown upload + target=markdown-plain → both classified, only markdown-plain asserts", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock(MARKDOWN_PLAIN_PKG);
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    // text/markdown matches BOTH made-up candidates — two
    // candidates, ONE batched call (cinatra#3118).
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(2);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: MARKDOWN_PLAIN_PKG,
        assertedBy: "matcher",
      }),
    );
  });

  it("text/plain upload + target=markdown-plain → only markdown-plain classified (pdf-markdown excludes text/plain)", async () => {
    stageAuthoritative("text/plain");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock(MARKDOWN_PLAIN_PKG);
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
  });

  it("application/pdf upload + target=pdf-markdown → only pdf-markdown classified (markdown-plain excludes pdf)", async () => {
    stageAuthoritative("application/pdf");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    targetAwareLlmMock(PDF_MARKDOWN_PKG);
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledTimes(1);
    expect(assertSemanticTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: PDF_MARKDOWN_PKG,
      }),
    );
  });

  it("text/markdown upload + ALL candidates return matches:false → NO draft asserts (floor preserved)", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    batchedLlmMock(() => ({ matches: false, confidence: 0.1 }));
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(runLlmMock).toHaveBeenCalledTimes(1);
    expect(rosterFromPrompt(runLlmMock.mock.calls[0][0].user as string)).toHaveLength(2);
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });

  it("threshold gate: matches:true, confidence:0.5 < 0.7 → NO draft asserts", async () => {
    stageAuthoritative("text/markdown");
    registerAllAsArtifactDefs();
    registerAllAsSkills();
    runLlmMock.mockResolvedValue({
      text: JSON.stringify({ matches: true, confidence: 0.5 }),
    });
    await runArtifactMatch(PAYLOAD, { actorContext: ACTOR });
    expect(assertSemanticTypeMock).not.toHaveBeenCalled();
  });
});

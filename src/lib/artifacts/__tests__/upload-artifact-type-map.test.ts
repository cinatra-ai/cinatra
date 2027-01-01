import { describe, expect, it } from "vitest";
import {
  mimeAcceptedByAccepts,
  resolveUploadArtifactTypeFromCandidates,
  selectRequiredArtifactUploadCandidates,
  type RegisteredArtifactType,
  type UploadArtifactTypeCandidate,
} from "../upload-artifact-type-map";

// The four REQUIRED system-base packs' registered types + accepts, as the
// registry-reading wrapper would surface them (epic #1785, wave A3).
const BASE_CANDIDATES: UploadArtifactTypeCandidate[] = [
  { objectTypeId: "@example/paged-file-artifact:document", acceptMimes: ["application/pdf"] },
  { objectTypeId: "@example/sound-file-artifact:recording", acceptMimes: ["audio/*"] },
  { objectTypeId: "@example/moving-picture-artifact:video", acceptMimes: ["video/mp4", "video/webm", "video/ogg"] },
  { objectTypeId: "@example/picture-artifact:image", acceptMimes: ["image/*"] },
];

describe("mimeAcceptedByAccepts", () => {
  it("matches an exact declared MIME", () => {
    expect(mimeAcceptedByAccepts(["application/pdf"], "application/pdf")).toBe(true);
    expect(mimeAcceptedByAccepts(["application/pdf"], "image/png")).toBe(false);
  });

  it("matches a `type/*` wildcard against any subtype", () => {
    expect(mimeAcceptedByAccepts(["image/*"], "image/png")).toBe(true);
    expect(mimeAcceptedByAccepts(["image/*"], "image/svg+xml")).toBe(true);
    expect(mimeAcceptedByAccepts(["image/*"], "audio/mpeg")).toBe(false);
  });

  it("strips MIME parameters and is case-insensitive", () => {
    expect(mimeAcceptedByAccepts(["image/*"], "IMAGE/PNG; charset=binary")).toBe(true);
    expect(mimeAcceptedByAccepts(["application/pdf"], "Application/PDF")).toBe(true);
  });

  it("rejects an empty / whitespace MIME", () => {
    expect(mimeAcceptedByAccepts(["image/*"], "")).toBe(false);
    expect(mimeAcceptedByAccepts(["image/*"], "   ")).toBe(false);
    expect(mimeAcceptedByAccepts(["image/*"], undefined)).toBe(false);
  });
});

describe("resolveUploadArtifactTypeFromCandidates", () => {
  it("resolves an exact-MIME upload to the one base pack", () => {
    const r = resolveUploadArtifactTypeFromCandidates("application/pdf", BASE_CANDIDATES);
    expect(r).toEqual({ ok: true, objectTypeId: "@example/paged-file-artifact:document" });
  });

  it("resolves a wildcard-accepted upload (image/png → image pack)", () => {
    const r = resolveUploadArtifactTypeFromCandidates("image/png", BASE_CANDIDATES);
    expect(r).toEqual({ ok: true, objectTypeId: "@example/picture-artifact:image" });
  });

  it("resolves an enumerated video MIME, refuses a non-enumerated one", () => {
    expect(resolveUploadArtifactTypeFromCandidates("video/mp4", BASE_CANDIDATES)).toEqual({
      ok: true,
      objectTypeId: "@example/moving-picture-artifact:video",
    });
    const miss = resolveUploadArtifactTypeFromCandidates("video/quicktime", BASE_CANDIDATES);
    expect(miss.ok).toBe(false);
  });

  it("REFUSES a MIME no base pack accepts (fail closed — e.g. URL-import markdown)", () => {
    const r = resolveUploadArtifactTypeFromCandidates("text/markdown", BASE_CANDIDATES);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.matched).toEqual([]);
      expect(r.reason).toMatch(/no installed required-base artifact type/);
    }
  });

  it("REFUSES an empty / missing MIME (fail closed)", () => {
    expect(resolveUploadArtifactTypeFromCandidates(undefined, BASE_CANDIDATES).ok).toBe(false);
    expect(resolveUploadArtifactTypeFromCandidates("", BASE_CANDIDATES).ok).toBe(false);
  });

  it("REFUSES an ambiguous MIME accepted by more than one base type", () => {
    const ambiguous: UploadArtifactTypeCandidate[] = [
      { objectTypeId: "@example/picture-artifact:image", acceptMimes: ["image/*"] },
      // A (hypothetical) second registered type also accepting image/png.
      { objectTypeId: "@example/page-capture-artifact:screenshot", acceptMimes: ["image/png"] },
    ];
    const r = resolveUploadArtifactTypeFromCandidates("image/png", ambiguous);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.matched.sort()).toEqual([
        "@example/page-capture-artifact:screenshot",
        "@example/picture-artifact:image",
      ]);
      expect(r.reason).toMatch(/ambiguously accepted/);
    }
  });

  it("de-dupes a single type that lists a MIME twice (not an ambiguity)", () => {
    const dup: UploadArtifactTypeCandidate[] = [
      { objectTypeId: "@example/paged-file-artifact:document", acceptMimes: ["application/pdf", "application/pdf"] },
    ];
    expect(resolveUploadArtifactTypeFromCandidates("application/pdf", dup)).toEqual({
      ok: true,
      objectTypeId: "@example/paged-file-artifact:document",
    });
  });
});

describe("selectRequiredArtifactUploadCandidates", () => {
  // A mixed registry snapshot: two required base packs, one required floor pack
  // (universal `*/*`), one required pack with no file accepts, one non-required
  // third-party pack, and one host/built-in (no definer).
  const REGISTRY: RegisteredArtifactType[] = [
    { objectTypeId: "@example/paged-file-artifact:document", definer: "@example/paged-file-artifact", acceptMimes: ["application/pdf"] },
    { objectTypeId: "@example/picture-artifact:image", definer: "@example/picture-artifact", acceptMimes: ["image/*"] },
    // The retired generic floor — required, but a `*/*` catch-all: EXCLUDED.
    { objectTypeId: "@cinatra-ai/objects:object", definer: "@cinatra-ai/default-artifact", acceptMimes: ["*/*"] },
    // Required but declares no file MIMEs (dashboard-only): EXCLUDED.
    { objectTypeId: "@example/status-board-artifact:board", definer: "@example/status-board-artifact", acceptMimes: undefined },
    // A third-party pack that also accepts image/* but is NOT required: EXCLUDED
    // (this is what stops silent third-party capture of uploads).
    { objectTypeId: "@vendor/page-capture-artifact:shot", definer: "@vendor/page-capture-artifact", acceptMimes: ["image/*"] },
    // A host/built-in registration (no provenance): EXCLUDED.
    { objectTypeId: "@cinatra-ai/email:body", definer: null, acceptMimes: ["message/rfc822"] },
  ];
  const REQUIRED = new Set([
    "@example/paged-file-artifact",
    "@example/picture-artifact",
    "@cinatra-ai/default-artifact",
    "@example/status-board-artifact",
  ]);
  const isRequired = (pkg: string) => REQUIRED.has(pkg);

  it("keeps only required, dedicated (non-universal), file-accepting types", () => {
    const candidates = selectRequiredArtifactUploadCandidates(REGISTRY, isRequired);
    expect(candidates).toEqual([
      { objectTypeId: "@example/paged-file-artifact:document", acceptMimes: ["application/pdf"] },
      { objectTypeId: "@example/picture-artifact:image", acceptMimes: ["image/*"] },
    ]);
  });

  it("EXCLUDES the retired `*/*` generic floor even when it is required", () => {
    const candidates = selectRequiredArtifactUploadCandidates(REGISTRY, isRequired);
    expect(candidates.some((c) => c.acceptMimes.includes("*/*"))).toBe(false);
  });

  it("EXCLUDES a non-required third-party pack (no silent upload capture)", () => {
    const candidates = selectRequiredArtifactUploadCandidates(REGISTRY, isRequired);
    expect(candidates.some((c) => c.objectTypeId === "@vendor/page-capture-artifact:shot")).toBe(false);
  });

  it("EXCLUDES host/built-in (null definer) and no-file-accepts types", () => {
    const candidates = selectRequiredArtifactUploadCandidates(REGISTRY, isRequired);
    const ids = candidates.map((c) => c.objectTypeId);
    expect(ids).not.toContain("@cinatra-ai/email:body");
    expect(ids).not.toContain("@example/status-board-artifact:board");
  });

  it("resolves end-to-end through the selected candidates (image/png → image pack)", () => {
    const candidates = selectRequiredArtifactUploadCandidates(REGISTRY, isRequired);
    expect(resolveUploadArtifactTypeFromCandidates("image/png", candidates)).toEqual({
      ok: true,
      objectTypeId: "@example/picture-artifact:image",
    });
  });
});

// ---------------------------------------------------------------------------
// Full required-base roster after the MIME-base expansion (epic #1883 A1): the
// existing five (image/pdf/audio/video/chart) + the four bases of that expansion
// (zip / text / document / json) + THE TWO BASES OF ITEM 0.19 (markdown and
// binary). This matrix proves the roster is MUTUALLY DISJOINT under the core
// matcher (exactly-one-or-refuse) — every declared MIME resolves to exactly its
// own base, and the two known container/suffix traps (docx-as-zip, json vs the
// chart `+json` type) do NOT collide.
//
// Item 0.19 moved two forms in this fixture: `text/markdown` left the text base
// for the markdown base ("the text base gives markdown up in the same re-pin"),
// and `application/octet-stream` stopped being an unmapped form — it is the
// binary base's declared form, whose display is the download card. The live-tree
// suite (markdown-base-resolution.test.ts) proves the same two facts against the
// PINNED extensions; this fixture keeps the roster's disjointness property
// honest about the same contract.
// ---------------------------------------------------------------------------
const FULL_ROSTER: UploadArtifactTypeCandidate[] = [
  { objectTypeId: "@example/picture-artifact:artifact", acceptMimes: ["image/*"] },
  { objectTypeId: "@example/paged-file-artifact:artifact", acceptMimes: ["application/pdf"] },
  { objectTypeId: "@example/sound-file-artifact:artifact", acceptMimes: ["audio/*"] },
  { objectTypeId: "@example/moving-picture-artifact:artifact", acceptMimes: ["video/*"] },
  { objectTypeId: "@example/drawn-chart-artifact:artifact", acceptMimes: ["application/vnd.cinatra.chart+json"] },
  { objectTypeId: "@example/packed-files-artifact:artifact", acceptMimes: ["application/zip", "application/x-zip-compressed"] },
  { objectTypeId: "@example/plain-text-artifact:artifact", acceptMimes: ["text/plain", "text/csv"] },
  { objectTypeId: "@example/plain-note-artifact:artifact", acceptMimes: ["text/markdown"] },
  { objectTypeId: "@example/raw-bytes-artifact:artifact", acceptMimes: ["application/octet-stream"] },
  {
    objectTypeId: "@example/office-file-artifact:artifact",
    acceptMimes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.oasis.opendocument.text",
    ],
  },
  { objectTypeId: "@example/structured-note-artifact:artifact", acceptMimes: ["application/json"] },
];

describe("required-base roster — exactly-one-or-refuse over the expanded set (#1883 A1)", () => {
  const cases: Array<[string, string]> = [
    ["application/pdf", "@example/paged-file-artifact:artifact"],
    ["image/png", "@example/picture-artifact:artifact"],
    ["audio/mpeg", "@example/sound-file-artifact:artifact"],
    ["video/mp4", "@example/moving-picture-artifact:artifact"],
    ["application/vnd.cinatra.chart+json", "@example/drawn-chart-artifact:artifact"],
    ["application/zip", "@example/packed-files-artifact:artifact"],
    ["application/x-zip-compressed", "@example/packed-files-artifact:artifact"],
    ["text/plain", "@example/plain-text-artifact:artifact"],
    ["text/markdown", "@example/plain-note-artifact:artifact"],
    ["application/octet-stream", "@example/raw-bytes-artifact:artifact"],
    ["text/csv", "@example/plain-text-artifact:artifact"],
    [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "@example/office-file-artifact:artifact",
    ],
    [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "@example/office-file-artifact:artifact",
    ],
    [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "@example/office-file-artifact:artifact",
    ],
    ["application/vnd.oasis.opendocument.text", "@example/office-file-artifact:artifact"],
    ["application/json", "@example/structured-note-artifact:artifact"],
  ];

  it.each(cases)("resolves %s to exactly %s", (mime, expected) => {
    expect(resolveUploadArtifactTypeFromCandidates(mime, FULL_ROSTER)).toEqual({
      ok: true,
      objectTypeId: expected,
    });
  });

  it("does NOT collide application/json with the chart +json type (declared exact match only)", () => {
    expect(resolveUploadArtifactTypeFromCandidates("application/json", FULL_ROSTER)).toEqual({
      ok: true,
      objectTypeId: "@example/structured-note-artifact:artifact",
    });
    expect(resolveUploadArtifactTypeFromCandidates("application/vnd.cinatra.chart+json", FULL_ROSTER)).toEqual({
      ok: true,
      objectTypeId: "@example/drawn-chart-artifact:artifact",
    });
  });

  it("routes an office type to office-file-artifact, NOT packed-files-artifact (the declared mime decides, not the ZIP container)", () => {
    // The core map only ever sees the DECLARED mime; the office types are never
    // application/zip, so document and zip stay disjoint here — the byte-sniff
    // refinement is handled at the blob layer (see local-disk-blob-store).
    expect(
      resolveUploadArtifactTypeFromCandidates(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        FULL_ROSTER,
      ).ok,
    ).toBe(true);
    expect(
      resolveUploadArtifactTypeFromCandidates(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        FULL_ROSTER,
      ),
    ).toEqual({ ok: true, objectTypeId: "@example/office-file-artifact:artifact" });
  });

  it("still REFUSES an unmapped MIME after the expansion (no floor)", () => {
    // `application/octet-stream` is NO LONGER a miss: it is the binary base's
    // declared form (item 0.19). The refusal property is proved on the forms
    // that still belong to no base.
    for (const miss of ["font/woff2", "text/html", "application/x-tar"]) {
      const r = resolveUploadArtifactTypeFromCandidates(miss, FULL_ROSTER);
      expect(r.ok, miss).toBe(false);
    }
  });

  it("no MIME in the roster is accepted by two bases (mutual disjointness)", () => {
    for (const [mime] of cases) {
      const matched = FULL_ROSTER.filter((c) =>
        c.acceptMimes.some((a) => mimeAcceptedByAccepts([a], mime)),
      );
      expect(matched.map((m) => m.objectTypeId), `${mime} matched >1 base`).toHaveLength(1);
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS } from "@/lib/artifacts/artifact-read";

// Preview route handler. Auth + resolver + blob store + the capability
// eligibility resolver mocked (no DB / fs), mirroring the content route test.
// Asserts the preview-specific contract (cinatra#1630 AC-2): 415 when the MIME
// is not inline-transport eligible through the representation-provider capability
// (fail-closed), inline disposition + security headers when eligible, byte caps
// by TRANSPORT CLASS with a 413, capability EXPANSION (a newly-admitted type
// serves with no host edit), and Range -> 206 for media streaming/scrubbing.

/** The media forms that the packages name; the host list names none of them (cinatra#4847). */
const MEDIA_FORMS = [
  "application/pdf",
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml",
  "video/mp4", "video/webm", "video/ogg",
  "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/ogg", "audio/wav", "audio/x-wav", "audio/webm", "audio/flac", "audio/aac",
];
const SERVED_FORMS = new Set([...PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS, ...MEDIA_FORMS]);

const getAuthSession = vi.fn();
const requireActorContext = vi.fn();
const resolveArtifactVersionForServe = vi.fn();
const getArtifact = vi.fn();
const isRepresentationPinned = vi.fn();
const openByStorageKey = vi.fn();
const openRangeByStorageKey = vi.fn();
const isInlineTransportEligible = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: () => getAuthSession(),
  requireActorContext: () => requireActorContext(),
}));
vi.mock("@/lib/artifacts/artifact-read", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/artifacts/artifact-read")
  >("@/lib/artifacts/artifact-read");
  return {
    resolveArtifactVersionForServe: (i: unknown) =>
      resolveArtifactVersionForServe(i),
    // Real disposition helpers + real allowlist: the 415 short-circuit
    // and the inline/attachment split are exactly what this suite pins.
    downloadDispositionFor: actual.downloadDispositionFor,
    previewByteCapFor: actual.previewByteCapFor,
    previewDispositionFor: actual.previewDispositionFor,
    PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS:
      actual.PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS,
  };
});
vi.mock("@/app/artifacts/[id]/renderer-resolution", () => ({
  // Byte-route eligibility resolves through the representation-provider capability
  // (cinatra#1630 AC-2). The default (set in beforeEach) mirrors the forms served
  // today so the existing 415/200 contract holds; individual tests override
  // it to prove fail-closed and capability-expansion.
  isInlineTransportEligible: (orgId: string, mime: string) =>
    isInlineTransportEligible(orgId, mime),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  getArtifact: (i: unknown) => getArtifact(i),
}));
vi.mock("@/lib/artifacts/artifact-refs-store", () => ({
  isRepresentationPinned: (...a: unknown[]) => isRepresentationPinned(...a),
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({ openByStorageKey, openRangeByStorageKey }),
}));

function streamOf(s: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(s));
      c.close();
    },
  });
}

async function GET(opts?: { range?: string }) {
  const { GET: handler } = await import("../route");
  const headers = new Headers();
  if (opts?.range) headers.set("range", opts.range);
  const req = new Request(
    "http://localhost:3000/api/artifacts/a1/versions/v1/preview",
    { headers },
  );
  return handler(req, {
    params: Promise.resolve({ artifactId: "a1", versionId: "v1" }),
  });
}

function resolveAs(mime: string, sizeBytes: number) {
  resolveArtifactVersionForServe.mockReturnValue({
    storageKey: "orgs/org1/artifacts/a1/versions/v1/b1.bin",
    mime,
    sizeBytes,
    originKind: "upload",
  });
}

describe("GET artifact preview", () => {
  beforeEach(() => {
    getAuthSession.mockReset();
    requireActorContext.mockReset();
    resolveArtifactVersionForServe.mockReset();
    getArtifact.mockReset();
    isRepresentationPinned.mockReset();
    openByStorageKey.mockReset();
    openRangeByStorageKey.mockReset();
    // Default eligibility mirrors the forms served today (so the pre-existing
    // 415/200 contract holds); individual tests override to prove fail-closed +
    // capability-expansion.
    isInlineTransportEligible
      .mockReset()
      .mockImplementation((_orgId: string, mime: string) =>
        SERVED_FORMS.has(mime),
      );
    requireActorContext.mockResolvedValue({
      principalType: "User",
      principalId: "u",
    });
    getArtifact.mockReturnValue({ artifactId: "a1" }); // visible by default
    getAuthSession.mockResolvedValue({
      user: { id: "u" },
      session: { activeOrganizationId: "org1" },
    });
  });
  afterEach(() => vi.resetModules());

  it("401 unauthenticated", async () => {
    getAuthSession.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect(resolveArtifactVersionForServe).not.toHaveBeenCalled();
  });

  it("404 when actor cannot see the artifact", async () => {
    getArtifact.mockReturnValue(null);
    isRepresentationPinned.mockReturnValue(false);
    const res = await GET();
    expect(res.status).toBe(404);
    expect(resolveArtifactVersionForServe).not.toHaveBeenCalled();
  });

  it("415 for a non-allowlisted MIME (no bytes served)", async () => {
    resolveAs("application/zip", 10);
    const res = await GET();
    expect(res.status).toBe(415);
    expect(openByStorageKey).not.toHaveBeenCalled();
    expect(openRangeByStorageKey).not.toHaveBeenCalled();
  });

  it("415 for non-allowlisted media containers (quicktime stays excluded)", async () => {
    resolveAs("video/quicktime", 10);
    expect((await GET()).status).toBe(415);
  });

  it("200 + inline + security headers for video/mp4", async () => {
    resolveAs("video/mp4", 5);
    openByStorageKey.mockResolvedValue({ stream: streamOf("video"), sizeBytes: 5 });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  });

  it("200 + inline for audio/mpeg", async () => {
    resolveAs("audio/mpeg", 5);
    openByStorageKey.mockResolvedValue({ stream: streamOf("audio"), sizeBytes: 5 });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });

  it("206 + Content-Range on a media Range request (scrubbing path)", async () => {
    resolveAs("video/mp4", 100);
    openRangeByStorageKey.mockResolvedValue({
      stream: streamOf("rng"),
      sizeBytes: 10,
      totalSize: 100,
    });
    const res = await GET({ range: "bytes=0-9" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-9/100");
    expect(res.headers.get("Content-Length")).toBe("10");
    expect(openRangeByStorageKey).toHaveBeenCalledWith(
      expect.objectContaining({ start: 0, end: 9 }),
    );
  });

  it("open-ended bytes=0- range (initial <video> request) is satisfiable", async () => {
    resolveAs("video/mp4", 100);
    openRangeByStorageKey.mockResolvedValue({
      stream: streamOf("rng"),
      sizeBytes: 100,
      totalSize: 100,
    });
    const res = await GET({ range: "bytes=0-" });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-99/100");
  });

  it("416 + Content-Range */size on an unsatisfiable media range", async () => {
    resolveAs("audio/mpeg", 100);
    const res = await GET({ range: "bytes=999-" });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */100");
    expect(openRangeByStorageKey).not.toHaveBeenCalled();
  });

  it("413 when a video exceeds its byte cap", async () => {
    resolveAs("video/mp4", 501 * 1024 * 1024); // cap is 500MB
    const res = await GET();
    expect(res.status).toBe(413);
    const body = (await res.json()) as { cap: number };
    expect(body.cap).toBe(500 * 1024 * 1024);
    expect(openByStorageKey).not.toHaveBeenCalled();
  });

  it("413 when an audio file exceeds its byte cap", async () => {
    resolveAs("audio/flac", 101 * 1024 * 1024); // cap is 100MB
    expect((await GET()).status).toBe(413);
  });

  it("serves every form of today inline at a small size, the media forms without a line on the host list", async () => {
    // red-first-expect: to deeply equal
    expect(MEDIA_FORMS.filter((mime) => PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS.has(mime))).toEqual([]);
    // Asked through the real bindings of the packages, not through the default above.
    const real = await vi.importActual<typeof import("@/app/artifacts/[id]/renderer-resolution")>("@/app/artifacts/[id]/renderer-resolution");
    isInlineTransportEligible.mockImplementation((orgId: string, mime: string) => real.isInlineTransportEligible(orgId, mime));
    for (const mime of SERVED_FORMS) {
      resolveAs(mime, 5);
      openByStorageKey.mockResolvedValue({ stream: streamOf("bytes"), sizeBytes: 5 });
      const res = await GET();
      expect(res.status, `expected 200 for ${mime}`).toBe(200);
      expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
    }
  });

  it("fails closed: an ineligible representation 415s even at a servable size (provider no longer effective)", async () => {
    // The capability resolves NOTHING for this MIME (e.g. its system base was
    // archived / retired) — the byte route MUST 415 a now-stale preview URL and
    // serve no bytes, even though the MIME's transport class HAS a cap.
    isInlineTransportEligible.mockReturnValue(false);
    resolveAs("image/png", 5);
    const res = await GET();
    expect(res.status).toBe(415);
    expect(openByStorageKey).not.toHaveBeenCalled();
    expect(openRangeByStorageKey).not.toHaveBeenCalled();
  });

  it("capability EXPANSION: a newly-admitted type outside the host set serves 200 inline (no host edit)", async () => {
    // An admitted marketplace preview provider (e.g. json-artifact for
    // application/json) makes a type inline-eligible with NO host allowlist edit;
    // the byte route serves it under the `application` transport-class cap.
    isInlineTransportEligible.mockImplementation(
      (_o: string, mime: string) => mime === "application/json",
    );
    resolveAs("application/json", 5);
    openByStorageKey.mockResolvedValue({ stream: streamOf("{}"), sizeBytes: 5 });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
  });

  it("415 when an eligible MIME has no transport-class cap (fail closed on an unbounded class)", async () => {
    // A capability could admit a class the host defines no cap for (e.g. font/*):
    // fail closed rather than serve uncapped bytes.
    isInlineTransportEligible.mockReturnValue(true);
    resolveAs("font/woff2", 5);
    const res = await GET();
    expect(res.status).toBe(415);
    expect(openByStorageKey).not.toHaveBeenCalled();
  });
});

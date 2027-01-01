/**
 * Split-disposition unit tests.
 *
 * Guardrail: `downloadDispositionFor` (always `attachment`) and
 * `previewDispositionFor` (inline ONLY when the caller resolved inline-transport
 * eligibility through the representation-provider capability — cinatra#1630 AC-2)
 * are intentionally separate helpers that do NOT share a code path, so a preview
 * refactor can never make the download route serve `inline`. `previewDispositionFor`
 * no longer re-derives a concrete-MIME allowlist — its disposition follows ONLY the
 * resolved eligibility boolean. A separate test pins the host safe-transport format
 * set (the forms a system base need not name itself).
 */
import { describe, expect, it } from "vitest";

import previewClassCapsMb from "@/lib/artifacts/preview-transport-class-caps-mb.json";
import {
  downloadDispositionFor,
  previewByteCapFor,
  previewDispositionFor,
  PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS,
} from "@/lib/artifacts/artifact-read";

describe("downloadDispositionFor — always attachment", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["text/markdown", "draft.md"],
    ["text/plain", "log.txt"],
    ["application/pdf", "spec.pdf"],
    ["image/png", "diagram.png"],
    ["image/jpeg", "photo.jpg"],
    ["image/svg+xml", "icon.svg"],
    ["text/html", "page.html"],
    ["video/mp4", "demo.mp4"],
    ["audio/mpeg", "clip.mp3"],
    ["application/octet-stream", "blob.bin"],
    ["application/zip", "bundle.zip"],
  ];
  it.each(cases)("returns attachment for %s", (mime, filename) => {
    const out = downloadDispositionFor(mime, filename);
    expect(out).toMatch(/^attachment;/);
    expect(out).toContain(`filename="${filename}"`);
  });

  it("sanitises filename with disallowed characters", () => {
    const out = downloadDispositionFor("text/plain", "a/b\\c..foo bar.txt");
    expect(out).toMatch(/^attachment; filename="[\w.\- ]+"$/);
  });

  it("falls back to 'artifact' when filename sanitises empty", () => {
    // Empty input goes through `replace` unchanged → `slice` returns empty
    // → fallback `|| "artifact"` kicks in. Distinguish from "***" which
    // collapses to a non-empty `_` (regex run match).
    const out = downloadDispositionFor("text/plain", "");
    expect(out).toContain('filename="artifact"');
  });
});

describe("previewDispositionFor — inline follows the resolved eligibility boolean", () => {
  it("returns inline for an eligible representation", () => {
    const out = previewDispositionFor(true, "photo.jpg");
    expect(out).toMatch(/^inline;/);
    expect(out).toContain('filename="photo.jpg"');
  });

  it("returns attachment for an ineligible representation", () => {
    const out = previewDispositionFor(false, "blob.bin");
    expect(out).toMatch(/^attachment;/);
    expect(out).toContain('filename="blob.bin"');
  });

  it("sanitises the filename", () => {
    const out = previewDispositionFor(true, "a/b\\c..foo bar.jpg");
    expect(out).toMatch(/^inline; filename="[\w.\- ]+"$/);
  });

  it("falls back to 'artifact' when the filename sanitises empty", () => {
    expect(previewDispositionFor(true, "")).toContain('filename="artifact"');
  });
});

describe("guardrail — helpers do not share a code path", () => {
  it("downloadDispositionFor returns attachment for every form of the host list and every form its packages name", () => {
    const media = [
      "application/pdf",
      "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml",
      "video/mp4", "video/webm", "video/ogg",
      "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/ogg", "audio/wav", "audio/x-wav", "audio/webm", "audio/flac", "audio/aac",
    ];
    for (const mime of [...PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS, ...media]) {
      expect(downloadDispositionFor(mime, "x.bin"), mime).toMatch(/^attachment;/);
    }
  });

  it("previewDispositionFor ignores the MIME entirely — disposition is ONLY the boolean", () => {
    // The helper no longer re-derives a concrete-MIME allowlist: an eligible
    // representation is inline and an ineligible one is attachment regardless of
    // MIME, so a future capability admission cannot leak into `downloadDispositionFor`.
    expect(previewDispositionFor(true, "x.bin")).toMatch(/^inline;/);
    expect(previewDispositionFor(false, "x.bin")).toMatch(/^attachment;/);
  });
});

describe("host safe-transport format set (the forms a system base need not name itself)", () => {
  it("names the text and JSON forms only; every media form comes from its package (cinatra#4847)", () => {
    // red-first-expect: to deeply equal
    const expected = new Set([
      "text/markdown",
      "text/x-markdown",
      "text/plain",
      // Required text/JSON bases (epic #1883 A1) — inline-previewable, added to
      // the host safe-transport bound alongside the existing text floor.
      "text/csv",
      "application/json",
    ]);
    // Drift detector: this list only shrinks. It is NO LONGER the preview route's
    // eligibility gate (that resolves through the capability).
    expect(new Set(PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS)).toEqual(expected);
    // Every listed form is of a class the preview route has a cap for.
    expect([...expected].filter((mime) => previewByteCapFor(mime) === undefined)).toEqual([]);
  });
});

describe("previewByteCapFor — the served transport classes and their caps", () => {
  const MB = 1024 * 1024;
  it.each([
    ["text/plain", 10 * MB],
    ["image/png", 25 * MB],
    ["application/pdf", 100 * MB],
    ["audio/mpeg", 100 * MB],
    ["video/mp4", 500 * MB],
    ["font/woff2", undefined],
    ["constructor/x", undefined],
  ])("%s", (mime, cap) => {
    expect(previewByteCapFor(mime)).toBe(cap);
  });

  it("serves the classes of the shared caps file with its caps, and no other registered class", () => {
    const registered = ["application", "audio", "example", "font", "haptics", "image", "message", "model", "multipart", "text", "video"];
    const served = registered.flatMap((name) => {
      const cap = previewByteCapFor(`${name}/x-form`);
      return cap === undefined ? [] : [[name, cap / MB]];
    });
    expect(Object.fromEntries(served)).toEqual(previewClassCapsMb);
  });
});

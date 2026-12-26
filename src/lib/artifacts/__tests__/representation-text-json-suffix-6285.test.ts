/**
 * THE AGENTS' TEXT READ ADMITS `+json` DOCUMENT FORMS (follow-up recorded on
 * cinatra#6285 and cinatra#6254).
 *
 * `artifact_content_read` refused an `application/<x>+json` representation as
 * `not-text`: its admitted forms named `application/json` only. An artifact
 * extension that stores JSON declares a structured-suffix type, so its agents
 * could not read their own items. The fixture mime below is a test fixture,
 * not a real pack's type.
 */
// red-first-expect: isExtensionArtifactTextMime is not a function
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "org-1";
const rows = new Map<string, { mime: string; text: string }>();

vi.mock("server-only", () => ({}));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  getArtifact: (input: { artifactId: string }) =>
    rows.has(input.artifactId) ? { latestRepresentationRevisionId: `rev-${input.artifactId}` } : null,
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  resolveArtifactVersionForServe: (input: { artifactId: string }) => {
    const row = rows.get(input.artifactId);
    if (!row) return null;
    return {
      mime: row.mime,
      storageKey: input.artifactId,
      sizeBytes: Buffer.byteLength(row.text, "utf8"),
      sha256: createHash("sha256").update(row.text).digest("hex"),
    };
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async (input: { storageKey: string; start: number; end: number }) => {
      const bytes = Buffer.from(rows.get(input.storageKey)?.text ?? "", "utf8");
      return { stream: [bytes.subarray(input.start, input.end + 1)], totalSize: bytes.length };
    },
  }),
}));

const { isExtensionArtifactTextMime, readArtifactRepresentationText } = await import(
  "@/lib/artifacts/artifact-representation-text"
);

beforeEach(() => rows.clear());

describe("isExtensionArtifactTextMime", () => {
  it("admits the text forms it admitted before and every +json document form", () => {
    for (const mime of [
      "text/markdown",
      "application/json",
      "application/x-ndjson",
      "application/vnd.fixture.record+json",
      "application/vnd.fixture.record+json; charset=utf-8",
    ]) {
      expect(isExtensionArtifactTextMime(mime), mime).toBe(true);
    }
  });

  it("still refuses binary forms and wildcards", () => {
    for (const mime of ["image/png", "application/pdf", "application/zip", "application/*", "application/+json"]) {
      expect(isExtensionArtifactTextMime(mime), mime).toBe(false);
    }
  });
});

describe("readArtifactRepresentationText with a +json representation", () => {
  it("reads the text of an application/<x>+json representation", async () => {
    rows.set("art-1", { mime: "application/vnd.fixture.record+json", text: '{"name":"Q1"}' });
    const out = await readArtifactRepresentationText({ orgId: ORG, artifactId: "art-1" });
    expect(out).toMatchObject({
      artifactId: "art-1",
      representationRevisionId: "rev-art-1",
      mime: "application/vnd.fixture.record+json",
      text: '{"name":"Q1"}',
      truncated: false,
    });
  });

  it("still refuses a binary representation as not-text", async () => {
    rows.set("pic-1", { mime: "image/png", text: "x" });
    await expect(readArtifactRepresentationText({ orgId: ORG, artifactId: "pic-1" })).rejects.toMatchObject({
      reason: "not-text",
    });
  });
});

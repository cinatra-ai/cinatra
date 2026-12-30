/**
 * WHAT THE STORE KEEPS AS A TEXT, THE READERS READ AS A TEXT (cinatra#7745).
 *
 * The blob store decides the type of a stored file from its bytes and its
 * declared type. The text readers had a list of their own, and it left out two
 * types that the store keeps: `application/markdown` and `application/csv`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({ readMetadataValueFromDatabase: () => null }));
const h = vi.hoisted(() => ({ version: vi.fn(), bytes: new Uint8Array() }));
vi.mock("../artifact-service", () => ({
  getArtifact: () => ({ latestRepresentationRevisionId: "rev-1" }),
}));
vi.mock("../artifact-read", () => ({ resolveArtifactVersionForServe: h.version }));
vi.mock("../local-disk-blob-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async () => ({ stream: [h.bytes], totalSize: h.bytes.length }),
  }),
}));

import { isExtensionArtifactTextMime, readArtifactRepresentationText } from "../artifact-representation-text";
import { sniffMime } from "../local-disk-blob-store";

const utf8 = (text: string) => new TextEncoder().encode(text);
const PROSE = utf8("a,b,c\n1,2,3\n");
const JSON_TEXT = utf8('{"name":"Q1"}');

/** What is declared for a text, and the type that the store gives it. */
const STORED: [declared: string | undefined, bytes: Uint8Array, stored: string][] = [
  ["text/plain", PROSE, "text/plain"],
  ["text/markdown", PROSE, "text/markdown"],
  ["text/csv; charset=utf-8", PROSE, "text/csv"],
  ["text/html", PROSE, "text/html"],
  ["application/json", JSON_TEXT, "application/json"],
  ["application/markdown", PROSE, "application/markdown"],
  ["application/xml", PROSE, "application/xml"],
  ["application/csv", PROSE, "application/csv"],
  ["Application/CSV; charset=utf-8", PROSE, "application/csv"],
  ["application/vnd.fixture.record+json", JSON_TEXT, "application/vnd.fixture.record+json"],
  // The store keeps none of these for a text; it calls the file plain text.
  ["application/vnd.fixture.record+json", PROSE, "text/plain"],
  ["application/x-ndjson", JSON_TEXT, "text/plain"],
  ["application/yaml", PROSE, "text/plain"],
  ["application/pdf", PROSE, "text/plain"],
  ["image/svg+xml", PROSE, "text/plain"],
  // A type that only begins like a text type, and a wildcard, name no text type.
  ["application/jsonl", JSON_TEXT, "text/plain"],
  ["application/csv+cbor", PROSE, "text/plain"],
  ["application/xml-dtd", PROSE, "text/plain"],
  ["text/*", PROSE, "text/plain"],
  ["application/octet-stream", PROSE, "text/plain"],
  [undefined, PROSE, "text/plain"],
];

beforeEach(() => vi.clearAllMocks());

describe("the types of a stored text", () => {
  // red-first-expect: is read as a text
  it.each(STORED)("declared %s", (declared, bytes, stored) => {
    expect(sniffMime(bytes, declared)).toBe(stored);
    expect(isExtensionArtifactTextMime(stored), `${stored} is read as a text`).toBe(true);
  });

  it.each([
    "image/png",
    "image/svg+xml",
    "application/pdf",
    "application/zip",
    "application/octet-stream",
    "application/csv+cbor",
    "application/markdownish",
    "application/json-seq",
    "application/yaml+zip",
    "x-application/csv",
    "application/*",
    "text/*",
    "text/",
  ])("does not read %s as a text", (mime) => {
    expect(isExtensionArtifactTextMime(mime), mime).toBe(false);
    expect(isExtensionArtifactTextMime(`${mime}; charset=utf-8`), mime).toBe(false);
  });

  it("keeps the declared type of a binary file that only begins like a text type, and reads no text from it", () => {
    const binary = new Uint8Array([0xa1, 0x00, 0x61, 0x62]);
    expect(sniffMime(binary, "application/csv+cbor")).toBe("application/csv+cbor");
    expect(isExtensionArtifactTextMime("application/csv+cbor")).toBe(false);
  });

  it.each(["application/csv", "application/markdown"])("gives the text of a stored %s", async (mime) => {
    h.bytes = PROSE;
    h.version.mockReturnValue({ mime, storageKey: "k", sizeBytes: PROSE.length });
    expect(await readArtifactRepresentationText({ orgId: "org-1", artifactId: "art-1" })).toMatchObject({
      mime,
      text: "a,b,c\n1,2,3\n",
      truncated: false,
    });
  });
});

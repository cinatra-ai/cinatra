import "server-only";

// THE TEXT OF ONE REPRESENTATION, CAPPED (cinatra#3031; own module since
// cinatra#4860). The one reader of a representation's text, its byte cap, the
// text forms it admits, its refusal and its answer, moved here unchanged from
// `./extension-artifact-reads`, which re-exports them. The run call's bound fill
// (`@/lib/extension-host-context`) reads a pinned revision's text through this
// same reader without importing the extension reads module (and so without its
// admission and attribution modules) into the graphs of the routes that prepare
// a run call. It lives apart from `./artifact-read` so that the revision
// resolver it loads from there stays a separate module, as before the move.

import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { ActorContext } from "@/lib/authz/actor-context";
import { getArtifact } from "./artifact-service";
import { isJsonDocumentMime } from "./artifact-content-channel";

/** "the text of a representation up to a cap" — the cap. */
export const EXTENSION_ARTIFACT_CONTENT_MAX_BYTES = 256 * 1024;
/**
 * The most text bytes one batch answers in all: four single reads at their own
 * cap. A batch answers its texts as one step result the run carries; a hundred
 * reads at the single cap would be 25 MiB.
 */
export const EXTENSION_ARTIFACT_BATCH_MAX_TOTAL_BYTES = 4 * EXTENSION_ARTIFACT_CONTENT_MAX_BYTES;

/** The forms a content read is admitted for: text, and nothing else. */
export const EXTENSION_ARTIFACT_TEXT_MIME_RE =
  /^(text\/|application\/(json|xml|x-ndjson|yaml|x-yaml)\b)/i;

/**
 * Whether a content read is admitted for this mime: the text forms above, and
 * every JSON document form, `application/<x>+json` included (cinatra#6285
 * follow-up). An artifact extension that stores JSON declares such a type, and
 * its agents read it here like `application/json`.
 */
export function isExtensionArtifactTextMime(mime: string): boolean {
  return EXTENSION_ARTIFACT_TEXT_MIME_RE.test(mime) || isJsonDocumentMime(mime);
}

export class ArtifactContentRefusal extends Error {
  readonly reason: string;
  /** The representation's form, where the refusal is about the form. */
  readonly mime?: string;
  constructor(reason: string, message: string, mime?: string) {
    super(message);
    this.name = "ArtifactContentRefusal";
    this.reason = reason;
    if (mime !== undefined) this.mime = mime;
  }
}

export type ExtensionArtifactContent = {
  artifactId: string;
  representationRevisionId: string;
  mime: string;
  text: string;
  /** True when the representation is longer than the cap and was cut. */
  truncated: boolean;
  bytesRead: number;
  totalBytes: number;
};

/**
 * THE ONE READER of a representation's text, capped. No admission and no audit
 * of its own: the two callers differ only in the perimeter around them — the
 * chat surface, whose scope `resolveScope()` established, and the passthrough,
 * which wraps this in the calling extension's dependency admission. Two
 * readers would be two places for a cap or a liveness rule to drift.
 */
export async function readArtifactRepresentationText(input: {
  orgId: string;
  actor?: ActorContext;
  artifactId: string;
  representationRevisionId?: string;
  maxBytes?: number;
  /** The content read only: a whole read of bytes that are not UTF-8 keeps replacement characters. */
  allowReplacementCharacters?: boolean;
  /** Saves a second `getArtifact` when the caller already read the row. */
  knownLatestRevisionId?: string | null;
}): Promise<ExtensionArtifactContent> {
  const request = input;
  const artifact =
    input.knownLatestRevisionId !== undefined
      ? { latestRepresentationRevisionId: input.knownLatestRevisionId }
      : getArtifact({
          artifactId: input.artifactId,
          orgId: input.orgId,
          ...(input.actor ? { actor: input.actor } : {}),
        });
  if (!artifact) {
    throw new ArtifactContentRefusal(
      "not-found",
      `artifact_content_read: ${input.artifactId} is not an artifact this organisation can see`,
    );
  }
  const revisionId =
    request.representationRevisionId ?? artifact.latestRepresentationRevisionId;
  if (!revisionId) {
    throw new ArtifactContentRefusal(
      "no-representation",
      `artifact_content_read: ${request.artifactId} carries no representation to read`,
    );
  }

  const { resolveArtifactVersionForServe } = await import("./artifact-read");
  const resolved = resolveArtifactVersionForServe({
    orgId: input.orgId,
    artifactId: request.artifactId,
    representationRevisionId: revisionId,
    // A flow reads what is LIVE. The tombstoned-pin override is a route-only
    // road with its own visibility gate, and this seam must not widen it.
    liveOnly: true,
  });
  if (!resolved) {
    throw new ArtifactContentRefusal(
      "revision-not-resolvable",
      `artifact_content_read: representation ${revisionId} of ${request.artifactId} does not resolve`,
    );
  }
  if (!isExtensionArtifactTextMime(resolved.mime)) {
    throw new ArtifactContentRefusal(
      "not-text",
      `artifact_content_read: ${resolved.mime} is not a text representation — the tool admits ` +
        `"the text of a representation", not a download road`,
      resolved.mime,
    );
  }

  const cap = Math.min(
    Math.max(1, request.maxBytes ?? EXTENSION_ARTIFACT_CONTENT_MAX_BYTES),
    EXTENSION_ARTIFACT_CONTENT_MAX_BYTES,
  );
  const { createLocalDiskBlobStore } = await import("./local-disk-blob-store");
  const store = createLocalDiskBlobStore();
  const handle = await store.openRangeByStorageKey({
    orgId: input.orgId,
    storageKey: resolved.storageKey,
    start: 0,
    end: cap - 1,
  });
  const chunks: Buffer[] = [];
  for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk));
  const buf = Buffer.concat(chunks);
  // The revision records how long its file is. A file of another length is
  // damaged: what it holds is not the revision's text, cut or whole
  // (cinatra#7126).
  if (handle.totalSize !== resolved.sizeBytes || buf.length !== Math.min(resolved.sizeBytes, cap)) {
    throw new ArtifactContentRefusal(
      "damaged",
      `artifact_content_read: the stored file of representation ${revisionId} of ${request.artifactId} ` +
        `does not have the size its revision records`,
    );
  }
  // Only a whole read can be compared with the recorded SHA-256. A cut
  // read has just a prefix, so it keeps the length checks above.
  const truncated = handle.totalSize > buf.length;
  if (!truncated && createHash("sha256").update(buf).digest("hex") !== resolved.sha256) {
    throw new ArtifactContentRefusal(
      "damaged",
      `artifact_content_read: the stored file of representation ${revisionId} of ${request.artifactId} ` +
        `does not match its recorded SHA-256`,
    );
  }
  // A whole read of bytes that are not UTF-8 is refused as not text
  // (cinatra#7126): the context step, a bound revision's text and the current
  // decided revision hand it on as the item itself. The content read and a cut
  // read keep the replacement character.
  if (!input.allowReplacementCharacters && !truncated && !isUtf8(buf)) {
    // No mime on this refusal: the form is a text form, the bytes are not.
    throw new ArtifactContentRefusal(
      "not-text",
      `artifact_content_read: the stored file of representation ${revisionId} of ${request.artifactId} ` +
        `is not UTF-8 text`,
    );
  }
  return {
    artifactId: request.artifactId,
    representationRevisionId: revisionId,
    mime: resolved.mime,
    text: buf.toString("utf8"),
    truncated,
    bytesRead: buf.length,
    totalBytes: handle.totalSize,
  };
}

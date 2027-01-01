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

import { createHash } from "node:crypto";

import type { ActorContext } from "@/lib/authz/actor-context";
import { getArtifact } from "./artifact-service";
import { baseMime, isJsonDocumentMime } from "./artifact-content-channel";
import { isKeptTextMime } from "./stored-text-mime";

/** "the text of a representation up to a cap" — the cap. */
export const EXTENSION_ARTIFACT_CONTENT_MAX_BYTES = 256 * 1024;

/** Text forms that the store does not keep for a text; a template can declare them. */
const OTHER_TEXT_MIME_RE = /^application\/(?:x-ndjson|yaml|x-yaml)$/;

/**
 * Whether a content read is admitted for this mime: every type that the store
 * keeps for a text (`./stored-text-mime`), the text forms above, and every JSON
 * document form, `application/<x>+json` included (cinatra#6285
 * follow-up). An artifact extension that stores JSON declares such a type, and
 * its agents read it here like `application/json`.
 */
export function isExtensionArtifactTextMime(mime: string): boolean {
  const base = baseMime(mime);
  return isKeptTextMime(base) || OTHER_TEXT_MIME_RE.test(base) || isJsonDocumentMime(base);
}

export class ArtifactContentRefusal extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "ArtifactContentRefusal";
    this.reason = reason;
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

/** Takes a stored file piece by piece. `whole`, asked once after the last piece, says whether it is the
 *  recorded revision: its recorded size and, where one is recorded, its hash. */
export function compareWithRecorded(recorded: { sizeBytes: number; sha256?: string }) {
  const hash = createHash("sha256");
  let size = 0;
  return {
    add(bytes: Uint8Array): void {
      size += bytes.length;
      hash.update(bytes);
    },
    whole: (): boolean =>
      size === recorded.sizeBytes && (!recorded.sha256 || hash.digest("hex") === recorded.sha256),
  };
}

/** Whether these bytes are the whole recorded revision. */
export function isWholeAsRecorded(bytes: Uint8Array, recorded: { sizeBytes: number; sha256?: string }): boolean {
  const file = compareWithRecorded(recorded);
  file.add(bytes);
  return file.whole();
}

/** Exactly the text that these bytes hold, a byte order mark included, or null
 *  when they are not valid UTF-8. No byte is ever replaced. */
export function exactUtf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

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
  /** Saves a second `getArtifact` when the caller already read the row. */
  knownLatestRevisionId?: string | null;
  /** Refuse unless the bytes read are the whole recorded revision (its recorded size and, where recorded, its hash)
   *  and are valid UTF-8, so the text is exactly what the revision holds. */
  wholeAsRecorded?: boolean;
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
  let text: string;
  if (request.wholeAsRecorded) {
    if (!isWholeAsRecorded(buf, resolved)) {
      throw new ArtifactContentRefusal(
        "not-as-recorded",
        `artifact_content_read: the bytes read of representation ${revisionId} are not the whole recorded revision`,
      );
    }
    const exact = exactUtf8Text(buf);
    if (exact === null) {
      throw new ArtifactContentRefusal(
        "not-utf8",
        `artifact_content_read: representation ${revisionId} is not valid UTF-8`,
      );
    }
    text = exact;
  } else {
    text = buf.toString("utf8");
  }
  return {
    artifactId: request.artifactId,
    representationRevisionId: revisionId,
    mime: resolved.mime,
    text,
    truncated: handle.totalSize > buf.length,
    bytesRead: buf.length,
    totalBytes: handle.totalSize,
  };
}

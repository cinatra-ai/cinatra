import "server-only";

// ---------------------------------------------------------------------------
// THE RECORD ADDRESS OF ONE REVIEWED ITEM (cinatra#3092).
//
// An item's type may name the ONE field of its JSON content that holds the
// address of the item's own record (`x-cinatra-record-address` on the claim, see
// `@cinatra-ai/objects/claims`). This reads that field from ONE pinned revision,
// never the newest one, and nothing else of the content. Core names no field and
// no type here.
//
// It authorizes nothing: the caller has already read the artifact under the
// reader's own access and passes the trusted organization. The revision and the
// text are read by the content channel's own readers, under its text cap: a
// document over the cap names no address. Every failure is null, never a throw.
// ---------------------------------------------------------------------------

import { readableAddressHref, valueAtRecordAddressPath } from "@cinatra-ai/objects/claims";
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { ARTIFACT_CONTENT_CHANNEL_CAPS } from "@cinatra-ai/sdk-extensions/artifact-content-channel";

import { isJsonDocumentMime, type ArtifactContentChannelPorts } from "@/lib/artifacts/artifact-content-channel";
import { createPinnedSubstanceReader } from "@/lib/artifacts/artifact-content-substance-reader";
import { resolveArtifactVersionForServe, type ServeResolution } from "@/lib/artifacts/artifact-read";

type PinnedRevision = {
  orgId: string;
  artifactId: string;
  representationRevisionId: string;
  /** False only for the settled reading, as for the preview beside it. */
  liveOnly: boolean;
};

export type DeclaredRecordAddressDeps = {
  resolveRevision(input: PinnedRevision): Pick<ServeResolution, "mime" | "sizeBytes"> | null;
  readerFor(input: { liveOnly: boolean }): ArtifactContentChannelPorts;
};

const defaultDeps: DeclaredRecordAddressDeps = {
  resolveRevision: resolveArtifactVersionForServe,
  readerFor: createPinnedSubstanceReader,
};

export async function readDeclaredRecordAddress(
  input: PinnedRevision & { objectType: string },
  deps: DeclaredRecordAddressDeps = defaultDeps,
): Promise<string | null> {
  const { objectType, ...pinned } = input;
  try {
    const path = objectTypeRegistry.resolve(objectType)?.recordAddressPath;
    if (path === undefined) return null;
    const cap = ARTIFACT_CONTENT_CHANNEL_CAPS.text;
    const revision = deps.resolveRevision(pinned);
    if (!revision || !isJsonDocumentMime(revision.mime) || revision.sizeBytes > cap) return null;
    const read = await deps.readerFor({ liveOnly: pinned.liveOnly }).readPinnedSubstance({
      orgId: pinned.orgId,
      artifactId: pinned.artifactId,
      representationRevisionId: pinned.representationRevisionId,
      contentClass: "text",
    });
    // The size above is what the row recorded; this is what the store held.
    if (read?.class !== "text" || Buffer.byteLength(read.text, "utf8") > cap) return null;
    return readableAddressHref(valueAtRecordAddressPath(JSON.parse(read.text), path));
  } catch {
    return null;
  }
}

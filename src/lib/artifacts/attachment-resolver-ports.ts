import type {
  AttachmentResolverPorts,
  LlmAttachmentRef,
} from "@cinatra-ai/llm";
import { uploadFile } from "@cinatra-ai/llm";
// The attachment decision module (real in tests, no mock) — the same
// mime → file-name extension helpers the matcher uses (cinatra#1891
// DEFECT-3 boundary defense).
import {
  AttachmentRefusal,
  extensionForIngestibleMime,
  filenameExtensionMatchesMime,
} from "@cinatra-ai/llm/attachment-capability";
import {
  getCachedProviderFile,
  putCachedProviderFile,
} from "@/lib/artifacts/provider-file-cache";
import {
  readArtifactRowForActor,
  resolveArtifactVersionForServe,
} from "@/lib/artifacts/artifact-read";
import { createLocalDiskBlobStore } from "@/lib/artifacts/local-disk-blob-store";
import type { ActorContext } from "@/lib/authz/actor-context";

// Shared app-side attachment resolver ports factory. The orchestration layer
// never imports @/lib; this module supplies the cache + provider-upload +
// cachePut implementations injected as AttachmentResolverPorts.
//
// CRITICAL TENANT-ISOLATION RULE: callers MUST pass an orgId that is
// AUTH-DERIVED for the request (chat: session.activeOrganizationId; bridge:
// run.orgId from the auth-injected x-cinatra-a2a-context-id only — NEVER
// a caller-supplied agent_run_id, NEVER the bridge-token actor’s org).
// Cache reads, blob reads, and cache writes are all scoped to that orgId
// so a hijacked credential cannot pivot to another tenant’s artifacts.

//
// THE RIGHTS ARE THOSE OF THE PERSON OF THE TURN, AT EACH FILE. A reference is
// what a caller names, so before a file is taken from the cache and before it is
// uploaded, the person is read anew and must be able to read the artifact, by
// the decision of the artifact page, and the revision must be one of that
// artifact.

const blobStore = createLocalDiskBlobStore();

/** What the model is told of a failure that is no refusal. The failure itself goes to the server's log. */
const NOT_OPENED = "the file could not be opened";

/** For whom the files are opened: the person with the rights of this moment,
 *  asked for before every file. A caller that works for no person says why; the
 *  revision and the organization are checked for it all the same. */
export type AttachmentReader =
  | { currentActor: () => Promise<ActorContext | undefined> }
  | { withoutPerson: string };

/** Those of the named files that the person of the turn can read, with the title each one is stored with.
 *  A file whose reading fails is left out, and so is every file when the person cannot be read. */
export async function readableAttachedFiles(input: {
  orgId: string;
  currentActor: () => Promise<ActorContext | undefined>;
  artifactIds: readonly string[];
}): Promise<{ artifactId: string; title: string }[]> {
  const failed = (error: unknown) => void console.error("[attachments] naming the files of a turn failed", error);
  const actor = input.artifactIds.length > 0 ? await input.currentActor().catch(failed) : undefined;
  if (!actor) return [];
  return input.artifactIds.flatMap((artifactId) => {
    try {
      const row = readArtifactRowForActor({ artifactId, orgId: input.orgId, actor });
      const title = (row?.data as { title?: unknown } | null | undefined)?.title;
      return row ? [{ artifactId, title: typeof title === "string" ? title : "" }] : [];
    } catch (error) {
      failed(error);
      return [];
    }
  });
}

export function buildAttachmentResolverPorts(input: {
  orgId: string;
  reader: AttachmentReader;
}): AttachmentResolverPorts {
  const { orgId, reader } = input;

  const mayRead = async (ref: LlmAttachmentRef): Promise<boolean> => {
    if ("withoutPerson" in reader) return reader.withoutPerson.trim() !== "";
    // Without a person nothing is read: the row read takes a missing actor for
    // a trusted caller.
    const actor = await reader.currentActor();
    return !!actor && readArtifactRowForActor({ artifactId: ref.artifactId, orgId, actor }) !== null;
  };
  /** The named version, or null when it may not be read or is not there. */
  const versionFor = async (ref: LlmAttachmentRef) =>
    (await mayRead(ref))
      ? resolveArtifactVersionForServe({
          orgId,
          artifactId: ref.artifactId,
          representationRevisionId: ref.representationRevisionId,
          liveOnly: true,
        })
      : null;

  const upload: AttachmentResolverPorts["providerUpload"] = async (ref, provider, capability) => {
    // 1) Resolve the artifact version (AUTHORITATIVE blob_id, mime, size).
    // resolveArtifactVersionForServe enforces org_id scope; a wrong orgId
    // returns null.
    //
    // The bridge path passes `liveOnly: true` so a tombstoned-but-pinned
    // representation is NOT resolvable through the LLM bridge. The deleted-
    // allowed pin override is route-only (gated by the route's
    // actor-visibility check). A file the person may not read answers like one
    // that is not there.
    const resolved = await versionFor(ref);
    if (!resolved) {
      throw new AttachmentRefusal(
        `artifact version not resolvable for upload: ${ref.artifactId}/${ref.representationRevisionId} (orgId scope)`,
      );
    }
    // 2) Enforce the AUTHORITATIVE maxBytes BEFORE opening the blob
    // (caller-supplied ref.size is decorative and not trusted on its own).
    // capability.maxBytes is per provider (the limit its adapter states).
    if (resolved.sizeBytes > capability.maxBytes) {
      throw new AttachmentRefusal(
        `artifact ${resolved.sizeBytes} bytes exceeds the ${capability.maxBytes}-byte limit for ${provider}`,
      );
    }
    // 3) The AUTHORITATIVE (server-sniffed) mime at the blob layer must
    // agree with the ref's claimed mime; otherwise the upload is rejected
    // so a tampered ref cannot inject content under a forged mime
    // classification.
    if (resolved.mime !== ref.mime) {
      throw new AttachmentRefusal(
        `artifact mime mismatch: ref says ${ref.mime} but blob says ${resolved.mime}`,
      );
    }
    // 4) Read the blob bytes with a STREAMING byte counter so a runaway
    // stream (theoretically impossible given step 2) still cannot
    // materialize an oversize buffer in memory.
    //
    // Open by the resource-bound storage_key (returned by the semantic
    // serve resolver), not by a scope-derived path. Two artifacts sharing
    // one resource (substance dedupe) both read from the same canonical
    // bytes via this path; the local-disk store enforces an
    // `orgs/<orgId>/` prefix on the storage_key.
    const handle = await blobStore.openByStorageKey({
      orgId,
      storageKey: resolved.storageKey,
    });
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of handle.stream) {
      total += chunk.byteLength;
      if (total > capability.maxBytes) {
        throw new AttachmentRefusal(
          `artifact stream exceeded the ${capability.maxBytes}-byte cap mid-read`,
        );
      }
      chunks.push(Buffer.from(chunk));
    }
    const content = Buffer.concat(chunks);
    // 5) Upload with the AUTHORITATIVE mime (NOT ref.mime — already
    // proven equal above, but using `resolved.mime` makes the data flow
    // explicit and survives future relaxations).
    //
    // cinatra#1891 DEFECT-3 boundary defense: a provider may derive the file
    // FORMAT from the filename's TRAILING extension — an extensionless name is rejected, and an extension for a
    // DIFFERENT mime makes the file parsed under the wrong format (a `.pdf`
    // name on text/markdown bytes → PDF parsing of markdown). The caller
    // SHOULD pass a well-formed `ref.filename`, but the fallbacks
    // (`ref.title`, `ref.artifactId`) can be extensionless and a caller may
    // pass a filename whose extension disagrees with the AUTHORITATIVE mime.
    // When the authoritative mime IS ingestible yet the chosen name's
    // extension does not MATCH it, append the mime-derived extension so the
    // trailing extension always matches the bytes. Mimes the extension table
    // does not know are left untouched (the attachment decision, by the
    // rules the provider's adapter states, already gates what is uploaded).
    const baseFilename = ref.filename ?? ref.title ?? ref.artifactId;
    const mimeExt = extensionForIngestibleMime(resolved.mime);
    const uploadFilename =
      mimeExt && !filenameExtensionMatchesMime(baseFilename, resolved.mime)
        ? `${baseFilename}${mimeExt}`
        : baseFilename;
    const fileRef = await uploadFile({
      provider,
      content,
      filename: uploadFilename,
      mimeType: resolved.mime,
    });
    // Return the AUTHORITATIVE metadata so the resolver can store it in
    // cache and validate future hits — never round-trip ref.mime / ref.size
    // through the cache.
    return {
      providerFileId: fileRef.id,
      mime: resolved.mime,
      sizeBytes: resolved.sizeBytes,
    };
  };

  /** Every failure of `open` refuses the file. */
  const orRefuse = async <T>(ref: LlmAttachmentRef, open: () => Promise<T>): Promise<T> => {
    try {
      return await open();
    } catch (error) {
      if (error instanceof AttachmentRefusal) throw error;
      console.error(`[attachments] opening ${ref.artifactId}/${ref.representationRevisionId} failed`, error);
      throw new AttachmentRefusal(NOT_OPENED);
    }
  };

  return {
    cacheGet: async (ref: LlmAttachmentRef, provider) => {
      // A reading of the rights that fails refuses the file. Only the look into
      // the cache may fail as a miss.
      if (!(await orRefuse(ref, () => versionFor(ref)))) return null;
      const hit = getCachedProviderFile({
        orgId,
        artifactId: ref.artifactId,
        representationRevisionId: ref.representationRevisionId,
        digest: ref.digest,
        provider,
      });
      // Surface the stored AUTHORITATIVE mime + sizeBytes so the resolver
      // can re-validate cache hits against the current capability cap and
      // the ref's claimed mime.
      return hit
        ? {
            providerFileId: hit.providerFileId,
            mime: hit.mime,
            sizeBytes: hit.sizeBytes,
          }
        : null;
    },

    providerUpload: (ref, provider, capability) => orRefuse(ref, () => upload(ref, provider, capability)),

    cachePut: (ref, provider, value) => {
      // Write the AUTHORITATIVE mime + sizeBytes the resolver gives us (from
      // the upload return), NOT ref.mime/ref.size which are caller-controlled
      // and could poison the cache.
      putCachedProviderFile(
        {
          orgId,
          artifactId: ref.artifactId,
          representationRevisionId: ref.representationRevisionId,
          digest: ref.digest,
          provider,
        },
        {
          providerFileId: value.providerFileId,
          mime: value.mime,
          sizeBytes: value.sizeBytes,
          ttlMs: value.ttlMs,
        },
      );
    },
  };
}

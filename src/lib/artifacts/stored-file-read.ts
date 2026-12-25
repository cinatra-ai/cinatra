import "server-only";

// THE BYTES OF ONE STORED BINARY FILE, FOR A CONNECTOR'S TOOL (cinatra#4893).
//
// `ctx.mcp.readStoredFile` answers from here. A tool that has to hand a file to
// an outside system takes a REFERENCE from the model, and the host gives the
// tool the bytes, so the model never carries them.
//
// WHO IS JUDGED. The run, not the connector: the run comes from the verified
// request frame only (a signed agent-run token, or a server-side seam that
// proved the run), never from an argument. The read then takes the checks every
// artifact read of a flow takes: the run's organisation, the actor of the run
// with the run's own scope ceiling, and the artifact types the run's package
// declares as dependencies at its pinned version. Outside a run there is
// nothing to judge by and the read is refused.
//
// WHAT IS HANDED OVER. A whole file or a refusal, never a cut one: the caller
// names the exact media types it takes and its byte limit, the host's own
// maximum applies on top, and a text form is refused because text has its own
// read. Every read, allowed or refused after the run is known, is audited with
// the run's package and the reading connector.

import type {
  HostStoredFile,
  HostStoredFileRefusalCode,
  HostStoredFileRequest,
} from "@cinatra-ai/sdk-extensions";
import {
  ArtifactAdmissionRefusal,
  resolveArtifactDependencyAdmission,
} from "./extension-artifact-admission";
import { extensionArtifactGet, type ExtensionArtifactReadContext } from "./extension-artifact-reads";
import { ArtifactContentRefusal, isExtensionArtifactTextMime } from "./artifact-representation-text";

/** The most bytes one stored-file read hands over, whatever limit the caller names. */
export const STORED_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** One exact media type, `type/subtype`: no wildcard and no parameter. */
const EXACT_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** The media type without its parameters, in lower case. */
const bareMime = (mime: string): string => (mime.split(";")[0] ?? "").trim().toLowerCase();

/** A refused stored-file read: one readable sentence and one stable code. */
export class StoredFileRefusal extends Error {
  constructor(
    readonly code: HostStoredFileRefusalCode,
    why: string,
  ) {
    super(`The stored file cannot be read: ${why}`);
    this.name = "StoredFileRefusal";
  }
}

/** The connector whose tool reads the file; it is recorded and never judged by. */
export type StoredFileReader = { packageName: string; version: string | null };

type CheckedRequest = {
  artifactId: string;
  representationRevisionId?: string;
  mimeTypes: string[];
  maxBytes: number;
};

/** The request as plain checked values. An extension's code is not type-checked at run time. */
function checkedRequest(input: HostStoredFileRequest): CheckedRequest {
  const raw = (input ?? {}) as Partial<Record<keyof HostStoredFileRequest, unknown>>;
  const { artifactId, representationRevisionId, mimeTypes, maxBytes } = raw;
  if (typeof artifactId !== "string" || artifactId.trim() === "") {
    throw new StoredFileRefusal("invalid-request", "the reference names no item.");
  }
  if (
    representationRevisionId !== undefined &&
    (typeof representationRevisionId !== "string" || representationRevisionId.trim() === "")
  ) {
    throw new StoredFileRefusal("invalid-request", "the reference names an empty version.");
  }
  if (
    !Array.isArray(mimeTypes) ||
    mimeTypes.length === 0 ||
    !mimeTypes.every((m) => typeof m === "string" && EXACT_MIME_RE.test(m.toLowerCase()))
  ) {
    throw new StoredFileRefusal("invalid-request", "the tool must name the exact file types it takes.");
  }
  if (typeof maxBytes !== "number" || !Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new StoredFileRefusal("invalid-request", "the tool must name its size limit in bytes.");
  }
  return {
    artifactId,
    ...(representationRevisionId !== undefined ? { representationRevisionId } : {}),
    mimeTypes: (mimeTypes as string[]).map((m) => m.toLowerCase()),
    maxBytes: Math.min(maxBytes, STORED_FILE_MAX_BYTES),
  };
}

/**
 * What the caller of a refused read is told. An item that does not exist, one of
 * another organisation and one the run's actor may not read share one answer, so
 * the answer tells nobody that a foreign item exists. A failure that is no
 * refusal gets one fixed sentence, never its own text.
 */
function statedRefusal(e: unknown): StoredFileRefusal {
  if (e instanceof StoredFileRefusal) return e;
  if (e instanceof ArtifactAdmissionRefusal) {
    return new StoredFileRefusal(
      "type-not-declared",
      `the agent of this run does not declare items of the type ${e.objectType}.`,
    );
  }
  if (e instanceof ArtifactContentRefusal && e.reason === "not-found") {
    return new StoredFileRefusal("not-found", "there is no such item that this run may read.");
  }
  return new StoredFileRefusal("read-failed", "the read failed.");
}

/**
 * The admitted read: the row (organisation, actor, declared type), then the
 * live version, its type, its size, and only then its bytes.
 */
export async function extensionStoredFileRead(
  ctx: ExtensionArtifactReadContext & { reader: StoredFileReader },
  input: HostStoredFileRequest,
): Promise<HostStoredFile> {
  const audit =
    ctx.audit ??
    (async (event: Record<string, unknown>) => {
      const { logAuditEvent } = await import("@/lib/authz/audit");
      await logAuditEvent(event as Parameters<typeof logAuditEvent>[0]);
    });
  let artifactId: string | undefined;
  const record = (decision: "allowed" | "denied", facts: Record<string, unknown>) =>
    audit({
      organizationId: ctx.orgId,
      actorPrincipalId: ctx.actorPrincipalId ?? undefined,
      actorPrincipalType: "a2a",
      authSource: "agent",
      resourceType: "artifact",
      operation: "stored_file_read",
      runId: ctx.runId,
      ...(artifactId !== undefined ? { resourceId: artifactId } : {}),
      decision,
      metadata: {
        extension: ctx.admission.packageName,
        extensionVersion: ctx.admission.packageVersion,
        admittedPackages: ctx.admission.admittedPackages,
        declarationDigest: ctx.admission.declarationDigest,
        reader: ctx.reader.packageName,
        readerVersion: ctx.reader.version,
        ...facts,
      },
    }).catch(() => {});

  try {
    const request = checkedRequest(input);
    artifactId = request.artifactId;
    // The same admitted row read the other artifact reads go through; this read
    // writes its own audit event.
    const artifact = await extensionArtifactGet({ ...ctx, audit: async () => {} }, { artifactId });
    const revisionId = request.representationRevisionId ?? artifact.latestRepresentationRevisionId;
    if (!revisionId) throw new StoredFileRefusal("no-file", "the item holds no file.");
    const { resolveArtifactVersionForServe } = await import("./artifact-read");
    const resolved = resolveArtifactVersionForServe({
      orgId: ctx.orgId,
      artifactId,
      representationRevisionId: revisionId,
      liveOnly: true,
    });
    if (!resolved) {
      throw new StoredFileRefusal("no-file", "the named version of the item holds no file.");
    }
    const mimeType = bareMime(resolved.mime);
    if (isExtensionArtifactTextMime(mimeType)) {
      throw new StoredFileRefusal("not-binary", `its type is ${mimeType}, which is text and not a binary file.`);
    }
    if (!request.mimeTypes.includes(mimeType)) {
      throw new StoredFileRefusal(
        "type-not-accepted",
        `its type is ${mimeType}, and the tool takes ${request.mimeTypes.join(", ")}.`,
      );
    }
    const refuseOver = (size: number) => {
      if (size > request.maxBytes) {
        throw new StoredFileRefusal(
          "too-large",
          `it is ${size} bytes large, and the limit is ${request.maxBytes} bytes.`,
        );
      }
    };
    refuseOver(Number(resolved.sizeBytes));

    const { createLocalDiskBlobStore } = await import("./local-disk-blob-store");
    // One byte past the limit at most, so a recorded size that is wrong is found
    // without reading the whole file.
    const handle = await createLocalDiskBlobStore().openRangeByStorageKey({
      orgId: ctx.orgId,
      storageKey: resolved.storageKey,
      start: 0,
      end: request.maxBytes,
    });
    const chunks: Uint8Array[] = [];
    for await (const chunk of handle.stream) chunks.push(chunk);
    refuseOver(handle.totalSize);
    const bytes = new Uint8Array(Buffer.concat(chunks));
    if (bytes.byteLength === 0) throw new StoredFileRefusal("no-file", "the file is empty.");
    if (bytes.byteLength !== handle.totalSize) throw new Error("the stored file was read incompletely");
    await record("allowed", {
      objectType: artifact.objectType,
      representationRevisionId: revisionId,
      mimeType,
      bytesRead: bytes.byteLength,
    });
    return {
      artifactId,
      representationRevisionId: revisionId,
      mimeType,
      sizeBytes: bytes.byteLength,
      bytes,
    };
  } catch (e) {
    const stated = statedRefusal(e);
    await record("denied", { reason: stated.code });
    throw stated;
  }
}

/**
 * The run of the current call, from the two verified channels only: the signed
 * agent-run token's claim, and the run id a server-side seam proved. The plain
 * `runId` of the frame is not read. Two channels that disagree name no run.
 */
async function verifiedRunOfCall(): Promise<string | null> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const frame = mcpRequestContextStorage.getStore();
  const signed = frame?.delegatedActor?.delegation === "agent_run" ? frame.delegatedActor.runId : undefined;
  const seam = frame?.verifiedRunScopeId;
  if (signed && seam && signed !== seam) return null;
  return signed || seam || null;
}

/** The run's own read context: its package's admission, its organisation and its actor under its scope ceiling. */
async function readContextOfRun(runId: string): Promise<ExtensionArtifactReadContext> {
  const [{ readAgentRunById }, { resolveRunExtensionContext }, { buildActorContextFromRun }] = await Promise.all([
    import("@cinatra-ai/agents/store"),
    import("@/lib/extension-run-package"),
    import("@/lib/authz/build-actor-context-from-run"),
  ]);
  const run = await readAgentRunById(runId);
  const extension = run
    ? await resolveRunExtensionContext({ templateId: run.templateId, packageVersion: run.packageVersion ?? null })
    : null;
  if (!run || !extension) {
    throw new StoredFileRefusal("no-run", "the agent of this run could not be identified.");
  }
  const actor = await buildActorContextFromRun({ id: run.id, runBy: run.runBy, orgId: run.orgId });
  // The run's scope ceiling narrows the actor, as on the run's other tool calls.
  if (run.oboCeiling) actor.oboCeiling = run.oboCeiling;
  return {
    admission: resolveArtifactDependencyAdmission({ ...extension, orgId: run.orgId }),
    orgId: run.orgId,
    runId: run.id,
    actor,
    actorPrincipalId: run.runBy,
  };
}

/** `ctx.mcp.readStoredFile` for one connector: the run of the call, then the admitted read. */
export async function readStoredFileForCall(
  reader: StoredFileReader,
  request: HostStoredFileRequest,
): Promise<HostStoredFile> {
  const runId = await verifiedRunOfCall();
  if (runId === null) {
    throw new StoredFileRefusal("no-run", "a file is handed to a tool only during an agent run.");
  }
  let ctx: ExtensionArtifactReadContext;
  try {
    ctx = await readContextOfRun(runId);
  } catch (e) {
    throw statedRefusal(e);
  }
  return extensionStoredFileRead({ ...ctx, reader }, request);
}

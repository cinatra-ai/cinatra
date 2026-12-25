import "server-only";

import { createHash } from "node:crypto";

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
// WHAT IS HANDED OVER. The recorded file, whole, or a refusal: the caller names
// the exact media types it takes and its byte limit, the host's own maximum
// applies on top, a text form is refused because text has its own read, and
// bytes that are not the recorded file are refused. Every read of a known run,
// allowed or refused, is audited with the reading connector and, once known,
// the run's package. The allowed record is written before the bytes are handed
// over; a read that cannot be recorded hands nothing over.
//
// THE REQUEST belongs to the extension, which can change its object at any time.
// It is read once, at the call, and only that copy is judged, recorded and used.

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

/** The fields of a request as they were at the call, each read once. */
type RequestFields = Partial<Record<keyof HostStoredFileRequest, unknown>>;

/** The request of the call: the item it names, and the checked request or its refusal. */
type TakenRequest = { namedId?: string; checked: CheckedRequest | StoredFileRefusal };

/** Read the caller's request once, before anything is waited for. Never throws. */
function takeRequest(input: HostStoredFileRequest): TakenRequest {
  let fields: RequestFields;
  try {
    const { artifactId, representationRevisionId, mimeTypes, maxBytes } = (input ?? {}) as RequestFields;
    fields = { artifactId, representationRevisionId, maxBytes, mimeTypes: Array.isArray(mimeTypes) ? [...mimeTypes] : null };
  } catch {
    return { checked: new StoredFileRefusal("invalid-request", "the request could not be read.") };
  }
  const { artifactId } = fields;
  const named = typeof artifactId === "string" && artifactId.trim() !== "" ? { namedId: artifactId } : {};
  try {
    return { ...named, checked: checkedRequest(fields) };
  } catch (e) {
    return { ...named, checked: statedRefusal(e) };
  }
}

/** The request as plain checked values. An extension's code is not type-checked at run time. */
function checkedRequest(fields: RequestFields): CheckedRequest {
  const { artifactId, representationRevisionId, mimeTypes, maxBytes } = fields;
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

/** What is known of the run a read is judged by; a refusal is recorded with whatever is known by then. */
type KnownRun = {
  runId: string;
  orgId?: string;
  actorPrincipalId?: string;
  admission?: ExtensionArtifactReadContext["admission"];
};

/**
 * THE ONE EXIT of a read whose run is known: it records the read, allowed or
 * refused, and states a refusal. The strict writer: it drops no repeated
 * refusal, and it reports a record that could not be written. Without the
 * record of an allowed read nothing is handed over; a refusal stays the refusal.
 */
async function recordedRead(
  known: KnownRun,
  reader: StoredFileReader,
  namedId: string | undefined,
  audit: ExtensionArtifactReadContext["audit"],
  read: () => Promise<{ file: HostStoredFile; objectType: string }>,
): Promise<HostStoredFile> {
  const write =
    audit ??
    (async (event: Record<string, unknown>) => {
      const { logAuditEventStrict } = await import("@/lib/authz/audit");
      await logAuditEventStrict(event as Parameters<typeof logAuditEventStrict>[0]);
    });
  const record = (decision: "allowed" | "denied", facts: Record<string, unknown>) =>
    write({
      organizationId: known.orgId,
      actorPrincipalId: known.actorPrincipalId,
      actorPrincipalType: "a2a",
      authSource: "agent",
      resourceType: "artifact",
      operation: "stored_file_read",
      runId: known.runId,
      ...(namedId !== undefined ? { resourceId: namedId } : {}),
      decision,
      metadata: {
        ...(known.admission
          ? {
              extension: known.admission.packageName,
              extensionVersion: known.admission.packageVersion,
              admittedPackages: known.admission.admittedPackages,
              declarationDigest: known.admission.declarationDigest,
            }
          : {}),
        reader: reader.packageName,
        readerVersion: reader.version,
        ...facts,
      },
    });
  try {
    const { file, objectType } = await read();
    await record("allowed", {
      objectType,
      representationRevisionId: file.representationRevisionId,
      mimeType: file.mimeType,
      bytesRead: file.sizeBytes,
    }).catch(() => {
      throw new StoredFileRefusal("not-recorded", "the read could not be recorded.");
    });
    return file;
  } catch (e) {
    const stated = statedRefusal(e);
    await record("denied", { reason: stated.code }).catch(() => {
      console.warn(`[stored-file-read] a refusal in run ${known.runId} could not be recorded: ${stated.code}`);
    });
    throw stated;
  }
}

/**
 * The admitted read: the row (organisation, actor, declared type), then the
 * live version, its type, its size, and only then its bytes, which must be the
 * recorded file: its size and its digest. The row and the version are read again
 * behind the bytes, so an access or a version that ended meanwhile hands nothing
 * over.
 */
async function admittedRead(
  ctx: ExtensionArtifactReadContext,
  request: CheckedRequest,
): Promise<{ file: HostStoredFile; objectType: string }> {
  const { artifactId } = request;
  const { resolveArtifactVersionForServe } = await import("./artifact-read");
  const admittedVersion = async (named: string | undefined) => {
    // The same admitted row read the other artifact reads go through; this read
    // writes its own audit event.
    const { objectType, latestRepresentationRevisionId } = await extensionArtifactGet(
      { ...ctx, audit: async () => {} },
      { artifactId },
    );
    const revisionId = named ?? latestRepresentationRevisionId;
    if (!revisionId) throw new StoredFileRefusal("no-file", "the item holds no file.");
    const resolved = resolveArtifactVersionForServe({
      orgId: ctx.orgId,
      artifactId,
      representationRevisionId: revisionId,
      liveOnly: true,
    });
    if (!resolved) throw new StoredFileRefusal("no-file", "the named version of the item holds no file.");
    return { objectType, revisionId, resolved };
  };
  const { revisionId, resolved } = await admittedVersion(request.representationRevisionId);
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
  const { sizeBytes, sha256 } = resolved;
  if (sizeBytes > request.maxBytes) {
    throw new StoredFileRefusal(
      "too-large",
      `it is ${sizeBytes} bytes large, and the limit is ${request.maxBytes} bytes.`,
    );
  }
  if (!(sizeBytes > 0)) throw new StoredFileRefusal("no-file", "the file is empty.");

  const { createLocalDiskBlobStore } = await import("./local-disk-blob-store");
  // The recorded size bounds the read, so a file that grew on the disk is not
  // read past it.
  const handle = await createLocalDiskBlobStore().openRangeByStorageKey({
    orgId: ctx.orgId,
    storageKey: resolved.storageKey,
    start: 0,
    end: sizeBytes - 1,
  });
  const chunks: Uint8Array[] = [];
  for await (const chunk of handle.stream) chunks.push(chunk);
  const bytes = new Uint8Array(Buffer.concat(chunks));
  const now = await admittedVersion(revisionId);
  if (
    now.resolved.storageKey !== resolved.storageKey ||
    handle.totalSize !== sizeBytes ||
    bytes.byteLength !== sizeBytes ||
    (sha256 !== undefined && createHash("sha256").update(bytes).digest("hex") !== sha256)
  ) {
    throw new StoredFileRefusal("damaged", "its stored bytes are not the recorded file.");
  }
  return {
    file: { artifactId, representationRevisionId: revisionId, mimeType, sizeBytes, bytes },
    objectType: now.objectType,
  };
}

/** The stored-file read under a context that is already resolved. */
export function extensionStoredFileRead(
  ctx: ExtensionArtifactReadContext & { reader: StoredFileReader },
  request: HostStoredFileRequest,
): Promise<HostStoredFile> {
  const { namedId, checked } = takeRequest(request);
  const { reader, ...own } = ctx;
  const { runId, orgId, admission } = own;
  const known = { runId, orgId, admission, actorPrincipalId: own.actorPrincipalId ?? undefined };
  return recordedRead(known, { ...reader }, namedId, own.audit, async () => {
    if (checked instanceof StoredFileRefusal) throw checked;
    return admittedRead(own, checked);
  });
}

/**
 * The run of the current call, from the two verified channels only: the signed
 * agent-run token's claim, and the run id a server-side seam proved. The plain
 * `runId` of the frame is not read. Two channels that disagree name no run.
 */
async function verifiedRunOfCall(): Promise<string | null> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const frame = mcpRequestContextStorage.getStore();
  const caller = frame?.delegatedActor;
  const signed = caller?.delegation === "agent_run" ? caller.runId : undefined;
  const seam = frame?.verifiedRunScopeId;
  if (signed && seam && signed !== seam) return null;
  return signed || seam || null;
}

/** The run's own read context: its package's admission, its organisation and its actor under its scope ceiling. */
async function readContextOfRun(known: KnownRun): Promise<ExtensionArtifactReadContext> {
  const { readAgentRunById } = await import("@cinatra-ai/agents/store");
  const run = await readAgentRunById(known.runId);
  if (!run) throw new StoredFileRefusal("no-run", "the run of this call could not be found.");
  known.orgId = run.orgId;
  known.actorPrincipalId = run.runBy ?? undefined;
  const { resolveRunExtensionContext } = await import("@/lib/extension-run-package");
  const extension = await resolveRunExtensionContext({
    templateId: run.templateId,
    packageVersion: run.packageVersion ?? null,
  });
  if (!extension) throw new StoredFileRefusal("no-run", "the agent of this run could not be identified.");
  const admission = resolveArtifactDependencyAdmission({ ...extension, orgId: run.orgId });
  known.admission = admission;
  const { buildActorContextFromRun } = await import("@/lib/authz/build-actor-context-from-run");
  const actor = await buildActorContextFromRun({ id: run.id, runBy: run.runBy, orgId: run.orgId });
  // The run's scope ceiling narrows the actor, as on the run's other tool calls.
  if (run.oboCeiling) actor.oboCeiling = run.oboCeiling;
  return { admission, orgId: run.orgId, runId: run.id, actor, actorPrincipalId: run.runBy };
}

/** `ctx.mcp.readStoredFile` for one connector: the run of the call, then the admitted read. */
export async function readStoredFileForCall(
  reader: StoredFileReader,
  request: HostStoredFileRequest,
): Promise<HostStoredFile> {
  const { namedId, checked } = takeRequest(request);
  const runId = await verifiedRunOfCall();
  // No run is known here, so there is nothing to record the refusal under.
  if (runId === null) {
    throw new StoredFileRefusal("no-run", "a file is handed to a tool only during an agent run.");
  }
  const known: KnownRun = { runId };
  return recordedRead(known, reader, namedId, undefined, async () => {
    const ctx = await readContextOfRun(known);
    if (checked instanceof StoredFileRefusal) throw checked;
    return admittedRead(ctx, checked);
  });
}

import "server-only";

// THE THREE ARTIFACT READS A FLOW MAY MAKE (cinatra#3031, epic #3023 W7; plan
// (C) enabler 0.26).
//
// "the passthrough admits the list, the get and a new content read — the text
// of a representation up to a cap — only for types the calling extension
// declares as artifact dependencies … bound to the organisation of the run,
// size-capped and audited; the listing gains a filter by type and a cursor in
// place of its flat cap."
//
// Least privilege, spelled out:
//   * the TYPE SET is the admission's, not the caller's — a request may narrow
//     it and can never widen it;
//   * the ORGANISATION is the run's, never the request's;
//   * the CONTENT READ is capped in bytes and refuses a form that is not text,
//     because "the text of a representation" is what was admitted, not a
//     download road;
//   * every read — allowed and refused alike — is audited WITH THE CALLING
//     EXTENSION (§8.7).
//
// Nothing here re-implements the listing or the fetch: they are the same
// `listArtifactsPage` / `getArtifact` / `resolveArtifactVersionForServe` the
// product already serves, called with an admitted type set.
//
// The whole bytes of a stored BINARY file go to a connector's tool only, by the
// separate read at the end of this file (cinatra#4893). No flow call reaches it.

import { createHash } from "node:crypto";
import type { ActorContext } from "@/lib/authz/actor-context";
import {
  ArtifactAdmissionRefusal,
  admitsArtifactType,
  admittedArtifactTypes,
  resolveArtifactDependencyAdmission,
  type ArtifactDependencyAdmission,
} from "./extension-artifact-admission";
import {
  ARTIFACT_PAGE_DEFAULT_LIMIT,
  ARTIFACT_PAGE_MAX_LIMIT,
  getArtifact,
  listArtifactsPage,
  registeredArtifactTypeIds,
  type ArtifactPage,
  type ArtifactSummary,
} from "./artifact-service";
import { withAttribution, type ExtensionToolAttribution } from "@/lib/extension-tool-attribution";

// The capped text reader, its cap, its text forms and its refusal live in
// `./artifact-representation-text` (cinatra#4860: the run call's bound fill
// reads a pinned revision's text through the same reader without importing this
// module). Re-exported here unchanged.
import {
  ArtifactContentRefusal,
  EXTENSION_ARTIFACT_CONTENT_MAX_BYTES,
  isExtensionArtifactTextMime,
  readArtifactRepresentationText,
  type ExtensionArtifactContent,
} from "./artifact-representation-text";
export {
  ArtifactContentRefusal,
  EXTENSION_ARTIFACT_CONTENT_MAX_BYTES,
  EXTENSION_ARTIFACT_TEXT_MIME_RE,
  readArtifactRepresentationText,
  type ExtensionArtifactContent,
} from "./artifact-representation-text";

type AuditFn = (event: Record<string, unknown>) => Promise<void>;

async function defaultAudit(event: Record<string, unknown>): Promise<void> {
  const { logAuditEvent } = await import("@/lib/authz/audit");
  await logAuditEvent(event as Parameters<typeof logAuditEvent>[0]);
}

function auditBase(input: {
  admission: ArtifactDependencyAdmission;
  orgId: string;
  runId: string;
  operation: string;
  actorPrincipalId?: string | null;
}) {
  return {
    organizationId: input.orgId,
    actorPrincipalId: input.actorPrincipalId ?? undefined,
    actorPrincipalType: "a2a" as const,
    authSource: "agent" as const,
    resourceType: "artifact",
    operation: input.operation,
    runId: input.runId,
  };
}

function admissionMetadata(admission: ArtifactDependencyAdmission) {
  return {
    extension: admission.packageName,
    extensionVersion: admission.packageVersion,
    admittedPackages: admission.admittedPackages,
    declarationDigest: admission.declarationDigest,
  };
}

export type ExtensionArtifactReadContext = {
  admission: ArtifactDependencyAdmission;
  /** The run's organisation — the only tenant these reads ever touch. */
  orgId: string;
  runId: string;
  actor?: ActorContext;
  actorPrincipalId?: string | null;
  audit?: AuditFn;
  /** Whose code made the read, on the `extension_tool` road (cinatra#4154). */
  attribution?: ExtensionToolAttribution;
};

/**
 * The LIST, admitted per declared dependency, filtered by type and paged by
 * cursor.
 *
 * `types` NARROWS the admitted set. A request naming a type the caller does not
 * declare is refused outright rather than quietly dropped: a flow that believes
 * it listed a type and received an empty page reads that as "there are none",
 * which is a different and wrong answer.
 */
export async function extensionArtifactsList(
  ctx: ExtensionArtifactReadContext,
  request: { types?: readonly string[]; cursor?: string | null; limit?: number } = {},
): Promise<ArtifactPage> {
  const audit = withAttribution(ctx.audit ?? defaultAudit, ctx.attribution);
  const base = auditBase({ ...ctx, operation: "artifacts_list" });
  const admitted = admittedArtifactTypes(ctx.admission, registeredArtifactTypeIds());
  let types = admitted;
  if (request.types !== undefined) {
    for (const t of request.types) {
      if (!admitsArtifactType(ctx.admission, t)) {
        await audit({
          ...base,
          resourceId: t,
          decision: "denied",
          metadata: { ...admissionMetadata(ctx.admission), requestedType: t },
        }).catch(() => {});
        throw new ArtifactAdmissionRefusal(ctx.admission, t);
      }
    }
    types = [...request.types];
  }
  const page = listArtifactsPage({
    orgId: ctx.orgId,
    ...(ctx.actor ? { actor: ctx.actor } : {}),
    types,
    ...(request.cursor ? { cursor: request.cursor } : {}),
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
  });
  await audit({
    ...base,
    decision: "allowed",
    metadata: {
      ...admissionMetadata(ctx.admission),
      types,
      returned: page.artifacts.length,
      paged: page.nextCursor !== null,
    },
  }).catch(() => {});
  return page;
}

/** The most pages one bounded walk of the listing follows (cinatra#5107). */
export const EXTENSION_ARTIFACT_LIST_MAX_PAGES = 10;
/**
 * The most rows one walk answers, whatever page size and page count it asks
 * for: ten pages of the listing's default hundred. A walk answers its rows as
 * one step result the run carries, so the bound is on the answer, not only on
 * the reads.
 */
const walkMaxRows = (): number =>
  EXTENSION_ARTIFACT_LIST_MAX_PAGES * ARTIFACT_PAGE_DEFAULT_LIMIT;

/**
 * A BOUNDED WALK of the listing (cinatra#5107): up to `pages` successive pages,
 * each one the SAME admitted, audited listing a single call makes (the call
 * below), following the cursor each page returns. A flow has no loop, so the
 * walk a pack once kept as host-run code is this one input.
 *
 * It stops on the first of: the listing has no next page, `pages` pages were
 * read, or the row cap is reached. Each page asks for at most the rows the cap
 * still allows, so a page is never cut and the cursor answered is the last
 * page's own: passing it back continues exactly where the walk stopped. A page
 * may come back short (rows the actor may not read are filtered after the scan,
 * and one page takes a bounded number of scans), so the walk ends on a missing
 * cursor and never on a short page. Rows are answered once each, by artifact id.
 */
export async function extensionArtifactsWalk(
  ctx: ExtensionArtifactReadContext,
  request: { types?: readonly string[]; cursor?: string | null; limit?: number; pages: number },
): Promise<ArtifactPage & { pagesRead: number }> {
  const pages = Math.min(Math.max(1, Math.trunc(request.pages)), EXTENSION_ARTIFACT_LIST_MAX_PAGES);
  const pageLimit = Math.min(
    Math.max(1, request.limit ?? ARTIFACT_PAGE_DEFAULT_LIMIT),
    ARTIFACT_PAGE_MAX_LIMIT,
  );
  const seen = new Set<string>();
  const artifacts: ArtifactSummary[] = [];
  let cursor: string | null = request.cursor ? request.cursor : null;
  let pagesRead = 0;
  while (pagesRead < pages) {
    const room = walkMaxRows() - artifacts.length;
    if (room <= 0) break;
    const page = await extensionArtifactsList(ctx, {
      ...(request.types !== undefined ? { types: request.types } : {}),
      ...(cursor ? { cursor } : {}),
      limit: Math.min(pageLimit, room),
    });
    pagesRead += 1;
    for (const artifact of page.artifacts) {
      if (seen.has(artifact.artifactId)) continue;
      seen.add(artifact.artifactId);
      artifacts.push(artifact);
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return { artifacts, nextCursor: cursor, pagesRead };
}

/**
 * The GET, admitted per declared dependency and bound to the run's organisation.
 *
 * `objectType` NAMES THE TYPE THE CALLER EXPECTS. A caller that declares more
 * than one artifact dependency is admitted for each of their types, so a row
 * retyped between its listing and this read (a typed promotion changes the
 * type in place) would still be admitted. A caller that names the type it
 * listed gets a row of that type or a refusal, decided on this one row read,
 * which is also the read that picks the revision a content read serves.
 */
export async function extensionArtifactGet(
  ctx: ExtensionArtifactReadContext,
  request: { artifactId: string; objectType?: string },
): Promise<ArtifactSummary> {
  const audit = withAttribution(ctx.audit ?? defaultAudit, ctx.attribution);
  const base = auditBase({ ...ctx, operation: "artifacts_get" });
  const artifact = getArtifact({
    artifactId: request.artifactId,
    orgId: ctx.orgId,
    ...(ctx.actor ? { actor: ctx.actor } : {}),
  });
  if (!artifact) {
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "denied",
      metadata: { ...admissionMetadata(ctx.admission), reason: "not-found" },
    }).catch(() => {});
    throw new ArtifactContentRefusal(
      "not-found",
      `artifacts_get: ${request.artifactId} is not an artifact this run's organisation can see`,
    );
  }
  if (!admitsArtifactType(ctx.admission, artifact.objectType)) {
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "denied",
      metadata: { ...admissionMetadata(ctx.admission), objectType: artifact.objectType },
    }).catch(() => {});
    throw new ArtifactAdmissionRefusal(ctx.admission, artifact.objectType);
  }
  if (request.objectType !== undefined && artifact.objectType !== request.objectType) {
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "denied",
      metadata: {
        ...admissionMetadata(ctx.admission),
        reason: "type-mismatch",
        objectType: artifact.objectType,
        expectedObjectType: request.objectType,
      },
    }).catch(() => {});
    throw new ArtifactContentRefusal(
      "type-mismatch",
      `artifacts_get: ${request.artifactId} is not an artifact of the type ${request.objectType}`,
    );
  }
  await audit({
    ...base,
    resourceId: request.artifactId,
    decision: "allowed",
    metadata: { ...admissionMetadata(ctx.admission), objectType: artifact.objectType },
  }).catch(() => {});
  return artifact;
}

/** A content read's answer: the text, and the type of the row it was read from. */
export type ExtensionArtifactContentReadResult = ExtensionArtifactContent & {
  /** The object type of the row this read admitted and read the revision of. */
  objectType: string;
};

/**
 * The CONTENT READ: the text of one representation, up to the cap. New in W7 —
 * "nothing returns content" was the whole of the before-state.
 *
 * `objectType`, when named, is checked by the GET below on the same row read
 * that gives the revision this read serves; the answer carries the row's type
 * either way, so a caller can refuse a host that does not check it.
 */
export async function extensionArtifactContentRead(
  ctx: ExtensionArtifactReadContext,
  request: {
    artifactId: string;
    representationRevisionId?: string;
    maxBytes?: number;
    objectType?: string;
  },
): Promise<ExtensionArtifactContentReadResult> {
  const audit = withAttribution(ctx.audit ?? defaultAudit, ctx.attribution);
  const base = auditBase({ ...ctx, operation: "artifact_content_read" });
  // The GET's admission and organisation binding are the same ones this read
  // needs; going through it means there is ONE place a type is admitted.
  const artifact = await extensionArtifactGet(
    { ...ctx, audit: async () => {} },
    {
      artifactId: request.artifactId,
      ...(request.objectType !== undefined ? { objectType: request.objectType } : {}),
    },
  ).catch(async (e) => {
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "denied",
      metadata: {
        ...admissionMetadata(ctx.admission),
        reason:
          e instanceof ArtifactAdmissionRefusal || e instanceof ArtifactContentRefusal
            ? e.reason
            : "not-found",
      },
    }).catch(() => {});
    throw e;
  });

  try {
    const result = await readArtifactRepresentationText({
      orgId: ctx.orgId,
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      artifactId: request.artifactId,
      ...(request.representationRevisionId
        ? { representationRevisionId: request.representationRevisionId }
        : {}),
      ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      knownLatestRevisionId: artifact.latestRepresentationRevisionId,
    });
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "allowed",
      metadata: {
        ...admissionMetadata(ctx.admission),
        objectType: artifact.objectType,
        representationRevisionId: result.representationRevisionId,
        bytesRead: result.bytesRead,
        truncated: result.truncated,
      },
    }).catch(() => {});
    return { ...result, objectType: artifact.objectType };
  } catch (e) {
    await audit({
      ...base,
      resourceId: request.artifactId,
      decision: "denied",
      metadata: {
        ...admissionMetadata(ctx.admission),
        reason: e instanceof ArtifactContentRefusal ? e.reason : "read-failed",
      },
    }).catch(() => {});
    throw e;
  }
}

/** The most references one batch content read takes (cinatra#5107). */
export const EXTENSION_ARTIFACT_BATCH_MAX_REFERENCES = 100;
/**
 * The most text bytes one batch answers in all: four single reads at their own
 * cap. A batch answers its texts as one step result the run carries; a hundred
 * reads at the single cap would be 25 MiB.
 */
export const EXTENSION_ARTIFACT_BATCH_MAX_TOTAL_BYTES = 4 * EXTENSION_ARTIFACT_CONTENT_MAX_BYTES;

/** One entry of a batch content read, in the order the references were given. */
export type ExtensionArtifactBatchEntry = {
  artifactId: string;
  representationRevisionId: string | null;
  /** Null when the entry was not read; `reason` then says why. */
  text: string | null;
  truncated: boolean;
  reason?: string;
};

/**
 * The reason code an entry the single read refused is answered with. A missing
 * artifact, one this run's organisation or actor may not read, and one of a
 * type the caller does not declare all answer `not-found`: one entry must not
 * tell a foreign artifact's existence from a missing one.
 */
function batchEntryReason(e: unknown): string {
  if (e instanceof ArtifactAdmissionRefusal) return "not-found";
  if (e instanceof ArtifactContentRefusal) {
    if (
      e.reason === "not-found" ||
      e.reason === "type-mismatch" ||
      e.reason === "not-text" ||
      e.reason === "no-representation" ||
      e.reason === "revision-not-resolvable"
    ) {
      return e.reason;
    }
  }
  return "read-failed";
}

/**
 * A BOUNDED BATCH of content reads (cinatra#5107): up to a hundred references,
 * each read by the SAME single read above, with the same `objectType` binding,
 * the same per-read cap, the same organisation and actor, and the same audit
 * event. An entry the single read refuses answers a null text and a short
 * reason code instead of failing the whole call; the answer keeps the order of
 * the references.
 *
 * The named type must itself be one the caller declares, or the whole call is
 * refused as the listing refuses an undeclared type. The total of text bytes is
 * capped: an entry reads at most what the total still allows (and says
 * `truncated` when that cut it), and an entry reached once the total is spent
 * is not read and answers `total-cap`.
 */
export async function extensionArtifactContentsRead(
  ctx: ExtensionArtifactReadContext,
  request: {
    references: readonly { artifactId: string; representationRevisionId?: string }[];
    objectType: string;
    maxBytes?: number;
  },
): Promise<{ contents: ExtensionArtifactBatchEntry[] }> {
  const count = request.references.length;
  if (count < 1 || count > EXTENSION_ARTIFACT_BATCH_MAX_REFERENCES) {
    throw new ArtifactContentRefusal(
      "invalid-request",
      `artifact_content_read: \`references\` takes 1 to ${EXTENSION_ARTIFACT_BATCH_MAX_REFERENCES} ` +
        `references, got ${count}`,
    );
  }
  if (!admitsArtifactType(ctx.admission, request.objectType)) {
    const audit = withAttribution(ctx.audit ?? defaultAudit, ctx.attribution);
    await audit({
      ...auditBase({ ...ctx, operation: "artifact_content_read" }),
      resourceId: request.objectType,
      decision: "denied",
      metadata: { ...admissionMetadata(ctx.admission), requestedType: request.objectType },
    }).catch(() => {});
    throw new ArtifactAdmissionRefusal(ctx.admission, request.objectType);
  }
  const entryCap = Math.min(
    Math.max(1, request.maxBytes ?? EXTENSION_ARTIFACT_CONTENT_MAX_BYTES),
    EXTENSION_ARTIFACT_CONTENT_MAX_BYTES,
  );
  let spent = 0;
  const contents: ExtensionArtifactBatchEntry[] = [];
  for (const reference of request.references) {
    const requestedRevision = reference.representationRevisionId ?? null;
    const room = EXTENSION_ARTIFACT_BATCH_MAX_TOTAL_BYTES - spent;
    if (room <= 0) {
      contents.push({
        artifactId: reference.artifactId,
        representationRevisionId: requestedRevision,
        text: null,
        truncated: false,
        reason: "total-cap",
      });
      continue;
    }
    try {
      const read = await extensionArtifactContentRead(ctx, {
        artifactId: reference.artifactId,
        ...(reference.representationRevisionId
          ? { representationRevisionId: reference.representationRevisionId }
          : {}),
        maxBytes: Math.min(entryCap, room),
        objectType: request.objectType,
      });
      spent += read.bytesRead;
      contents.push({
        artifactId: reference.artifactId,
        representationRevisionId: read.representationRevisionId,
        text: read.text,
        truncated: read.truncated,
      });
    } catch (e) {
      contents.push({
        artifactId: reference.artifactId,
        representationRevisionId: requestedRevision,
        text: null,
        truncated: false,
        reason: batchEntryReason(e),
      });
    }
  }
  return { contents };
}

/** One template of an admitted artifact package, as the template read answers it. */
export type ExtensionArtifactTemplateEntry = {
  /** The artifact package that ships the template. */
  package: string;
  id: string;
  mimeType: string;
  default: boolean;
  /** The template file's text; `null` with a `reason` when it is not read. */
  text: string | null;
  reason?:
    | "not-accepted"
    | "not-text"
    | "outside-package"
    | "too-large"
    | "unreadable"
    | "total-cap";
};

/** The reads the template list makes; injectable for tests. */
export type ExtensionArtifactTemplateReads = {
  readEntries?: (packageName: string) => Promise<{
    packDir: string;
    templates: { id: string; mimeType: string; path: string; default: boolean; accepted: boolean }[];
  } | null>;
  /** The canonical path (symbolic links resolved); throws when it does not exist. */
  realpath?: (p: string) => Promise<string>;
  stat?: (p: string) => Promise<{ size: number; isFile: boolean }>;
  /** At most `maxBytes` bytes from the start of the file. */
  readBounded?: (p: string, maxBytes: number) => Promise<Buffer>;
};

async function defaultReadBounded(p: string, maxBytes: number): Promise<Buffer> {
  const { open } = await import("node:fs/promises");
  const handle = await open(p, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    let filled = 0;
    while (filled < maxBytes) {
      const { bytesRead } = await handle.read(buffer, filled, maxBytes - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/**
 * THE TEMPLATES OF THE ADMITTED ARTIFACT PACKAGES (cinatra#6285): the
 * `form: "file"` templates each artifact package the caller declares as a
 * dependency ships and names in its manifest (`cinatra.artifact.templates`),
 * with each file's text. Read-only: it reads the installed package's own files
 * and writes nothing. The package set is the admission's; core names no
 * package. A template's mime must be one the package accepts and a text form.
 * Its path is written relative to the package (`./templates/x.json`); an
 * absolute path or a `..` segment is refused, and the file's CANONICAL path
 * (symbolic links resolved) must lie inside the package's canonical folder.
 * The size is read before the file: a file over the content cap is not read,
 * no file is read once the batch cap would be passed, and a read never takes
 * more than the cap. A template that is not read is answered with its reason,
 * never dropped.
 */
export async function extensionArtifactTemplatesList(
  ctx: ExtensionArtifactReadContext,
  reads: ExtensionArtifactTemplateReads = {},
): Promise<{ templates: ExtensionArtifactTemplateEntry[] }> {
  const audit = withAttribution(ctx.audit ?? defaultAudit, ctx.attribution);
  const base = auditBase({ ...ctx, operation: "artifacts_list" });
  const path = await import("node:path");
  const fsp = await import("node:fs/promises");
  const readEntries =
    reads.readEntries ??
    (async (packageName: string) =>
      (await import("./resolve-bound-artifact-type")).readInstalledPackFileTemplateEntries(
        packageName,
      ));
  const realpath = reads.realpath ?? ((p: string) => fsp.realpath(p));
  const stat =
    reads.stat ??
    (async (p: string) => {
      const s = await fsp.stat(p);
      return { size: s.size, isFile: s.isFile() };
    });
  const readBounded = reads.readBounded ?? defaultReadBounded;
  const inside = (root: string, target: string): boolean => {
    const rel = path.relative(root, target);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const templates: ExtensionArtifactTemplateEntry[] = [];
  let spent = 0;
  for (const packageName of ctx.admission.admittedPackages) {
    const entries = await readEntries(packageName);
    if (!entries) continue;
    let realPackDir: string | null = null;
    try {
      realPackDir = await realpath(entries.packDir);
    } catch {
      realPackDir = null;
    }
    for (const t of entries.templates) {
      const entry = { package: packageName, id: t.id, mimeType: t.mimeType, default: t.default };
      const refuse = (reason: NonNullable<ExtensionArtifactTemplateEntry["reason"]>) =>
        templates.push({ ...entry, text: null, reason });
      if (!t.accepted) {
        refuse("not-accepted");
        continue;
      }
      // Written relative to the package: no absolute path, no backslash, no
      // ".." segment, as written; resolved, it still lies inside the package.
      const written = t.path;
      const resolved = path.resolve(entries.packDir, written);
      if (
        path.isAbsolute(written) ||
        written.includes("\\") ||
        written.split("/").includes("..") ||
        !inside(entries.packDir, resolved)
      ) {
        refuse("outside-package");
        continue;
      }
      if (!isExtensionArtifactTextMime(t.mimeType)) {
        refuse("not-text");
        continue;
      }
      if (realPackDir === null) {
        refuse("unreadable");
        continue;
      }
      // The canonical file: a symbolic link out of the package is refused.
      let realFile: string;
      try {
        realFile = await realpath(resolved);
      } catch {
        refuse("unreadable");
        continue;
      }
      if (!inside(realPackDir, realFile)) {
        refuse("outside-package");
        continue;
      }
      let size: number;
      try {
        const s = await stat(realFile);
        if (!s.isFile) {
          refuse("unreadable");
          continue;
        }
        size = s.size;
      } catch {
        refuse("unreadable");
        continue;
      }
      if (size > EXTENSION_ARTIFACT_CONTENT_MAX_BYTES) {
        refuse("too-large");
        continue;
      }
      if (spent + size > EXTENSION_ARTIFACT_BATCH_MAX_TOTAL_BYTES) {
        refuse("total-cap");
        continue;
      }
      // Read one byte past the cap at most, so a file that grew since its size
      // was read is still refused and never read whole.
      let bytes: Buffer;
      try {
        bytes = await readBounded(realFile, EXTENSION_ARTIFACT_CONTENT_MAX_BYTES + 1);
      } catch {
        refuse("unreadable");
        continue;
      }
      if (bytes.byteLength > EXTENSION_ARTIFACT_CONTENT_MAX_BYTES) {
        refuse("too-large");
        continue;
      }
      if (spent + bytes.byteLength > EXTENSION_ARTIFACT_BATCH_MAX_TOTAL_BYTES) {
        refuse("total-cap");
        continue;
      }
      spent += bytes.byteLength;
      templates.push({ ...entry, text: bytes.toString("utf8") });
    }
  }
  await audit({
    ...base,
    decision: "allowed",
    metadata: {
      ...admissionMetadata(ctx.admission),
      templates: templates.map((t) => `${t.package}#${t.id}`),
    },
  }).catch(() => {});
  return { templates };
}

// ---------------------------------------------------------------------------
// THE BYTES OF ONE STORED BINARY FILE, FOR AN AGENT RUN (cinatra#4893).
//
// A tool that has to hand a file to an outside system takes a REFERENCE from
// the model, and the host gives it the bytes, so the model never carries them.
//
// WHO IS JUDGED. The run named by the host's caller, never the tool's code and
// never an argument of the call. Everything the answer rests on is read by ONE
// function (admittedFile), new from the database each time: the run and that it
// has not ended, that its person still belongs to its organisation, that
// person's rights under the run's scope ceiling, the artifact types the run's
// package declares at its pinned version, the item, and the file of its version.
// It is asked before the file is opened and again behind the bytes. Nothing is
// carried from the first answer to the second but the version that was read.
//
// WHAT IS HANDED OVER. The recorded file, whole, or a refusal: the caller names
// the exact media types it takes and its byte limit, the host's own maximum
// applies on top, a text form is refused because text has its own read, and
// bytes that cannot be compared with a recorded digest, or differ from it, are
// refused. Every read is recorded, allowed or refused. The allowed record is
// written before the bytes are handed over; a read that cannot be recorded
// hands nothing over.
//
// THE REQUEST belongs to the tool, which can change its object at any time. It
// is read once, at the call, and only that copy is judged, recorded and used.
// ---------------------------------------------------------------------------

/** What a tool asks for: one item, the exact media types it takes and its limit. */
export type StoredFileRequest = {
  artifactId: string;
  /** One exact version of the item; without it, the latest. */
  representationRevisionId?: string;
  mimeTypes: readonly string[];
  maxBytes: number;
};

/** The whole recorded file. */
export type StoredFile = {
  artifactId: string;
  representationRevisionId: string;
  mimeType: string;
  sizeBytes: number;
  bytes: Uint8Array;
};

export type StoredFileRefusalCode =
  | "invalid-request"
  | "no-run"
  | "run-ended"
  | "no-scope"
  | "not-member"
  | "not-found"
  | "type-not-declared"
  | "no-file"
  | "not-binary"
  | "type-not-accepted"
  | "too-large"
  | "damaged"
  | "not-recorded"
  | "not-registered"
  | "read-failed";

/** The most bytes one stored-file read hands over, whatever limit the caller names. */
export const STORED_FILE_MAX_BYTES = 25 * 1024 * 1024;

/** One exact media type, `type/subtype`: no wildcard and no parameter. */
const EXACT_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** The media type without its parameters, in lower case. */
const bareMime = (mime: string): string => (mime.split(";")[0] ?? "").trim().toLowerCase();

/** A refused stored-file read: one readable sentence and one stable code. */
export class StoredFileRefusal extends Error {
  constructor(
    readonly code: StoredFileRefusalCode,
    why: string,
  ) {
    super(`The stored file cannot be read: ${why}`);
    this.name = "StoredFileRefusal";
  }
}

/** Whose tool reads the file; it is recorded and never judged by. */
export type StoredFileReader = { packageName: string; version: string | null };

type CheckedRequest = {
  artifactId: string;
  representationRevisionId?: string;
  mimeTypes: string[];
  maxBytes: number;
};

/** The fields of a request as they were at the call, each read once. */
type RequestFields = Partial<Record<keyof StoredFileRequest, unknown>>;

/** The request of the call: the item it names, and the checked request or its refusal. */
type TakenRequest = { namedId?: string; checked: CheckedRequest | StoredFileRefusal };

const unreadableRequest = (): TakenRequest => ({
  checked: new StoredFileRefusal("invalid-request", "the request could not be read."),
});

/** Read the caller's request once, before anything is waited for. Never throws. */
function takeRequest(input: StoredFileRequest): TakenRequest {
  let fields: RequestFields;
  try {
    const { artifactId, representationRevisionId, mimeTypes, maxBytes } = (input ?? {}) as RequestFields;
    fields = { artifactId, representationRevisionId, maxBytes, mimeTypes: Array.isArray(mimeTypes) ? [...mimeTypes] : null };
  } catch {
    return unreadableRequest();
  }
  const { artifactId } = fields;
  const named = typeof artifactId === "string" && artifactId.trim() !== "" ? { namedId: artifactId } : {};
  try {
    return { ...named, checked: checkedRequest(fields) };
  } catch (e) {
    return { ...named, checked: statedRefusal(e) };
  }
}

/** The request as plain checked values. A tool's code is not type-checked at run time. */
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

type KnownRun = {
  runId: string;
  orgId?: string;
  actorPrincipalId?: string;
};

/** The file a run may have at this moment, and where its bytes are. */
type AdmittedFile = {
  objectType: string;
  representationRevisionId: string;
  orgId: string;
  storageKey: string;
  mime: string;
  sizeBytes: number;
  sha256: string | null;
};

async function lookAtRun(known: KnownRun) {
  known.orgId = undefined;
  known.actorPrincipalId = undefined;
  const { readAgentRunById } = await import("@cinatra-ai/agents/store");
  const run = await readAgentRunById(known.runId);
  if (run) {
    known.orgId = run.orgId;
    known.actorPrincipalId = run.runBy ?? undefined;
  }
  return run;
}

/** A run that is unknown or has ended is given nothing. */
async function liveRun(known: KnownRun) {
  const { TERMINAL_RUN_STATUSES } = await import("@cinatra-ai/agents/run-status");
  const run = await lookAtRun(known);
  if (!run) throw new StoredFileRefusal("no-run", "the run of this call could not be found.");
  if ((TERMINAL_RUN_STATUSES as ReadonlySet<string>).has(run.status)) {
    throw new StoredFileRefusal("run-ended", "the run of this call has ended.");
  }
  return run;
}

/**
 * MAY THIS RUN HAVE THIS FILE NOW? The one admission of the stored-file read. It
 * takes the run's id and the item, and reads everything else itself.
 */
async function admittedFile(
  known: KnownRun,
  item: { artifactId: string; representationRevisionId?: string },
): Promise<AdmittedFile> {
  const named = await liveRun(known);
  const { resolveRunExtensionContext } = await import("@/lib/extension-run-package");
  const extension = await resolveRunExtensionContext({
    templateId: named.templateId,
    packageVersion: named.packageVersion ?? null,
  });
  if (!extension) throw new StoredFileRefusal("no-run", "the agent of this run could not be identified.");
  // The package's manifest can come from the registry and take its time, so the
  // run is read again behind it.
  const run = await liveRun(known);
  if (!run.runBy) throw new StoredFileRefusal("no-run", "this run has no person whose rights could be checked.");
  // A run without a stored scope is one whose anchor could not be read. It gets
  // nothing, as on the model road; the person's full rights are not its scope.
  if (!run.oboCeiling?.length) throw new StoredFileRefusal("no-scope", "the scope of this run is not known.");
  // The actor below counts a person without a membership as a plain member.
  const { readOrgsWithTeamsForUser } = await import("@/lib/better-auth-db");
  if (!(await readOrgsWithTeamsForUser(run.runBy)).some((org) => org.id === run.orgId)) {
    throw new StoredFileRefusal("not-member", "the person of this run no longer belongs to its organization.");
  }
  const { buildActorContextFromRun } = await import("@/lib/authz/build-actor-context-from-run");
  const actor = await buildActorContextFromRun({ id: run.id, runBy: run.runBy, orgId: run.orgId });
  // The run's scope ceiling narrows the actor, as on the run's other tool calls.
  actor.oboCeiling = run.oboCeiling;
  const admission = resolveArtifactDependencyAdmission({ ...extension, orgId: run.orgId });
  // The admitted row read the other artifact reads go through; this read writes
  // its own audit event.
  const { objectType, latestRepresentationRevisionId } = await extensionArtifactGet(
    { admission, orgId: run.orgId, runId: run.id, actor, actorPrincipalId: run.runBy, audit: async () => {} },
    { artifactId: item.artifactId },
  );
  const representationRevisionId = item.representationRevisionId ?? latestRepresentationRevisionId;
  if (!representationRevisionId) throw new StoredFileRefusal("no-file", "the item holds no file.");
  const { resolveArtifactVersionForServe } = await import("./artifact-read");
  const version = resolveArtifactVersionForServe({
    orgId: run.orgId,
    artifactId: item.artifactId,
    representationRevisionId,
    liveOnly: true,
  });
  if (!version) throw new StoredFileRefusal("no-file", "the named version of the item holds no file.");
  const { storageKey, mime, sizeBytes, sha256 } = version;
  return { objectType, representationRevisionId, orgId: run.orgId, storageKey, mime, sizeBytes, sha256: sha256 ?? null };
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const damaged = () => new StoredFileRefusal("damaged", "its stored bytes are not the recorded file.");

/** The admitted file's bytes: what the tool takes, then the bytes, then the same admission again. */
async function admittedBytes(known: KnownRun, request: CheckedRequest): Promise<{ file: StoredFile; objectType: string }> {
  const { artifactId } = request;
  const first = await admittedFile(known, request);
  const { representationRevisionId, sizeBytes } = first;
  const mimeType = bareMime(first.mime);
  if (isExtensionArtifactTextMime(mimeType)) {
    throw new StoredFileRefusal("not-binary", `its type is ${mimeType}, which is text and not a binary file.`);
  }
  if (!request.mimeTypes.includes(mimeType)) {
    throw new StoredFileRefusal(
      "type-not-accepted",
      `its type is ${mimeType}, and the tool takes ${request.mimeTypes.join(", ")}.`,
    );
  }
  if (sizeBytes > request.maxBytes) {
    throw new StoredFileRefusal(
      "too-large",
      `it is ${sizeBytes} bytes large, and the limit is ${request.maxBytes} bytes.`,
    );
  }
  if (!(sizeBytes > 0)) throw new StoredFileRefusal("no-file", "the file is empty.");
  // Without a recorded digest nobody can tell whether the bytes are the file.
  if (first.sha256 === null || !SHA256_HEX_RE.test(first.sha256)) throw damaged();

  const { createLocalDiskBlobStore } = await import("./local-disk-blob-store");
  // The recorded size bounds the read, so a file that grew on the disk is not
  // read past it.
  const handle = await createLocalDiskBlobStore().openRangeByStorageKey({
    orgId: first.orgId,
    storageKey: first.storageKey,
    start: 0,
    end: sizeBytes - 1,
  });
  const chunks: Uint8Array[] = [];
  for await (const chunk of handle.stream) chunks.push(chunk);
  const bytes = new Uint8Array(Buffer.concat(chunks));
  if (
    handle.totalSize !== sizeBytes ||
    bytes.byteLength !== sizeBytes ||
    createHash("sha256").update(bytes).digest("hex") !== first.sha256
  ) {
    throw damaged();
  }

  const now = await admittedFile(known, { artifactId, representationRevisionId });
  const same = (["orgId", "storageKey", "mime", "sizeBytes", "sha256"] as const).every((k) => now[k] === first[k]);
  if (!same) throw damaged();
  return { file: { artifactId, representationRevisionId, mimeType, sizeBytes, bytes }, objectType: now.objectType };
}

/**
 * The bytes of one stored binary file, for a tool that serves a call of the run
 * `runId`. The caller must have the run's id from a verified source: this
 * function judges the run, it does not prove that the call belongs to it.
 *
 * Its one exit records the read, allowed or refused, with the strict writer: it
 * drops no repeated refusal and reports a record that could not be written.
 */
export async function readStoredFileForRun(input: {
  runId: string;
  reader: StoredFileReader;
  request: StoredFileRequest;
  /** Why the caller itself gives nothing; it is recorded like every other refusal. */
  refusal?: StoredFileRefusal;
}): Promise<StoredFile> {
  return readTakenRequest(input, takeRequest(input.request));
}

async function readTakenRequest(
  input: { runId: string; reader: StoredFileReader; refusal?: StoredFileRefusal },
  { namedId, checked }: TakenRequest,
): Promise<StoredFile> {
  const known: KnownRun = { runId: input.runId };
  const reader = { ...input.reader };
  const record = async (decision: "allowed" | "denied", facts: Record<string, unknown>) => {
    const { logAuditEventStrict } = await import("@/lib/authz/audit");
    await logAuditEventStrict({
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
        reader: reader.packageName,
        readerVersion: reader.version,
        ...facts,
      },
    });
  };
  try {
    if (input.refusal) throw input.refusal;
    if (checked instanceof StoredFileRefusal) {
      await liveRun(known);
      throw checked;
    }
    const { file, objectType } = await admittedBytes(known, checked);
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
    // A refusal names only what the run's row says at the time of the refusal.
    await lookAtRun(known).catch(() => null);
    await record("denied", { reason: stated.code }).catch(() => {
      console.warn(`[stored-file-read] a refusal in run ${known.runId} could not be recorded: ${stated.code}`);
    });
    throw stated;
  }
}

/**
 * The run that the current tool call provably belongs to, from the request frame
 * the host verified: the run its agent-run token was signed for, or the one a
 * server-side seam proved. Two that disagree, or none, prove no run. A frame's
 * plain `runId` proves nothing and is not read.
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

/**
 * The stored-file read of an extension's tool (`ctx.mcp.readStoredFile`), for the
 * run of the current call. `registered` is whether the extension's registration
 * was committed when the tool asked.
 */
export async function readStoredFileForCall(input: {
  reader: StoredFileReader;
  registered: boolean;
  /** Absent only when the host could not read the fields. */
  request: StoredFileRequest | undefined;
}): Promise<StoredFile> {
  const { reader, request } = input;
  const refusal = input.registered
    ? undefined
    : new StoredFileRefusal("not-registered", "the extension that asks for it is not registered.");
  const runId = await verifiedRunOfCall();
  // Without a run there is nothing to record the refusal under.
  if (runId === null) {
    throw refusal ?? new StoredFileRefusal("no-run", "a file is handed to a tool only during an agent run.");
  }
  return readTakenRequest({ runId, reader, refusal }, request === undefined ? unreadableRequest() : takeRequest(request));
}

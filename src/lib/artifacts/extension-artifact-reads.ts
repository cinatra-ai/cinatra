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

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  ArtifactAdmissionRefusal,
  admitsArtifactType,
  admittedArtifactTypes,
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

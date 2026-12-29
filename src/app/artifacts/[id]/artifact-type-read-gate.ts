import "server-only";

import {
  CORE_RECORD_KIND_ENTRIES,
  type CoreRecordAccess,
  type CoreRecordKindEntry,
} from "@/lib/artifacts/core-record-kinds";
import { coreRecordKindOfType } from "@/lib/artifacts/core-record-type";

type CoreRecordPointer = Extract<CoreRecordAccess, { access: "ok" }>["pointer"];

/**
 * What a type's own read gate answers, past the row's own read authorization.
 * `ok` carries the pointer of the core record the row stands for (null for a type
 * that declares no record kind, cinatra#8061) and the record's live address
 * (cinatra#4311): the pointer's canonical path, whose route enforces this same
 * access check. The address is null for a type that declares no record kind, and
 * for a pointer whose path is not one root-relative path.
 */
export type ArtifactTypeReadGate =
  | {
      readonly access: "ok";
      readonly recordPointer: CoreRecordPointer | null;
      readonly liveAddress: string | null;
    }
  | { readonly access: "not-found" }
  | { readonly access: "denied" };

const OK_NO_POINTER: ArtifactTypeReadGate = { access: "ok", recordPointer: null, liveAddress: null };
const NOT_FOUND: ArtifactTypeReadGate = { access: "not-found" };
const DENIED: ArtifactTypeReadGate = { access: "denied" };

/** The gate refuses an answer it does not know. Its message names no value. */
export class ArtifactTypeReadGateError extends Error {
  constructor() {
    super("the record's read gate answered no known access");
    this.name = "ArtifactTypeReadGateError";
  }
}

/**
 * THE TYPE'S OWN READ GATE (cinatra#3092). A type whose rows stand for a core
 * record with its own authorization keeps that authorization on the artifact page
 * too, before the page reads the row's review or resolves its display. The type
 * declares the record kind, and that kind's entry in core's one list
 * (`CORE_RECORD_KIND_ENTRIES`, cinatra#8061) brings the access check. A declared
 * kind without an entry throws the gate's own error: the row stays closed.
 *
 * AN ALLOW-LIST, NEVER A PASS-THROUGH. Only the three known answers are read:
 * `ok` with a pointer object, `not-found` and `denied`. Any other answer (an
 * unknown access word, no access at all, `ok` without a pointer, no result, or
 * a result whose property read throws) throws the gate's own error, whose
 * message names no value, to the route's error boundary. A resolver that
 * rejects (a store failure) reaches that boundary with its own error. The
 * boundary draws its own diagnostic and no artifact display or content.
 */
export async function readArtifactTypeGate(artifact: {
  artifactId: string;
  objectType: string | null;
}): Promise<ArtifactTypeReadGate> {
  const kind = coreRecordKindOfType(artifact.objectType);
  if (kind === null) return OK_NO_POINTER;
  const entry = (CORE_RECORD_KIND_ENTRIES as Readonly<Record<string, CoreRecordKindEntry | undefined>>)[kind];
  if (entry === undefined) throw new ArtifactTypeReadGateError();
  const record: unknown = await entry.readAccess(artifact.artifactId);
  if (typeof record !== "object" || record === null) throw new ArtifactTypeReadGateError();
  let access: unknown;
  let pointer: unknown;
  let canonicalHref: unknown;
  try {
    ({ access, pointer } = record as { access?: unknown; pointer?: unknown });
    if (typeof pointer === "object" && pointer !== null) {
      canonicalHref = (pointer as { canonicalHref?: unknown }).canonicalHref;
    }
  } catch {
    // A getter or proxy trap that throws: no known answer. Its error is not
    // read, because the thrower controls what it carries.
    throw new ArtifactTypeReadGateError();
  }
  if (access === "not-found") return NOT_FOUND;
  if (access === "denied") return DENIED;
  if (access === "ok" && typeof pointer === "object" && pointer !== null) {
    return {
      access: "ok",
      recordPointer: pointer as CoreRecordPointer,
      liveAddress: rootRelativePathOrNull(canonicalHref),
    };
  }
  throw new ArtifactTypeReadGateError();
}

/**
 * The canonical path as a live address, or null. Only one root-relative path of
 * this application passes: it starts with one "/" and holds no "//", no "\\",
 * no whitespace and no control character (C0, DEL or C1), so a browser cannot
 * read it as an address of another host.
 */
function rootRelativePathOrNull(href: unknown): string | null {
  if (typeof href !== "string") return null;
  if (!/^\/[^/\\]/.test(href)) return null;
  if (/[\s\\]|[\u0000-\u001f\u007f-\u009f]|\/\//.test(href)) return null;
  return href;
}

/**
 * THE ADMITTED RECORD'S LIVE ADDRESS ON THE ARTIFACT PAGE (cinatra#4311). The
 * gate admits a row that stands for a core record with the record's pointer; this
 * answers that row's live address (the canonical path, or null where the gate
 * rejected the path). Every other answer, and an admitted row of a type that
 * declares no record kind, answers null: that row's own address stands. The page
 * reads the decision here, before its display dispatch.
 */
export function admittedRecordLiveAddress(
  gate: ArtifactTypeReadGate,
): { readonly liveAddress: string | null } | null {
  if (gate.access !== "ok" || gate.recordPointer === null) return null;
  return { liveAddress: gate.liveAddress };
}

/**
 * THE RECORD'S LIVE ADDRESS ON A REVIEW SURFACE (cinatra#4311). The review binder
 * reads it for a target whose type declares a record kind, through this same gate
 * and with the reader's session. A row of any other type answers null: its own
 * address stands. Every answer of the record that is not `ok` gives no address,
 * and so does a gate that cannot be read: a review card draws without the live
 * link rather than failing, and the gate's own error never reaches the card.
 */
export async function readRecordLiveAddress(artifact: {
  artifactId: string;
  objectType: string | null;
}): Promise<{ readonly liveAddress: string | null } | null> {
  if (coreRecordKindOfType(artifact.objectType) === null) return null;
  try {
    const gate = await readArtifactTypeGate(artifact);
    return { liveAddress: gate.access === "ok" ? gate.liveAddress : null };
  } catch {
    return { liveAddress: null };
  }
}

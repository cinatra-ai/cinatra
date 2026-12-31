import "server-only";

import { randomUUID, createHash } from "node:crypto";
import { getPooledDb } from "@/lib/db/pooled";
import type { SubmissionKind } from "@/lib/submission-kinds";

// ---------------------------------------------------------------------------
// extension_creation_request store (cinatra#6304).
//
// The proposals of artifact types and skill packages made in the chat. The
// agent road keeps its own `agent_creation_request` store unchanged; this one
// carries the two other kinds, with every file of the proposed package. A
// proposal lives ONLY here: nothing is written to the live source tree or the
// registry until an approval (the approval and install issues of the epic).
// Async pooled access, the default for request-time persistence. The table is
// created by the bootstrap DDL (`extensionCreationRequestSchemaQueries` in
// `extension-update-read-model-schema.ts`).
// ---------------------------------------------------------------------------

const schemaName = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
const TABLE = `"${schemaName.replaceAll('"', '""')}"."extension_creation_request"`;

const pool = () => getPooledDb({ name: "extension-creation-request-store" });

/** Every kind of a submission but the agent, which has its own store. */
export type ExtensionCreationRequestKind = Exclude<SubmissionKind, "agent">;
export type ExtensionCreationRequestStatus = "proposed" | "approved" | "rejected" | "published";

/** One file of a proposed package: a package-relative POSIX path and its text. */
export type ProposedFile = { path: string; content: string };

export type ExtensionCreationRequestRow = {
  id: string;
  orgId: string;
  authorId: string;
  kind: ExtensionCreationRequestKind;
  packageName: string;
  packageVersion: string;
  status: ExtensionCreationRequestStatus;
  files: ProposedFile[];
  snapshotHash: string;
  reviewReport: unknown | null;
  decidedBy: string | null;
  decidedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string;
  org_id: string;
  author_id: string;
  kind: ExtensionCreationRequestKind;
  package_name: string;
  package_version: string;
  status: ExtensionCreationRequestStatus;
  files: ProposedFile[];
  snapshot_hash: string;
  review_report: unknown | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  rejection_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const iso = (t: Date | string | null): string | null =>
  t === null ? null : t instanceof Date ? t.toISOString() : String(t);

function toRecord(r: Row): ExtensionCreationRequestRow {
  return {
    id: r.id,
    orgId: r.org_id,
    authorId: r.author_id,
    kind: r.kind,
    packageName: r.package_name,
    packageVersion: r.package_version,
    status: r.status,
    files: r.files,
    snapshotHash: r.snapshot_hash,
    reviewReport: r.review_report,
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
    rejectionReason: r.rejection_reason,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

/** The hash of a file set, independent of the order the files came in. */
export function computeFilesHash(files: ProposedFile[]): string {
  const sorted = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => [f.path, f.content]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

/**
 * The most open (`proposed`) proposals of one kind: per author and per
 * organization. The write that opens a proposal (create, or the edit that
 * reopens a rejected one) checks both in the same statement.
 */
export type OpenProposalLimits = { perAuthor: number; perOrganization: number };

/** How many proposals of this kind are open (`proposed`) in the organization, or of one author there. */
export async function countOpenExtensionCreationRequests(input: {
  orgId: string;
  kind: ExtensionCreationRequestKind;
  authorId?: string;
}): Promise<number> {
  const values: unknown[] = [input.orgId, input.kind];
  let author = "";
  if (input.authorId) {
    values.push(input.authorId);
    author = " AND author_id = $3";
  }
  const { rows } = await pool().query<{ count: string | number }>(
    `SELECT count(*) AS count FROM ${TABLE} WHERE org_id = $1 AND kind = $2${author} AND status = 'proposed'`,
    values,
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Store a new proposal, unless the author or the organization already has the
 * most open proposals of this kind: then nothing is written and the answer is
 * null. The count and the insert are one statement; two calls that run at the
 * very same moment can each pass it, so the bound can be passed by the calls
 * that overlap, never more.
 */
export async function createExtensionCreationRequest(input: {
  orgId: string;
  authorId: string;
  kind: ExtensionCreationRequestKind;
  packageName: string;
  packageVersion: string;
  files: ProposedFile[];
  reviewReport?: unknown;
  limits: OpenProposalLimits;
}): Promise<ExtensionCreationRequestRow | null> {
  const { rows } = await pool().query<Row>(
    `INSERT INTO ${TABLE} (id, org_id, author_id, kind, package_name, package_version, status, files, snapshot_hash, review_report)
SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, 'proposed', $7::jsonb, $8::text, $9::jsonb
WHERE (SELECT count(*) FROM ${TABLE} WHERE org_id = $2 AND kind = $4 AND author_id = $3 AND status = 'proposed') < $10
  AND (SELECT count(*) FROM ${TABLE} WHERE org_id = $2 AND kind = $4 AND status = 'proposed') < $11
RETURNING *`,
    [
      randomUUID(),
      input.orgId,
      input.authorId,
      input.kind,
      input.packageName,
      input.packageVersion,
      JSON.stringify(input.files),
      computeFilesHash(input.files),
      input.reviewReport === undefined ? null : JSON.stringify(input.reviewReport),
      input.limits.perAuthor,
      input.limits.perOrganization,
    ],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function readExtensionCreationRequestById(
  id: string,
  orgId: string,
  kind: ExtensionCreationRequestKind,
): Promise<ExtensionCreationRequestRow | null> {
  const { rows } = await pool().query<Row>(
    `SELECT * FROM ${TABLE} WHERE id = $1 AND org_id = $2 AND kind = $3`,
    [id, orgId, kind],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

/**
 * One page of proposals, newest first, and how many match in all. A page
 * holds at most `limit` rows (at most 100) from `offset`; the caller pages on
 * with the next offset until it reaches the total, so no row is out of reach.
 */
export async function listExtensionCreationRequests(input: {
  orgId: string;
  kind: ExtensionCreationRequestKind;
  status?: ExtensionCreationRequestStatus | "all";
  authorId?: string;
  limit: number;
  offset: number;
}): Promise<{ rows: ExtensionCreationRequestRow[]; total: number }> {
  const where = ["org_id = $1", "kind = $2"];
  const values: unknown[] = [input.orgId, input.kind];
  if (input.status && input.status !== "all") {
    values.push(input.status);
    where.push(`status = $${values.length}`);
  }
  if (input.authorId) {
    values.push(input.authorId);
    where.push(`author_id = $${values.length}`);
  }
  const limit = Math.min(Math.max(Math.trunc(input.limit) || 1, 1), 100);
  const offset = Math.max(Math.trunc(input.offset) || 0, 0);
  const { rows } = await pool().query<Row>(
    `SELECT * FROM ${TABLE} WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, limit, offset],
  );
  const counted = await pool().query<{ count: string | number }>(
    `SELECT count(*) AS count FROM ${TABLE} WHERE ${where.join(" AND ")}`,
    values,
  );
  return { rows: rows.map(toRecord), total: Number(counted.rows[0]?.count ?? 0) };
}

/**
 * The author replaces the files of a REJECTED proposal; it goes back to
 * `proposed` with a fresh hash and its decision fields cleared. Returns null
 * when no rejected row of this author, organization and kind has that id, or
 * when reopening it would pass the open limits (the caller reads the row and
 * counts first to name the reason).
 */
export async function editRejectedExtensionCreationRequest(input: {
  id: string;
  orgId: string;
  kind: ExtensionCreationRequestKind;
  authorId: string;
  packageName: string;
  packageVersion: string;
  files: ProposedFile[];
  reviewReport?: unknown;
  limits: OpenProposalLimits;
}): Promise<ExtensionCreationRequestRow | null> {
  const { rows } = await pool().query<Row>(
    `UPDATE ${TABLE}
SET files = $5, snapshot_hash = $6, package_name = $7, package_version = $8, review_report = $9,
    status = 'proposed', decided_by = NULL, decided_at = NULL, rejection_reason = NULL, updated_at = now()
WHERE id = $1 AND org_id = $2 AND kind = $3 AND author_id = $4 AND status = 'rejected'
  AND (SELECT count(*) FROM ${TABLE} WHERE org_id = $2 AND kind = $3 AND author_id = $4 AND status = 'proposed') < $10
  AND (SELECT count(*) FROM ${TABLE} WHERE org_id = $2 AND kind = $3 AND status = 'proposed') < $11
RETURNING *`,
    [
      input.id,
      input.orgId,
      input.kind,
      input.authorId,
      JSON.stringify(input.files),
      computeFilesHash(input.files),
      input.packageName,
      input.packageVersion,
      input.reviewReport === undefined ? null : JSON.stringify(input.reviewReport),
      input.limits.perAuthor,
      input.limits.perOrganization,
    ],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Turn a package slug / scoped name into a human label as a LAST-RESORT
 *  fallback — strip a leading `@scope/`, split hyphen/underscore separators, and
 *  Title Case. Never returns the raw scoped package identifier. */
function humanizePackageSlug(raw: string): string {
  const bare = raw
    .replace(/^@[^/]+\//, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!bare) return raw;
  return bare.replace(/\b\w/g, (c) => c.toUpperCase());
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * The name a person reads for a submission, of any kind: the name of its flow
 * (an agent has one), then the display name its manifest states, then its
 * package slug in words — never the raw package name.
 */
export function submissionDisplayName(input: {
  oas?: unknown;
  packageJson?: unknown;
  packageSlug: string;
}): string {
  const oas = input.oas as { name?: unknown; info?: { title?: unknown } | null } | null | undefined;
  const manifest = input.packageJson as
    | { displayName?: unknown; cinatra?: { displayName?: unknown } | null }
    | null
    | undefined;
  return (
    text(oas?.name) ||
    text(oas?.info?.title) ||
    text(manifest?.cinatra?.displayName) ||
    text(manifest?.displayName) ||
    humanizePackageSlug(input.packageSlug)
  );
}

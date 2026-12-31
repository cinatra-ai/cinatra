import "server-only";

import { listAgentCreationRequests } from "@/lib/agent-creation-requests-store";
import {
  listExtensionCreationRequests,
  submissionDisplayName,
  type ExtensionCreationRequestKind,
  type ExtensionCreationRequestRow,
} from "@/lib/extension-creation-request-store";
import { ownerNameKey, readOwnerDisplayNames } from "@/lib/owner-display-names";
import type { SubmissionKind, SubmissionKindEntry } from "@/lib/submission-kinds";

export type OpenSubmission = {
  id: string;
  name: string;
  kindLabel: string;
  /** Null when no name could be read, such as for a deleted account. */
  person: string | null;
  createdAt: string;
  /** The screen of this submission; null for a kind that has none yet (cinatra#6306). */
  href: string | null;
};

type StoredSubmission = Omit<OpenSubmission, "kindLabel" | "person" | "href"> & { authorId: string };

/** The store answers at most this many rows for one read. */
const PAGE_SIZE = 100;

function readAgents(orgId: string): StoredSubmission[] {
  // The store cuts its answer at 200 rows unless a limit is named; this page shows all.
  return listAgentCreationRequests({ orgId, status: "proposed", limit: Number.MAX_SAFE_INTEGER }).map((row) => ({
    id: row.id,
    name: submissionDisplayName({
      oas: row.proposalSnapshot?.oas,
      packageJson: row.proposalSnapshot?.packageJson,
      packageSlug: row.packageSlug || row.packageName,
    }),
    authorId: row.authorId,
    createdAt: row.createdAt,
  }));
}

function manifestOf(row: ExtensionCreationRequestRow): unknown {
  const file = row.files.find((f) => f.path === "package.json");
  if (!file) return null;
  try {
    return JSON.parse(file.content);
  } catch {
    return null;
  }
}

async function readPackages(orgId: string, kind: ExtensionCreationRequestKind): Promise<StoredSubmission[]> {
  const rows: ExtensionCreationRequestRow[] = [];
  for (;;) {
    const page = await listExtensionCreationRequests({
      orgId,
      kind,
      status: "proposed",
      limit: PAGE_SIZE,
      offset: rows.length,
    });
    rows.push(...page.rows);
    if (page.rows.length === 0 || rows.length >= page.total) break;
  }
  return rows.map((row) => ({
    id: row.id,
    name: submissionDisplayName({ packageJson: manifestOf(row), packageSlug: row.packageName }),
    authorId: row.authorId,
    createdAt: row.createdAt,
  }));
}

/** The open submissions of the given kinds in one organization, newest first. */
export async function readOpenSubmissions(
  orgId: string,
  kinds: readonly (SubmissionKindEntry & { kind: SubmissionKind })[],
): Promise<OpenSubmission[]> {
  const perKind = await Promise.all(
    kinds.map(async ({ kind, label, screenPath }) => {
      const rows = kind === "agent" ? readAgents(orgId) : await readPackages(orgId, kind);
      return rows.map((row) => ({
        ...row,
        kindLabel: label,
        href: screenPath ? `${screenPath}/${encodeURIComponent(row.id)}` : null,
      }));
    }),
  );
  const rows = perKind.flat().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const names = await readOwnerDisplayNames(rows.map((row) => ({ level: "user", id: row.authorId })));
  return rows.map(({ authorId, ...row }) => ({ ...row, person: names.get(ownerNameKey("user", authorId)) ?? null }));
}

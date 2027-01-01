import "server-only";

import type { CoreRecordKind } from "@/lib/artifacts/core-record-type";
import { resolveDashboardArtifactPointer } from "@/lib/dashboards/dashboard-artifact-pointer-resolvers";

/**
 * What a record's own access check answers about one reader. `ok` carries the
 * record's canonical address in this application.
 */
export type CoreRecordAccess =
  | { readonly access: "ok"; readonly pointer: { readonly canonicalHref: string } }
  | { readonly access: "not-found" }
  | { readonly access: "denied" };

export interface CoreRecordKindEntry {
  /** The access check of the record with this id, for the session's reader. An
   *  artifact row has the id of the record it stands for. */
  readonly readAccess: (recordId: string) => Promise<CoreRecordAccess>;
}

/**
 * CORE'S ONE LIST OF THE RECORD KINDS AN ARTIFACT TYPE MAY STAND FOR
 * (cinatra#8061). A type declares the kind in its manifest (`coreRecord`); the
 * surfaces of an artifact ask the entry of that kind and name no kind of their
 * own. A new kind is a new entry here and in `CORE_RECORD_KINDS`.
 */
export const CORE_RECORD_KIND_ENTRIES: Readonly<Record<CoreRecordKind, CoreRecordKindEntry>> = {
  // The gate chain the canonical /dashboards/[id] route enforces: an absent row,
  // a workspace dashboard, a project template, an orphaned or archived extension
  // dashboard is not found, and a reader the dashboard's owner and project grant
  // refuses is denied.
  dashboard: { readAccess: (id) => resolveDashboardArtifactPointer(id) },
};

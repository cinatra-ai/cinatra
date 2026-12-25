import "server-only";

// ---------------------------------------------------------------------------
// The LIVE installed record of a connector for one organization, with the
// access rule stored for it (cinatra#7121).
//
// `connector-access-resolver.ts` answers another question, for the pages: which
// record's rule governs, whatever the state of the record. Here a removed
// connector is not there, and what cannot be read is an error, never "no rule".
// ---------------------------------------------------------------------------

import { AgentAuthPolicySchema, type AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy-types";
import { isPlatformAnchoredRow, isWorkspaceAnchoredRow } from "@cinatra-ai/extensions/canonical-types";
import type { ExtensionOwnerContext } from "@cinatra-ai/extensions/enforce-extension-access";
import {
  isResolvedConnectorAccessDeclaration,
  type ResolvedConnectorAccessDeclaration,
} from "@cinatra-ai/sdk-extensions/access-config";
import { getPostgresConnectionString, postgresSchema } from "@/lib/database";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";

export type LiveConnectorRecord = {
  resourceId: string;
  /** Written by the boot step for a connector that ships with the image. */
  shipped: boolean;
  owner: ExtensionOwnerContext;
  accessDeclaration: ResolvedConnectorAccessDeclaration | null;
  /** The access rule stored for the record, or `null` when none is stored. */
  policy: AgentAuthPolicy | null;
  installedByUserId: string | null;
  coOwnerUserIds: string[];
};

export type LiveConnectorReading = {
  /** "removed": there is a record and it is not live. "absent": there is none. */
  record: LiveConnectorRecord | "removed" | "absent";
  /** What the organization stored in the older per-organization table. */
  olderVisibility: string | null;
};

type Row = {
  id: string;
  owner_level: string;
  owner_id: string | null;
  organization_id: string | null;
  access_declaration: unknown;
  status: string;
  has_policy: boolean;
  policy: unknown;
  installed_by_user_id: string | null;
  co_owner_user_ids: string[];
};

const anchorOf = (row: Row) => ({
  ownerLevel: row.owner_level,
  ownerId: row.owner_id,
  organizationId: row.organization_id,
});

/**
 * The record that answers for `orgId`: the workspace's before the
 * organization's; the one of the boot step only when neither has any.
 *
 * One statement reads the record, its state and its rule, so a removal at the
 * same time cannot leave a record without the rule stored for it. Rejects when
 * the database does not answer, and when the stored declaration or rule does
 * not have the form of one. Every writer stores both as objects; a string that
 * holds the text of one is refused by the same check.
 */
export async function readLiveConnectorRecord(orgId: string, packageName: string): Promise<LiveConnectorReading> {
  const schema = `"${postgresSchema.replaceAll('"', '""')}"`;
  const [installed, older] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT i.id, i.owner_level, i.owner_id, i.organization_id, i.access_declaration, i.status,
                      p.resource_id IS NOT NULL AS has_policy, p.policy, p.installed_by_user_id,
                      ARRAY(SELECT c.user_id::text FROM ${schema}."extension_co_owners" c
                            WHERE c.resource_kind = 'connector' AND c.resource_id = i.id) AS co_owner_user_ids
               FROM ${schema}."installed_extension" i
               LEFT JOIN ${schema}."extension_access_policy" p
                 ON p.resource_kind = 'connector' AND p.resource_id = i.id
               WHERE i.package_name = $1 AND i.kind = 'connector'
                 AND (i.organization_id = $2 OR i.organization_id IS NULL)`,
        values: [packageName, orgId],
      },
      {
        text: `SELECT visibility FROM ${schema}."connector_access_policy" WHERE package_id = $1 AND org_id = $2`,
        values: [packageName, orgId],
      },
    ],
  });
  const olderVisibility = (older?.rows?.[0] as { visibility: string } | undefined)?.visibility ?? null;

  const rows = (installed?.rows ?? []) as Row[];
  const installs = [
    ...rows.filter((row) => isWorkspaceAnchoredRow(anchorOf(row))),
    ...rows.filter(
      (row) => row.owner_level === "organization" && row.organization_id === orgId && row.owner_id === orgId,
    ),
  ];
  const shipped = installs.length === 0;
  const candidates = shipped ? rows.filter((row) => isPlatformAnchoredRow(anchorOf(row))) : installs;
  if (candidates.length === 0) return { record: "absent", olderVisibility };
  const live = candidates.find(({ status }) => status === "active" || status === "locked");
  if (!live) return { record: "removed", olderVisibility };

  const declaration = live.access_declaration ?? null;
  if (declaration !== null && !isResolvedConnectorAccessDeclaration(declaration)) {
    throw new Error(`the stored access declaration of ${packageName} is not one`);
  }
  return {
    olderVisibility,
    record: {
      resourceId: live.id,
      shipped,
      owner: anchorOf(live) as ExtensionOwnerContext,
      accessDeclaration: declaration as ResolvedConnectorAccessDeclaration | null,
      policy: live.has_policy ? AgentAuthPolicySchema.parse(live.policy) : null,
      installedByUserId: live.installed_by_user_id,
      coOwnerUserIds: live.co_owner_user_ids,
    },
  };
}

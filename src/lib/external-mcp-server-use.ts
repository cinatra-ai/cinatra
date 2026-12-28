import "server-only";

import { mapMembershipRoleToOrgRole } from "@cinatra-ai/mcp-server/auth-plugins";
import type { NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";
import {
  enforceConnectionUseForCall,
  refuseConnectionForCall,
  type ConnectionCall,
} from "@/lib/connection-use-gate";
import { getPooledDb } from "@/lib/db/pooled";
import {
  externalMcpKeylessConnectionId,
  listExternalMcpServers,
  readExternalMcpServerKey,
  toExternalMcpServerRecord,
  type ExternalMcpServerRecord,
  type ExternalMcpServerRow,
} from "@/lib/external-mcp-registry";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";

/**
 * May this call use a registered outside server (cinatra#7169)?
 *
 * One statement reads the registration, the record of its saved connection and
 * the membership of the person. The answer rests on that one reading, and the
 * caller uses only what is returned: the address, the settings and the key.
 *
 * The organization that counts is the one on the record of the connection; the
 * registration itself has none. A registration of one person serves that
 * person. One without a key that never had an owner holds no saved connection:
 * it is open to every member of an organization.
 */

type UseRow = ExternalMcpServerRow & {
  connection: {
    id: string;
    organization_id: string | null;
    connector_package_id: string;
    connector_key: string;
    connection_id: string;
    owner_user_id: string;
    created_at: string;
  } | null;
  had_owner: boolean;
  member_role: string | null;
};

const CONNECTOR_KEY = "externalMcp";

async function readForUse(serverId: string, call: ConnectionCall): Promise<UseRow | null> {
  const s = `"${postgresSchema.replaceAll('"', '""')}"`;
  const pool = getPooledDb({ name: "external-mcp-server-use", connectionString: getPostgresConnectionString });
  const { rows } = await pool.query<UseRow>(
    `SELECT r.*,
            (SELECT to_jsonb(c) FROM ${s}."nango_connection" c
              WHERE c.connector_key = $2 AND c.connection_id = k.id AND c.deleted_at IS NULL LIMIT 1) AS connection,
            EXISTS (SELECT 1 FROM ${s}."nango_connection" c
              WHERE c.connector_key = $2 AND c.connection_id = k.id AND c.deleted_at IS NOT NULL) AS had_owner,
            (SELECT m.role FROM public."member" m
              WHERE m."organizationId" = $4 AND m."userId" = $5 LIMIT 1) AS member_role
       FROM ${s}."external_mcp_servers" r
      CROSS JOIN LATERAL (SELECT COALESCE(r.nango_connection_id, $3 || r.id) AS id) k
      WHERE r.id = $1`,
    [serverId, CONNECTOR_KEY, externalMcpKeylessConnectionId(""), call.organizationId, call.userId],
  );
  return rows[0] ?? null;
}

/** A registration of one person or of one organization is for them only. */
function isOpenToCall(server: ExternalMcpServerRecord, call: ConnectionCall): boolean {
  if (server.scope === "user") return server.userId === call.userId;
  if (server.scope === "global" || server.scope === "workspace") {
    return server.orgId === null || server.orgId === call.organizationId;
  }
  return server.orgId === call.organizationId;
}

/**
 * Decide the use of one registered server for one call. A refusal is recorded
 * with its reason and thrown as `ConnectionUseDeniedError`. The use of a saved
 * connection is recorded as allowed only after the last question.
 */
export async function decideExternalMcpServerUse(
  serverId: string,
  call: ConnectionCall,
): Promise<{ server: ExternalMcpServerRecord; readKey: () => Promise<string | null> }> {
  // The first listing of a process switches off registrations at the address of
  // a connected site, so it comes before the reading below.
  listExternalMcpServers();
  const row = await readForUse(serverId, call);
  const server = row && toExternalMcpServerRecord(row);
  const registrationId = server?.id ?? serverId.slice(0, 200);
  const refuse = (reason: string, message: string) =>
    refuseConnectionForCall({
      connectorKey: CONNECTOR_KEY,
      registrationId,
      connectionId: server?.nangoConnectionId ?? externalMcpKeylessConnectionId(registrationId),
      source: "external-mcp-server-use",
      reason,
      call,
      message,
    });

  if (!row || !server?.enabled) {
    return refuse(
      row ? "switched_off" : "not_registered",
      "This server is not registered or is switched off. An administrator can register it or switch it on.",
    );
  }
  const notOpen =
    "This server is not open to you in this organization. An administrator of the organization can give access.";
  if (!call.userId || !call.organizationId) return refuse("no_person_or_organization", notOpen);
  const orgRole = mapMembershipRoleToOrgRole(row.member_role);
  if (!orgRole) return refuse("not_a_member", notOpen);
  if (!isOpenToCall(server, call)) return refuse("not_open_to_call", notOpen);

  if (row.connection) {
    const c = row.connection;
    const identity: NangoConnectionIdentity = {
      id: c.id,
      organizationId: c.organization_id,
      connectorPackageId: c.connector_package_id,
      connectorKey: c.connector_key,
      connectionId: c.connection_id,
      ownerUserId: c.owner_user_id,
      createdAt: new Date(c.created_at),
      deletedAt: null,
    };
    await enforceConnectionUseForCall({ identity, call, orgRole, source: "external-mcp-server-use" });
  } else if (server.nangoConnectionId !== null || row.had_owner) {
    return refuse(
      "no_recorded_owner",
      "This server's saved connection has no recorded owner. An administrator must save it again.",
    );
  }
  return { server, readKey: () => readExternalMcpServerKey(server) };
}

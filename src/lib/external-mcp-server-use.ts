import "server-only";

import { mapMembershipRoleToOrgRole } from "@cinatra-ai/mcp-server/auth-plugins";
import { readNangoConnectionById, type NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";
import {
  enforceConnectionUseForCall,
  refuseConnectionForCall,
  type ConnectionCall,
} from "@/lib/connection-use-gate";
import { getPooledDb } from "@/lib/db/pooled";
import {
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
 * person. What is not known is refused: a registration has to name its
 * connection itself. One without a saved key names none, so it is used by nobody
 * here, and so is one whose connection has no record of its owner.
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
  member_role: string | null;
};

const CONNECTOR_KEY = "externalMcp";

async function readForUse(serverId: string, call: ConnectionCall): Promise<UseRow | null> {
  const s = `"${postgresSchema.replaceAll('"', '""')}"`;
  const pool = getPooledDb({ name: "external-mcp-server-use", connectionString: getPostgresConnectionString });
  const { rows } = await pool.query<UseRow>(
    `SELECT r.*,
            (SELECT to_jsonb(c) FROM ${s}."nango_connection" c
              WHERE c.connector_key = $2 AND c.connection_id = r.nango_connection_id AND c.deleted_at IS NULL LIMIT 1) AS connection,
            (SELECT m.role FROM public."member" m
              WHERE m."organizationId" = $3 AND m."userId" = $4 LIMIT 1) AS member_role
       FROM ${s}."external_mcp_servers" r
      WHERE r.id = $1`,
    [serverId, CONNECTOR_KEY, call.organizationId, call.userId],
  );
  return rows[0] ?? null;
}

/**
 * A registration of one person or of one organization is for them only. The
 * stored word decides, not the reading of it for the lists. One of a team is
 * open to nobody, because it does not say which team.
 */
function isOpenToCall(row: ExternalMcpServerRow, call: ConnectionCall): boolean {
  switch (row.scope) {
    case "user":
      return row.user_id === call.userId;
    case "org":
      return row.org_id === call.organizationId;
    case "global":
    case "workspace":
      return row.org_id === null || row.org_id === call.organizationId;
    default:
      return false;
  }
}

/**
 * Decide the use of one registered server for one call. A refusal is recorded
 * with its reason and thrown as `ConnectionUseDeniedError`. The use of a saved
 * connection is recorded as allowed only after the last question.
 *
 * `readKey` refuses too. The key store knows a connection by an id that can be
 * given out again, so the key counts only when the record this call was decided
 * on still stands after the key was read.
 */
export async function decideExternalMcpServerUse(
  serverId: string,
  call: ConnectionCall,
): Promise<{ server: ExternalMcpServerRecord; readKey: () => Promise<string | null> }> {
  // The first listing of a process switches off registrations at the address of
  // a connected site, so it comes before the reading below.
  listExternalMcpServers();
  // The id comes from the caller. The database takes no NUL and no half of a pair.
  const askedId = serverId.replaceAll("\0", "\uFFFD").toWellFormed();
  const row = await readForUse(askedId, call);
  const server = row && toExternalMcpServerRecord(row);
  const registrationId = server?.id ?? [...askedId].slice(0, 200).join("");
  const refuse = (reason: string, message: string) =>
    refuseConnectionForCall({
      connectorKey: CONNECTOR_KEY,
      registrationId,
      connectionId: server?.nangoConnectionId ?? null,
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
  if (!isOpenToCall(row, call)) return refuse("not_open_to_call", notOpen);

  if (!server.nangoConnectionId) {
    return refuse("no_saved_connection", "This server has no saved connection. An administrator must save it again with its key.");
  }
  const c = row.connection;
  if (!c) {
    return refuse(
      "no_recorded_owner",
      "This server has no recorded owner. An administrator must save it again with its key.",
    );
  }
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
  const readKey = async () => {
    const key = await readExternalMcpServerKey(server);
    const now = await readNangoConnectionById(identity.id);
    const unchanged =
      now?.connectionId === identity.connectionId &&
      now.organizationId === identity.organizationId &&
      now.ownerUserId === identity.ownerUserId;
    if (unchanged) return key;
    return refuse("connection_changed", "The connection of this server changed during the call. Start the call again.");
  };
  return { server, readKey };
}

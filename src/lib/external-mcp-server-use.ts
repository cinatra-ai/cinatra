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
 * the membership of the person. The teams, the projects and the sharing setting
 * are read right after it, and the role once more for the projects. The caller
 * uses only what is returned: the address, the settings and the key.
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

const SCHEMA = `"${postgresSchema.replaceAll('"', '""')}"`;
const database = () => getPooledDb({ name: "external-mcp-server-use", connectionString: getPostgresConnectionString });

async function readForUse(serverId: string, call: ConnectionCall): Promise<UseRow | null> {
  const { rows } = await database().query<UseRow>(
    `SELECT r.*,
            (SELECT to_jsonb(c) FROM ${SCHEMA}."nango_connection" c
              WHERE c.connector_key = $2 AND c.connection_id = r.nango_connection_id AND c.deleted_at IS NULL LIMIT 1) AS connection,
            (SELECT m.role FROM public."member" m
              WHERE m."organizationId" = $3 AND m."userId" = $4 LIMIT 1) AS member_role
       FROM ${SCHEMA}."external_mcp_servers" r
      WHERE r.id = $1`,
    [serverId, CONNECTOR_KEY, call.organizationId, call.userId],
  );
  return rows[0] ?? null;
}

/** Is the record of a connection, with every field it has, still the one that was read? */
async function stillStands(record: NonNullable<UseRow["connection"]>): Promise<boolean> {
  const { rows } = await database().query(
    `SELECT 1 FROM ${SCHEMA}."nango_connection" c WHERE c.id = $1 AND to_jsonb(c) = $2::jsonb`,
    [record.id, JSON.stringify(record)],
  );
  return rows.length === 1;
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
 * on still stands, unchanged, after the key was read.
 */
export async function decideExternalMcpServerUse(
  serverId: string,
  call: ConnectionCall,
): Promise<{ server: ExternalMcpServerRecord; readKey: () => Promise<string | null> }> {
  // The first listing of a process switches off registrations at the address of
  // a connected site, so it comes before the reading below.
  listExternalMcpServers();
  // One that the database cannot hold names no registration.
  const row = serverId.includes("\0") || !serverId.isWellFormed() ? null : await readForUse(serverId, call);
  const server = row && toExternalMcpServerRecord(row);
  const refuse = (reason: string, message: string) =>
    refuseConnectionForCall({
      connectorKey: CONNECTOR_KEY,
      registrationId: server?.id ?? null,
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
  const refuseNotMember = () => refuse("not_a_member", notOpen);
  if (!orgRole) return refuseNotMember();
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
  await enforceConnectionUseForCall({ identity, call, refuseNotMember, source: "external-mcp-server-use" });
  const readKey = async () => {
    const key = await readExternalMcpServerKey(server);
    if (await stillStands(c)) return key;
    return refuse("connection_changed", "The connection of this server changed during the call. Start the call again.");
  };
  return { server, readKey };
}

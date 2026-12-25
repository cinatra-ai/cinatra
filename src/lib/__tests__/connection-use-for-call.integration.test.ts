/**
 * cinatra#7169 — the use of a saved connection against a real database.
 *
 * A saved connection is used only for a person of the organization it was made
 * in, and only when its own setting allows that person. This suite asks for
 * the credential through the two places core hands it out (a registered
 * external server, and an instance connection of a connector), once for every
 * kind of call: signed in, chat, agent run, schedule, outside client.
 *
 * Real: memberships, teams, the identity row, the access policy, the use
 * decision and its audit rows. Replaced: the credential vault (a Map), the
 * session cookie and React's per-render cache, which here never forgets.
 *
 * The database is the suite's own (vitest/integration/7169.global-setup.ts).
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  session: null as null | { principalId: string; organizationId: string },
}));

vi.mock("react", async (original) => ({
  ...(await original<object>()),
  cache: (read: (...args: unknown[]) => unknown) => {
    const answers = new Map<string, unknown>();
    return (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (!answers.has(key)) answers.set(key, read(...args));
      return answers.get(key);
    };
  },
}));
vi.mock("@/lib/nango-system", async (original) => ({
  ...(await original<object>()),
  isNangoConfigured: () => true,
  ensureNangoIntegration: async () => undefined,
  importNangoConnection: async (i: { connectionId: string; credentials: { apiKey: string } }) => {
    h.vault.set(i.connectionId, i.credentials.apiKey);
  },
  getNangoCredentials: async (_provider: string, id: string) => ({ apiKey: h.vault.get(id) }),
}));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getActorContext: async () =>
    h.session
      ? { principalType: "HumanUser", ...h.session, authSource: "ui", policyVersion: "test" }
      : undefined,
}));

import { withActorContext } from "@cinatra-ai/llm";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { readNangoConnectionByNaturalKey } from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { HOST_CONNECTOR_KEY_TO_PACKAGE } from "@/lib/connection-identity-seam";
import { writeConnectorConfigToDatabase } from "@/lib/database";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import {
  externalMcpKeylessConnectionId,
  importExternalMcpApiKeyConnection,
  registerExternalMcpKeylessConnectionIdentity,
  resolveExternalMcpServerBearer,
  type ExternalMcpServerRecord,
} from "@/lib/external-mcp-registry";
import {
  enforceInstanceConnectionUse,
  enforcePerUserInstanceConnectionUse,
} from "@/lib/instance-connection-actor";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
if (!DB_URL && process.env.CINATRA_CONNECTION_USE_FOR_CALL_REALDB === "1") {
  throw new Error("SUPABASE_DB_URL is required for the connection-use real-database suite.");
}

const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x7169";
const X = randomUUID().slice(0, 8);
const OWN = `own-org-${X}`;
const OTHER = `other-org-${X}`;
const TEAM = randomUUID();
const OWNER = `owner-${X}`;
const MEMBER = `member-${X}`;
const TEAM_MEMBER = `team-member-${X}`;
const OUTSIDER = `outsider-${X}`;
const BOTH = `both-${X}`;
const KEY = "fixture-key";
/** Any known connector key: the instance road is the same for all of them. */
const [INSTANCE_CONNECTOR, SECOND_CONNECTOR] = Object.keys(HOST_CONNECTOR_KEY_TO_PACKAGE).filter(
  (key) => key !== "externalMcp",
);

type Person = { userId: string; orgId: string };
type Asked = <T>(who: Person, ask: () => Promise<T>) => Promise<T>;

const mcpCall =
  (extra: (who: Person) => object): Asked =>
  (who, ask) =>
    mcpRequestContextStorage.run(
      { userId: who.userId, orgId: who.orgId, ...extra(who) } as never,
      ask,
    ) as never;

/** The kinds of call that ask for a connection. */
const CALLS: Array<[string, Asked]> = [
  [
    "a signed-in call",
    async (who, ask) => {
      h.session = { principalId: who.userId, organizationId: who.orgId };
      return ask();
    },
  ],
  [
    "a chat",
    (who, ask) =>
      withActorContext(
        {
          principalType: "HumanUser",
          principalId: who.userId,
          organizationId: who.orgId,
          authSource: "ui",
          policyVersion: "test",
        } as never,
        ask,
      ) as never,
  ],
  [
    // The person who started the run is judged. The scope a run is limited to
    // is not read here.
    "an agent run",
    mcpCall(() => ({ runId: randomUUID() })),
  ],
  [
    "a schedule",
    (who, ask) =>
      withActorContext(
        {
          principalType: "InternalWorker",
          principalId: "worker:schedule",
          runAsUserId: who.userId,
          organizationId: who.orgId,
          authSource: "worker",
          policyVersion: "test",
        } as never,
        ask,
      ) as never,
  ],
  [
    "a call of an outside client",
    mcpCall((who) => ({
      a2aActorContext: { userId: who.userId, orgId: who.orgId, clientId: "client-1" },
    })),
  ],
];

let db: Client;

const OTHER_MEMBERS = { [OWNER]: "admin", [OUTSIDER]: "admin", [BOTH]: "member" };

async function addOrganization(id: string, members: Record<string, string>) {
  await db.query(
    `INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())`,
    [id],
  );
  for (const [user, role] of Object.entries(members)) {
    await db.query(
      `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), $4)`,
      [randomUUID(), id, user, role],
    );
  }
}

async function newServer(): Promise<ExternalMcpServerRecord> {
  const connectionId = `external-${randomUUID()}`;
  await importExternalMcpApiKeyConnection(connectionId, KEY, {
    ownerUserId: OWNER,
    organizationId: OWN,
    seed: "workspace",
  });
  return { id: randomUUID(), label: "server", nangoConnectionId: connectionId } as never;
}

async function setPolicy(connectorKey: string, connectionId: string, visibility: string[]) {
  const identity = await readNangoConnectionByNaturalKey(connectorKey, connectionId);
  await writeExtensionAccessPolicy("connection", identity!.id, {
    ...defaultAccessPolicyForKind("connection"),
    runListVisibility: visibility,
    runDataVisibility: visibility,
    runExecuteVisibility: visibility,
  } as never);
}

describe.skipIf(!DB_URL)("a saved connection is used for the person and organization of the call", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query(`SELECT current_database() AS name`);
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
    for (const query of buildCreateStoreSchemaQueries(SCHEMA)) await db.query(query.text);

    // The connector is installed; without its row only the owner may use it.
    await db.query(
      `INSERT INTO "${SCHEMA}".installed_extension (id, package_name, version, owner_level, owner_id, kind, source)
       VALUES ($1, $2, '1.0.0', 'workspace', '__platform__', 'connector', '{}'::jsonb)`,
      [randomUUID(), HOST_CONNECTOR_KEY_TO_PACKAGE[INSTANCE_CONNECTOR]],
    );

    for (const user of [OWNER, MEMBER, TEAM_MEMBER, OUTSIDER, BOTH]) {
      await db.query(
        `INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)`,
        [user, `${user}@example.test`],
      );
    }
    await addOrganization(OWN, { [OWNER]: "admin", [MEMBER]: "member", [TEAM_MEMBER]: "member", [BOTH]: "member" });
    await addOrganization(OTHER, OTHER_MEMBERS);
    await db.query(`INSERT INTO public."team"(id, "organizationId", name, slug, "createdAt") VALUES ($1, $2, $1, $1, now())`, [TEAM, OWN]);
    await db.query(`INSERT INTO public."teamMember"(id, "teamId", "userId") VALUES ($1, $2, $3)`, [
      randomUUID(), TEAM, TEAM_MEMBER,
    ]);
  });

  afterAll(async () => {
    await db?.end();
  });

  beforeEach(() => {
    h.session = null;
  });

  describe.each(CALLS)("%s", (_label, asked) => {
    it("uses the connection for a member of its organization", async () => {
      const server = await newServer();
      await expect(
        asked({ userId: MEMBER, orgId: OWN }, () => resolveExternalMcpServerBearer(server)),
      ).resolves.toBe(KEY);
    });

    it("refuses a person of another organization and names who can give access", async () => {
      const server = await newServer();
      const refusal = await asked({ userId: OUTSIDER, orgId: OTHER }, () =>
        resolveExternalMcpServerBearer(server),
      ).catch((err: Error) => err);
      expect(refusal).toMatchObject({ connectionUseDenied: true });
      expect((refusal as Error).message).toContain("An administrator of the organization can give access.");
      expect((refusal as Error).message).not.toContain(OWNER);
    });

    it("refuses the connection's own owner in another organization", async () => {
      const server = await newServer();
      await expect(
        asked({ userId: OWNER, orgId: OTHER }, () => resolveExternalMcpServerBearer(server)),
      ).rejects.toMatchObject({ connectionUseDenied: true });
    });

    it("respects a connection its owner keeps, and names the owner to a colleague", async () => {
      const server = await newServer();
      await setPolicy("externalMcp", server.nangoConnectionId!, ["owner"]);
      await expect(
        asked({ userId: OWNER, orgId: OWN }, () => resolveExternalMcpServerBearer(server)),
      ).resolves.toBe(KEY);
      const refusal = await asked({ userId: MEMBER, orgId: OWN }, () =>
        resolveExternalMcpServerBearer(server),
      ).catch((err: Error) => err);
      expect(refusal).toMatchObject({ connectionUseDenied: true });
      expect((refusal as Error).message).toContain(
        `${OWNER} or an administrator of the organization can give access.`,
      );
    });

    it("respects a connection shared with a team", async () => {
      const server = await newServer();
      await setPolicy("externalMcp", server.nangoConnectionId!, [`team:${TEAM}`]);
      await expect(
        asked({ userId: TEAM_MEMBER, orgId: OWN }, () => resolveExternalMcpServerBearer(server)),
      ).resolves.toBe(KEY);
      await expect(
        asked({ userId: MEMBER, orgId: OWN }, () => resolveExternalMcpServerBearer(server)),
      ).rejects.toMatchObject({ connectionUseDenied: true });
    });

    it("decides an instance connection of a connector the same way", async () => {
      const instance = {
        connectorKey: INSTANCE_CONNECTOR,
        connectionId: `instance-${randomUUID()}`,
        binding: { orgId: OWN, runBy: OWNER },
        source: "test",
      };
      await expect(
        asked({ userId: MEMBER, orgId: OWN }, () => enforceInstanceConnectionUse(instance)),
      ).resolves.toMatchObject({ organizationId: OWN });
      await expect(
        asked({ userId: OUTSIDER, orgId: OTHER }, () => enforceInstanceConnectionUse(instance)),
      ).rejects.toMatchObject({ connectionUseDenied: true });
    });
  });

  it("refuses a person who is no member of the organization the call names", async () => {
    const server = await newServer();
    h.session = { principalId: OUTSIDER, organizationId: OWN };
    await expect(resolveExternalMcpServerBearer(server)).rejects.toMatchObject({ connectionUseDenied: true });
  });

  it("refuses a call without a person, and a call without an organization", async () => {
    const server = await newServer();
    await expect(resolveExternalMcpServerBearer(server)).rejects.toMatchObject({ connectionUseDenied: true });
    await expect(
      mcpRequestContextStorage.run({ userId: OWNER } as never, () => resolveExternalMcpServerBearer(server)),
    ).rejects.toMatchObject({ connectionUseDenied: true });
    await expect(
      mcpRequestContextStorage.run({ orgId: OWN } as never, () => resolveExternalMcpServerBearer(server)),
    ).rejects.toMatchObject({ connectionUseDenied: true });
  });

  it.each([
    ["owner,admin", true],
    ["admin,member", true],
    ["member, admin", true],
    ["guest,member", true],
    ["guest", false],
  ])("reads the stored membership role %j", async (role, isMember) => {
    const server = await newServer();
    await db.query(`UPDATE public."member" SET role = $1 WHERE "organizationId" = $2 AND "userId" = $3`, [
      role, OWN, MEMBER,
    ]);
    try {
      h.session = { principalId: MEMBER, organizationId: OWN };
      const answer = await resolveExternalMcpServerBearer(server).catch(
        (err: { connectionUseDenied?: boolean }) => ({ refused: err.connectionUseDenied }),
      );
      expect(answer).toEqual(isMember ? KEY : { refused: true });
    } finally {
      await db.query(
        `UPDATE public."member" SET role = 'member' WHERE "organizationId" = $1 AND "userId" = $2`,
        [OWN, MEMBER],
      );
    }
  });

  it.each([
    ["directly", null],
    ["through the proxy", ["find_things"]],
  ])("offers a caller only the servers whose connection the caller may use, reached %s", async (_label, allowedCatalogTools) => {
    writeConnectorConfigToDatabase("mcp_server", { publicBaseUrl: "https://app.example.com" });
    const { buildRegisteredExternalMcpServerTools, buildSingleExternalMcpTool, upsertExternalMcpServer } =
      await import("@/lib/external-mcp-registry");
    const guarded = await newServer();
    const id = (label: string) => `${label}-${X}`;
    // A server for everybody is in the list; one of the workspace is named.
    for (const [label, nangoConnectionId, scope] of [
      ["guarded", guarded.nangoConnectionId, "global"],
      ["open", null, "global"],
      ["shared", null, "global"],
      ["named", guarded.nangoConnectionId, "workspace"],
    ] as const) {
      upsertExternalMcpServer({
        id: id(label),
        label,
        serverUrl: `https://${label}.example.com/mcp`,
        nangoConnectionId,
        scope,
        orgId: null,
        userId: null,
        enabled: true,
        allowedTools: null,
        allowedCatalogTools,
      });
    }
    await registerExternalMcpKeylessConnectionIdentity(externalMcpKeylessConnectionId(id("shared")), {
      ownerUserId: OWNER,
      organizationId: OWN,
      seed: "workspace",
    });
    const offered = (userId: string, organizationId: string) => {
      h.session = { principalId: userId, organizationId };
      return withActorContext(
        {
          principalType: "HumanUser",
          principalId: userId,
          organizationId,
          orgRole: "member",
          authSource: "ui",
          policyVersion: "test",
        } as never,
        async () => ({
          all: (await buildRegisteredExternalMcpServerTools()).map((tool) => tool.serverLabel).sort(),
          named: await buildSingleExternalMcpTool(id("named")),
        }),
      );
    };
    const member = await offered(MEMBER, OWN);
    expect(member.all).toEqual(["guarded", "open", "shared"].map((label) => `external-${id(label)}`));
    // Only a server that is reached directly carries the key.
    expect(member.named?.headers).toEqual(
      allowedCatalogTools ? undefined : { Authorization: `Bearer ${KEY}` },
    );
    expect(member.named?.serverUrl).toContain(allowedCatalogTools ? "/api/external-mcp/proxy/" : "named.example.com");
    await expect(offered(OUTSIDER, OTHER)).resolves.toEqual({
      all: [`external-${id("open")}`],
      named: null,
    });
  });

  it("does not attribute a connection without a recorded owner to one of several organizations", async () => {
    h.session = { principalId: OWNER, organizationId: OWN };
    const connectionId = `instance-${randomUUID()}`;
    await expect(
      enforceInstanceConnectionUse({ connectorKey: INSTANCE_CONNECTOR, connectionId, source: "test" }),
    ).rejects.toThrow("An administrator of the organization has to save the connection again.");
    await expect(readNangoConnectionByNaturalKey(INSTANCE_CONNECTOR, connectionId)).resolves.toBeNull();
  });

  it("records a connection without an owner for the installation's only organization, once", async () => {
    // The suite's own second organization leaves for this test.
    await db.query(`DELETE FROM public."organization" WHERE id = $1`, [OTHER]);
    try {
      const connectionId = `instance-${randomUUID()}`;
      const ask = () =>
        mcpRequestContextStorage.run({ userId: MEMBER, orgId: OWN } as never, () =>
          enforceInstanceConnectionUse({ connectorKey: INSTANCE_CONNECTOR, connectionId, source: "test" }),
        );
      const [first, second] = await Promise.all([ask(), ask()]);
      expect(first).toMatchObject({ organizationId: OWN, ownerUserId: OWNER });
      expect(second.id).toBe(first.id);
    } finally {
      await addOrganization(OTHER, OTHER_MEMBERS);
    }
  });

  it("records the refusal of a connector's call without a person or an organization", async () => {
    const source = `no-call-${randomUUID()}`;
    const [asked, personal, elsewhere] = [INSTANCE_CONNECTOR, INSTANCE_CONNECTOR, SECOND_CONNECTOR].map(
      (connectorKey) => ({ connectorKey, connectionId: `instance-${randomUUID()}`, source }),
    );
    for (const ask of [
      () => enforceInstanceConnectionUse(asked),
      () => enforcePerUserInstanceConnectionUse({ ...personal, userId: OWNER }),
      () => enforceInstanceConnectionUse(elsewhere),
      // The same refusal again within the minute is the same record.
      () => enforceInstanceConnectionUse(asked),
    ]) {
      await expect(ask()).rejects.toMatchObject({ connectionUseDenied: true });
    }
    const { rows } = await db.query(
      `SELECT * FROM "${SCHEMA}".audit_events WHERE metadata->>'source' = $1 ORDER BY resource_id = $2 DESC`,
      [source, `connector:${INSTANCE_CONNECTOR}`],
    );
    expect(rows.map((row) => row.resource_id)).toEqual([
      `connector:${INSTANCE_CONNECTOR}`,
      `connector:${INSTANCE_CONNECTOR}`,
      `connector:${SECOND_CONNECTOR}`,
    ]);
    expect(rows[0]).toMatchObject({
      resource_id: `connector:${INSTANCE_CONNECTOR}`,
      operation: "use",
      decision: "denied",
      metadata: { reason: "no_actor" },
    });
    await expect(readNangoConnectionByNaturalKey(INSTANCE_CONNECTOR, asked.connectionId)).resolves.toBeNull();
  });

  it("records the refusal of each connection of a person", async () => {
    const servers = [await newServer(), await newServer()];
    h.session = { principalId: OUTSIDER, organizationId: OTHER };
    const identities: string[] = [];
    for (const server of servers) {
      await expect(resolveExternalMcpServerBearer(server)).rejects.toMatchObject({ connectionUseDenied: true });
      identities.push((await readNangoConnectionByNaturalKey("externalMcp", server.nangoConnectionId!))!.id);
    }
    const { rows } = await db.query(
      `SELECT resource_id FROM "${SCHEMA}".audit_events WHERE resource_id = ANY($1)`,
      [identities],
    );
    expect(rows.map((row) => row.resource_id).sort()).toEqual([...identities].sort());
  });

  it("reads the membership as it is now, not as an earlier use saw it", async () => {
    const server = await newServer();
    h.session = { principalId: MEMBER, organizationId: OWN };
    await expect(resolveExternalMcpServerBearer(server)).resolves.toBe(KEY);
    await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2`, [OWN, MEMBER]);
    try {
      await expect(resolveExternalMcpServerBearer(server)).rejects.toMatchObject({ connectionUseDenied: true });
    } finally {
      await db.query(
        `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), 'member')`,
        [randomUUID(), OWN, MEMBER],
      );
    }
  });

  it("decides a server without a key by its own sharing", async () => {
    const server = { id: randomUUID(), label: "server", nangoConnectionId: null } as never as ExternalMcpServerRecord;
    const connectionId = externalMcpKeylessConnectionId(server.id);
    await registerExternalMcpKeylessConnectionIdentity(connectionId, {
      ownerUserId: OWNER,
      organizationId: OWN,
      seed: "workspace",
    });
    const ask = (userId: string, orgId: string) =>
      mcpRequestContextStorage.run({ userId, orgId } as never, () => resolveExternalMcpServerBearer(server));
    await expect(ask(MEMBER, OWN)).resolves.toBeNull();
    await expect(ask(OUTSIDER, OTHER)).rejects.toMatchObject({ connectionUseDenied: true });
    await setPolicy("externalMcp", connectionId, ["owner"]);
    await expect(ask(MEMBER, OWN)).rejects.toMatchObject({ connectionUseDenied: true });
    await expect(ask(OWNER, OWN)).resolves.toBeNull();
  });

  it("records the decision with the person, the organization and the run of the call", async () => {
    const server = await newServer();
    const identity = await readNangoConnectionByNaturalKey("externalMcp", server.nangoConnectionId!);
    const runId = randomUUID();
    await mcpRequestContextStorage.run({ userId: OUTSIDER, orgId: OTHER, runId } as never, () =>
      resolveExternalMcpServerBearer(server).catch(() => null),
    );
    const { rows } = await db.query(
      `SELECT * FROM "${SCHEMA}".audit_events WHERE resource_id = $1`,
      [identity!.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: OWN,
      metadata: { callOrganizationId: OTHER, reason: "cross_org" },
      actor_principal_id: OUTSIDER,
      run_id: runId,
      operation: "use",
    });
  });
});

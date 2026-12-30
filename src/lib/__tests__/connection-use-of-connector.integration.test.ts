// cinatra#7169: a connector asks whether the current call may use a saved
// connection that it knows by its id. The people, their memberships, the
// connections, their sharing, the installed connector and the audit records are
// real rows in the database that the config of this suite creates
// (7169.global-setup.ts). The call comes from the frames the host keeps.
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { insertNangoConnection, softDeleteNangoConnection } from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { installExtensionManifest, recordExtensionConnectorConnectionDeclaration } from "@cinatra-ai/extensions/lifecycle-primitive";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { buildActorContextFromServiceAccountJwt } from "@/lib/a2a-auth";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { enforceConnectionUseForCurrentCall, isConnectionUseDeniedError } from "@/lib/instance-connection-actor";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

/** There is no request here: a test sets the cookie that the browser would send. */
const browser = vi.hoisted(() => ({ cookie: "" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: browser.cookie }) }));

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
if (!DB_URL && process.env.CINATRA_CONNECTION_USE_FOR_CALL_REALDB === "1") {
  throw new Error("SUPABASE_DB_URL is required for the connection-use real-database suite.");
}
const SCHEMA = process.env.SUPABASE_SCHEMA ?? "cinatra_x7169";
const PACKAGE = "@example/asking-connector";
const KEY = "askingConnector";
/** The one answer to every refusal: it says nothing about the person, the owner, the sharing or the reason. */
const REFUSED = {
  refused: true,
  message: "This connection is not open to this call. Its owner or an administrator of the organization can give access.",
};
const [OWN, OTHER, OWNER, MEMBER, OUTSIDER, FORMER] = Array.from({ length: 6 }, () => randomUUID());
let db: Client;

type Sharing = "owner" | "workspace";

async function connect(sharing: Sharing, organizationId: string | null = OWN) {
  const connection = await insertNangoConnection({
    organizationId, connectorPackageId: PACKAGE, connectorKey: KEY, connectionId: randomUUID(), ownerUserId: OWNER,
  });
  await writeExtensionAccessPolicy("connection", connection.id, {
    ...defaultAccessPolicyForKind("connection"),
    runListVisibility: [sharing], runDataVisibility: [sharing], runExecuteVisibility: [sharing],
  });
  return connection;
}

const frame = (userId: string, over: Partial<McpRequestContext> = {}): McpRequestContext =>
  ({ userId, orgId: OWN, orgRole: "member", platformRole: "member", userIsCaller: true, ...over });

/** What the connector gets, for a tool call with this frame. */
async function ask(connectionId: string, callFrame: McpRequestContext | null, claims = {}) {
  const question = () => enforceConnectionUseForCurrentCall({ connectorKey: KEY, connectionId, source: "asking-connector", ...claims });
  try {
    return { answer: await (callFrame ? mcpRequestContextStorage.run(callFrame, question) : question()) };
  } catch (error) {
    const { name, cause, connectionUseDenied: refused, message, statusCode, reason, ...more } = error as Record<string, unknown> & Error;
    expect([name, refused, statusCode, reason, cause, more]).toEqual(["AuthzError", true, 403, "forbidden", undefined, {}]);
    return { refused: isConnectionUseDeniedError(error), message };
  }
}

/** Every record of the use of this connection: by its record, or by the id that was asked for. */
async function records(connection: { id: string; connectionId: string }) {
  const { rows } = await db.query(
    `SELECT decision, metadata->>'reason' AS reason, actor_principal_id AS person, run_id AS run FROM "${SCHEMA}".audit_events
      WHERE operation = 'use' AND resource_type = 'connection' AND (resource_id = $1 OR metadata->>'connectionId' = $2)
      ORDER BY created_at`,
    [connection.id, connection.connectionId],
  );
  return rows as Array<{ decision: string; reason: string | null; person: string | null; run: string | null }>;
}

describe.skipIf(!DB_URL)("a connector asks whether the current call may use a saved connection", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query("SELECT current_database() AS name");
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));
    for (const organization of [OWN, OTHER]) {
      await db.query('INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())', [organization]);
    }
    for (const user of [OWNER, MEMBER, OUTSIDER, FORMER]) {
      await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [user, `${user}@example.test`]);
    }
    for (const [user, organization] of [[OWNER, OWN], [OWNER, OTHER], [MEMBER, OWN], [OUTSIDER, OTHER], [FORMER, OTHER]]) {
      await db.query(
        `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), 'member')`,
        [randomUUID(), organization, user],
      );
    }
    const change = { actor: { source: "dispatcher" as const, userId: OWNER }, reason: "the connector of this suite" };
    const connector = await installExtensionManifest(
      {
        id: randomUUID(), packageName: PACKAGE, kind: "connector",
        ownerLevel: "workspace", ownerId: "__platform__", organizationId: null,
        source: { type: "verdaccio", packageName: PACKAGE, version: "1.0.0", registryUrl: "https://registry.example.test", integrity: "sha512-made-up" },
        requiredInProd: false, dependencies: [], manifestHash: null,
      },
      change,
    );
    await recordExtensionConnectorConnectionDeclaration(connector.id, { connectionKeys: [KEY] }, change);
  });

  afterAll(async () => {
    await db?.end();
  });

  type Case = [name: string, sharing: Sharing, call: McpRequestContext | null, refused: string | null, organization?: string | null];
  const cases: Case[] = [
    ["the owner uses the own connection", "owner", frame(OWNER), null],
    ["a colleague uses a shared one", "workspace", frame(MEMBER), null],
    ["a colleague does not use one that is not shared", "owner", frame(MEMBER), "not_visible"],
    ["the role in the frame adds nothing", "owner", frame(MEMBER, { platformRole: "platform_admin", orgRole: "org_admin" }), "not_visible"],
    ["a person of another organization does not", "workspace", frame(OUTSIDER, { orgId: OTHER }), "cross_org"],
    ["the owner does not either when the call is for another organization", "workspace", frame(OWNER, { orgId: OTHER }), "cross_org"],
    ["a person who left the organization does not", "workspace", frame(FORMER), "not_a_member"],
    ["a call without an organization does not", "workspace", frame(OWNER, { orgId: null }), "no_person_or_organization"],
    ["a call without a person does not", "workspace", frame("", { userId: null }), "no_person_or_organization"],
    ["a call outside any frame does not", "workspace", null, "no_person_or_organization"],
    ["a caller that only carries the id of the owner does not", "owner", frame(OWNER, { userIsCaller: false }), "person_is_not_the_caller"],
    ["a model call does not when the transport does not say the person calls", "owner", frame(OWNER, { userIsCaller: undefined }), "person_is_not_the_caller"],
    ["the owner uses one without an organization", "owner", frame(OWNER), null, null],
    ["nobody else does, also when it is shared", "workspace", frame(MEMBER), "not_visible", null],
  ];

  it.each(cases)("%s", async (_name, sharing, call, refused, organization = OWN) => {
    const connection = await connect(sharing, organization);
    const got = await ask(connection.connectionId, call);
    const [record, ...more] = await records(connection);
    expect(more).toEqual([]);
    expect(record).toMatchObject({ decision: refused ? "denied" : "allowed", reason: refused, person: call?.userId ?? null });
    if (refused) expect(got).toEqual(REFUSED);
    // Nothing about the person, the owner or the sharing comes back.
    else expect(got).toEqual({ answer: undefined });
  });

  it("refuses an id that no connection has, and one whose connection has ended", async () => {
    const ended = await connect("owner");
    await softDeleteNangoConnection(ended.id);
    for (const connectionId of [ended.connectionId, randomUUID()]) {
      expect(await ask(connectionId, frame(OWNER))).toEqual(REFUSED);
      expect(await records({ id: "", connectionId })).toMatchObject([{ decision: "denied", reason: "no_recorded_owner", person: OWNER }]);
    }
  });

  it("follows the sharing at the moment of the call", async () => {
    const connection = await connect("workspace");
    expect(await ask(connection.connectionId, frame(MEMBER))).toEqual({ answer: undefined });
    await writeExtensionAccessPolicy("connection", connection.id, {
      ...defaultAccessPolicyForKind("connection"),
      runListVisibility: ["owner"], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"],
    });
    expect(await ask(connection.connectionId, frame(MEMBER))).toEqual(REFUSED);
  });

  it("takes the person of the run whose actor frame the call stands in", async () => {
    const actor: ActorContext = {
      principalType: "InternalWorker", principalId: "run:made-up", runAsUserId: MEMBER, organizationId: OWN,
      authSource: "worker", policyVersion: "test",
    };
    const [shared, own] = [await connect("workspace"), await connect("owner")];
    expect(await withActorContext(actor, () => ask(shared.connectionId, null))).toEqual({ answer: undefined });
    expect(await withActorContext(actor, () => ask(own.connectionId, null))).toEqual(REFUSED);
  });

  it("records the run of the call, and each refusal of another run", async () => {
    const [first, second, seam] = Array.from({ length: 3 }, () => randomUUID());
    const connection = await connect("owner");
    // The frame of a flow step names its run in `runId`; a run-bound seam adds its own field.
    for (const over of [{ runId: first }, { runId: second }, { runId: first, verifiedRunScopeId: seam }]) {
      expect(await ask(connection.connectionId, frame(MEMBER, over))).toEqual(REFUSED);
    }
    expect((await records(connection)).map((record) => record.run)).toEqual([first, second, seam]);
  });

  const personFrame: ActorContext = {
    principalType: "HumanUser", principalId: OWNER, organizationId: OWN, authSource: "agent", policyVersion: "test",
  };

  it.each<[string, NonNullable<McpRequestContext["a2aActorContext"]>]>([
    ["names the owner", { userId: OWNER, orgId: OWN }],
    ["names another organization", { userId: OWNER, orgId: OTHER }],
    ["names another person", { userId: MEMBER, orgId: OWN }],
    ["names no organization", { userId: OWNER }],
    ["names no person", { orgId: OWN }],
  ])("refuses a call between agents that %s, also inside an actor frame of the owner", async (_name, between) => {
    for (const actor of [undefined, personFrame]) {
      const connection = await connect("owner");
      const question = () => ask(connection.connectionId, frame(OWNER, { a2aActorContext: between }));
      expect(await (actor ? withActorContext(actor, question) : question())).toEqual(REFUSED);
      expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "not_a_person", person: null }]);
    }
  });

  it("refuses an actor frame of the person that stands in the call of a service account", async () => {
    const connection = await connect("owner");
    expect(await withActorContext(personFrame, () => ask(connection.connectionId, frame(OWNER, { userIsCaller: false })))).toEqual(REFUSED);
    expect(await withActorContext(personFrame, () => ask(connection.connectionId, null))).toEqual({ answer: undefined });
  });

  it("refuses a service account that acts with a delegating person", async () => {
    const actor = buildActorContextFromServiceAccountJwt(
      { sub: "made-up-client", scope: "a2a:connect", delegated_by: OWNER },
      {
        id: randomUUID(), name: "made-up account", clientId: "made-up-client", orgId: OWN, scopes: "a2a:connect",
        revokedAt: null, rotatedAt: null, previousClientId: null, gracePeriodSeconds: 0,
        createdBy: null, createdAt: new Date(), updatedAt: new Date(),
      },
    );
    const connection = await connect("owner");
    expect(await withActorContext(actor, () => ask(connection.connectionId, null))).toEqual(REFUSED);
    expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "service_account", person: OWNER }]);
  });

  it("refuses a model actor frame that carries a delegating person", async () => {
    const actor: ActorContext = {
      principalType: "ServiceAccount", principalId: "made-up-model", delegatedBy: OWNER, organizationId: OWN,
      authSource: "mcp", policyVersion: "test",
    };
    const connection = await connect("owner");
    expect(await withActorContext(actor, () => ask(connection.connectionId, null))).toEqual(REFUSED);
    expect(await withActorContext(actor, () => ask(connection.connectionId, frame(OWNER)))).toEqual(REFUSED);
    const made = await records(connection);
    expect(made.map((record) => [record.decision, record.reason])).toEqual([["denied", "service_account"]]);
  });

  it.each([["a NUL character", "a\u0000b"], ["a lone surrogate", "a\ud800b"]])(
    "records an id with %s by its length only",
    async (_name, connectionId) => {
      const run = randomUUID();
      expect(await ask(connectionId, frame(OWNER, { runId: run }))).toEqual(REFUSED);
      const made = await records({ id: "", connectionId: "invalid (length 3)" });
      expect(made.filter((record) => record.run === run)).toMatchObject([
        { decision: "denied", reason: "invalid_input", person: OWNER },
      ]);
    },
  );

  const unreadable = (call: McpRequestContext, ...fields: Array<keyof McpRequestContext>) => {
    for (const field of fields) {
      Object.defineProperty(call, field, {
        get: () => {
          throw new Error("made-up failure");
        },
      });
    }
    return call;
  };

  it("records the refusal also where the frame cannot give its run", async () => {
    const connection = await connect("owner");
    expect(await ask(connection.connectionId, unreadable(frame(OWNER), "a2aActorContext", "runId"))).toEqual(REFUSED);
    expect(await records(connection)).toMatchObject([
      { decision: "denied", reason: "decision_failed", person: null, run: null },
    ]);
  });

  it("does not ask the transport who calls where the actor frame of a run names the person", async () => {
    const connection = await connect("owner");
    const call = unreadable(frame(OWNER), "userId", "orgId");
    expect(await withActorContext(personFrame, () => ask(connection.connectionId, call))).toEqual({ answer: undefined });
    expect(await records(connection)).toMatchObject([{ decision: "allowed", person: OWNER }]);
  });

  /** Store a session of this person and set its cookie, signed as the application signs it. */
  async function signIn(userId: string, organizationId: string | null, lifetime = "1 day") {
    const { auth } = await import("@/lib/auth");
    const { authCookies, secret } = await auth.$context;
    const token = randomUUID();
    await db.query(
      `INSERT INTO public."session"(id, token, "userId", "activeOrganizationId", "expiresAt", "createdAt", "updatedAt")
        VALUES ($1, $2, $3, $4, now() + $5::interval, now(), now())`,
      [randomUUID(), token, userId, organizationId, lifetime],
    );
    const signature = createHmac("sha256", secret).update(token).digest("base64");
    browser.cookie = `${authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
    return token;
  }

  /** What a question must leave as it is. */
  async function standing() {
    const read = async (table: string) => (await db.query(`SELECT * FROM public."${table}" ORDER BY id`)).rows;
    return { members: await read("member"), organizations: await read("organization"), sessions: await read("session") };
  }

  it("refuses a session without an active organization and makes no membership", async () => {
    const newcomer = randomUUID();
    await db.query('INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)', [newcomer, `${newcomer}@example.test`]);
    const connection = await connect("workspace");
    await signIn(newcomer, null);
    const before = await standing();
    try {
      expect(await ask(connection.connectionId, null)).toEqual(REFUSED);
      expect(await records(connection)).toMatchObject([
        { decision: "denied", reason: "no_person_or_organization", person: newcomer },
      ]);
      expect(await standing()).toEqual(before);
    } finally {
      browser.cookie = "";
    }
  });

  it("takes nobody from a session that has expired", async () => {
    const connection = await connect("owner");
    await signIn(OWNER, OWN, "-1 minute");
    try {
      expect(await ask(connection.connectionId, null)).toEqual(REFUSED);
      expect(await records(connection)).toMatchObject([
        { decision: "denied", reason: "no_person_or_organization", person: null },
      ]);
    } finally {
      browser.cookie = "";
    }
  });

  describe("with the owner signed in on the browser", () => {
    beforeAll(async () => {
      await signIn(OWNER, OWN);
    });
    afterAll(() => {
      browser.cookie = "";
    });

    it("takes the person of the session where the call stands in no frame", async () => {
      const connection = await connect("owner");
      expect(await ask(connection.connectionId, null)).toEqual({ answer: undefined });
      expect(await records(connection)).toMatchObject([{ decision: "allowed", person: OWNER }]);
    });

    it.each([
      ["another person", MEMBER, OWN],
      ["the signed-in person in another organization", OWNER, OTHER],
    ])("leaves the caller unknown where a transport that cannot be read is for %s", async (_name, person, orgId) => {
      const connection = await connect("workspace");
      const call = Object.defineProperty(frame(person, { orgId }), "a2aActorContext", {
        get: () => {
          throw new Error("made-up failure");
        },
      });
      expect(await ask(connection.connectionId, call)).toEqual(REFUSED);
      expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "decision_failed", person: null }]);
    });

    it.each([
      ["is empty", {}],
      ["carries a run only", { runId: "made-up-run" }],
      ["names an organization only", { orgId: OWN }],
    ])("does not take the person of the session past a transport frame that %s", async (_name, call) => {
      const connection = await connect("owner");
      expect(await ask(connection.connectionId, call as McpRequestContext)).toEqual(REFUSED);
      expect(await records(connection)).toMatchObject([
        { decision: "denied", reason: "no_person_or_organization", person: null },
      ]);
    });
  });

  it("gives the one refusal for a question that carries nothing", async () => {
    const run = randomUUID();
    const question = () => enforceConnectionUseForCurrentCall(undefined as never);
    const error = await mcpRequestContextStorage.run(frame(OWNER, { runId: run }), question).catch((failure: unknown) => failure);
    expect(isConnectionUseDeniedError(error)).toBe(true);
    expect(error).toMatchObject({ message: REFUSED.message });
    const { rows } = await db.query(`SELECT decision, metadata->>'reason' AS reason FROM "${SCHEMA}".audit_events WHERE run_id = $1`, [run]);
    expect(rows).toEqual([{ decision: "denied", reason: "decision_failed" }]);
  });

  it("records a refusal of its own when the question to the store fails", async () => {
    const connection = await connect("owner");
    await db.query('ALTER TABLE public."member" RENAME TO member_away');
    try {
      expect(await ask(connection.connectionId, frame(OWNER))).toEqual(REFUSED);
    } finally {
      await db.query('ALTER TABLE public.member_away RENAME TO "member"');
    }
    expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "decision_failed", person: OWNER }]);
  });

  it("returns the same refusal when either audit write fails", async () => {
    const connection = await connect("owner");
    await db.query(`ALTER TABLE "${SCHEMA}".audit_events RENAME TO audit_events_away`);
    try {
      expect(await ask(connection.connectionId, frame(OWNER))).toEqual(REFUSED);
      expect(await ask(connection.connectionId, frame(MEMBER))).toEqual(REFUSED);
    } finally {
      await db.query(`ALTER TABLE "${SCHEMA}".audit_events_away RENAME TO audit_events`);
    }
    expect(await ask(connection.connectionId, frame(OWNER))).toEqual({ answer: undefined });
  });

  it("takes nothing about the caller from the connector", async () => {
    const connection = await connect("owner");
    const claimed = { userId: OWNER, organizationId: OTHER, runId: "made-up" };
    expect(await ask(connection.connectionId, frame(MEMBER), claimed)).toEqual(REFUSED);
    expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "not_visible", person: MEMBER, run: null }]);
  });
});

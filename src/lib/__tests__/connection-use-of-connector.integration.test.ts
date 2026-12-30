// cinatra#7169: a connector asks whether the current call may use a saved
// connection that it knows by its id. The people, their memberships, the
// connections, their sharing, the installed connector and the audit records are
// real rows in the database that the config of this suite creates
// (7169.global-setup.ts). The call comes from the frames the host keeps.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withActorContext } from "@cinatra-ai/llm";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { insertNangoConnection, softDeleteNangoConnection } from "@cinatra-ai/extensions/connection-identity-store";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { installExtensionManifest, recordExtensionConnectorConnectionDeclaration } from "@cinatra-ai/extensions/lifecycle-primitive";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { enforceConnectionUseForCurrentCall, isConnectionUseDeniedError, withConnectionForCurrentCall } from "@/lib/instance-connection-actor";
import { runWithOutwardHoldRelease } from "@/lib/connector-instance-pending-call-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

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
    await recordExtensionConnectorConnectionDeclaration(connector.id, { connectionKeys: [KEY, "externalMcp"] }, change);
    // The template that the run rows of the run cases belong to.
    await db.query(
      `INSERT INTO "${SCHEMA}".agent_templates (id, name, source_nl, compiled_plan, input_schema, approval_policy, package_name)
        VALUES ($1, $1, $1, '{}', '{}', '{}', $1)`,
      ["made-up-template"],
    );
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
    ["the chat of the owner uses the own connection", "owner", frame(OWNER, { delegatedActor: { delegation: "chat", userId: OWNER, orgId: OWN, platformRole: "member" } }), null],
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
    expect(record).toMatchObject({ decision: refused ? "denied" : "allowed", reason: refused, person: refused === "person_is_not_the_caller" ? null : (call?.userId ?? null) });
    if (refused) expect(got).toEqual(REFUSED);
    // Nothing about the person, the owner or the sharing comes back.
    else expect(got).toEqual({ answer: undefined });
  });

  /** The published ask, as the host runs it for the named connector. */
  async function use(
    connectionId: string,
    asking: string,
    during: () => Promise<unknown> = async () => {},
    callFrame: McpRequestContext = frame(MEMBER),
  ) {
    let reads = 0;
    let message: string | undefined;
    const question = () =>
      withConnectionForCurrentCall(
        { connectorKey: KEY, connectionId, source: "asking-connector" },
        async () => {
          reads += 1;
          await during();
          return "made-up-value";
        },
        asking,
      );
    const got = await mcpRequestContextStorage.run(callFrame, question).catch((error: unknown) => {
      expect(isConnectionUseDeniedError(error)).toBe(true);
      message = (error as Error).message;
      return "refused";
    });
    return { got, reads, message };
  }

  it("hands the connector what it reads only for its own key", async () => {
    const connection = await connect("workspace");
    expect(await use(connection.connectionId, PACKAGE)).toEqual({ got: "made-up-value", reads: 1 });
    expect(await use(connection.connectionId, "@example/other-connector")).toEqual({ got: "refused", reads: 0, message: REFUSED.message });
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason: "connector_does_not_own_key" });
  });

  it.each([
    ["of the application", "@cinatra-ai/host:external-mcp", "externalMcp"],
    ["saved for another connector", "@example/earlier-connector", KEY],
  ])("does not read with a connection %s that the person may use", async (_name, connectorPackageId, connectorKey) => {
    const connection = await insertNangoConnection({
      organizationId: OWN, connectorPackageId, connectorKey, connectionId: randomUUID(), ownerUserId: OWNER,
    });
    let reads = 0;
    const question = () =>
      withConnectionForCurrentCall(
        { connectorKey, connectionId: connection.connectionId, source: "asking-connector" },
        async () => (reads += 1),
        PACKAGE,
      );
    await expect(mcpRequestContextStorage.run(frame(OWNER), question)).rejects.toMatchObject({ connectionUseDenied: true });
    expect(reads).toBe(0);
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason: "connection_of_another_package" });
  });

  it("throws away what was read when the connection ends during the read", async () => {
    const connection = await connect("workspace");
    const during = () => softDeleteNangoConnection(connection.id);
    expect(await use(connection.connectionId, PACKAGE, during)).toEqual({ got: "refused", reads: 1, message: REFUSED.message });
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason: "no_recorded_owner" });
  });

  it("throws away what was read when the sharing ends during the read", async () => {
    const connection = await connect("workspace");
    const during = () =>
      writeExtensionAccessPolicy("connection", connection.id, {
        ...defaultAccessPolicyForKind("connection"),
        runListVisibility: ["owner"], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"],
      });
    expect(await use(connection.connectionId, PACKAGE, during)).toEqual({ got: "refused", reads: 1, message: REFUSED.message });
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason: "not_visible" });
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

  const actorFrame = (over: Partial<ActorContext>): ActorContext => ({
    principalType: "HumanUser", principalId: OWNER, organizationId: OWN, authSource: "agent", policyVersion: "test", ...over,
  });

  type Refused = [name: string, call: () => McpRequestContext | null, actor: ActorContext | null, reason: string];
  const run = () => randomUUID();
  const refusedKinds: Refused[] = [
    ["between agents", () => frame(OWNER, { a2aActorContext: { userId: OWNER, orgId: OWN } }), null, "not_a_person"],
    ["between agents inside an actor frame of the owner", () => frame(OWNER, { a2aActorContext: { userId: OWNER, orgId: OWN } }), actorFrame({}), "not_a_person"],
    ["inside an actor frame of the owner", () => frame(OWNER), actorFrame({}), "call_not_answered"],
    ["in an actor frame alone", () => null, actorFrame({}), "call_not_answered"],
    ["of a worker for the owner", () => null, actorFrame({ principalType: "InternalWorker", principalId: "run:made-up", runAsUserId: OWNER }), "call_not_answered"],
    ["with the token of a run", () => frame(OWNER, { delegatedActor: { delegation: "agent_run", userId: OWNER, orgId: OWN, platformRole: "member", runId: run(), oboCeiling: [] } }), null, "call_not_answered"],
    ["that names a run", () => frame(OWNER, { runId: run() }), null, "call_not_answered"],
    ["of a run attempt", () => frame(OWNER, { runAttempt: { runId: run(), resetGeneration: 0 } }), null, "call_not_answered"],
    ["with a verified run", () => frame(OWNER, { verifiedRunScopeId: run() }), null, "call_not_answered"],
    ["of the website widget", () => frame(OWNER, { delegatedActor: { delegation: "public_site_widget" } as McpRequestContext["delegatedActor"] }), null, "call_not_answered"],
  ];

  it.each(refusedKinds)("refuses a call %s", async (_name, call, actor, reason) => {
    const connection = await connect("owner");
    const question = () => ask(connection.connectionId, call());
    expect(await (actor ? withActorContext(actor, question) : question())).toEqual(REFUSED);
    expect(await records(connection)).toMatchObject([{ decision: "denied", reason, person: null }]);
  });

  it("refuses a transport that cannot be read, and names nobody", async () => {
    const connection = await connect("owner");
    const call = Object.defineProperty(frame(OWNER), "a2aActorContext", {
      get: () => {
        throw new Error("made-up failure");
      },
    });
    expect(await ask(connection.connectionId, call)).toEqual(REFUSED);
    expect(await records(connection)).toMatchObject([{ decision: "denied", reason: "decision_failed", person: null }]);
  });

  it("gives the one refusal for a question that carries nothing", async () => {
    const count = async () => (await db.query(
      `SELECT count(*)::int AS made FROM "${SCHEMA}".audit_events WHERE metadata->>'reason' = 'decision_failed' AND metadata->>'connectionId' = 'invalid (length 0)'`,
    )).rows[0].made as number;
    const before = await count();
    const question = () => enforceConnectionUseForCurrentCall(undefined as never);
    const error = await mcpRequestContextStorage.run(frame(OWNER), question).catch((failure: unknown) => failure);
    expect(isConnectionUseDeniedError(error)).toBe(true);
    expect(error).toMatchObject({ message: REFUSED.message });
    expect(await count()).toBe(before + 1);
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

  const RUN_REFUSED = {
    message:
      "This run uses no person's connection. A run uses a person's connection when that person started it in the app or in a chat, and a run on a schedule uses none.",
  };

  /** A run row as its creation left it, and the call its running attempt makes. */
  async function runCall(
    person: string,
    over: { humanPresent?: boolean | null; status?: string; attempt?: string; trigger?: string; startedByOther?: boolean; noAttempt?: boolean } = {},
  ) {
    const [runId, attempt] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO "${SCHEMA}".agent_runs (id, template_id, run_by, org_id, status, input_params, human_present, execution_attempt_id)
        VALUES ($1, $2, $3, $4, $5, '{}', $6, $7)`,
      [runId, "made-up-template", person, OWN, over.status ?? "running", over.humanPresent === undefined ? true : over.humanPresent, over.noAttempt ? null : attempt],
    );
    if (over.trigger) {
      await db.query(`INSERT INTO "${SCHEMA}".agent_run_triggers (run_id, trigger_type) VALUES ($1, $2)`, [runId, over.trigger]);
    }
    if (over.startedByOther) {
      await db.query(`UPDATE "${SCHEMA}".agent_run_triggers SET scheduled_at = now() WHERE run_id = $1`, [runId]);
    }
    return frame(person, {
      runId,
      delegatedActor: {
        delegation: "agent_run", userId: person, orgId: OWN, platformRole: "member", runId, oboCeiling: [],
        executionAttemptId: over.noAttempt ? undefined : (over.attempt ?? attempt),
      },
    });
  }

  type RunCase = [name: string, sharing: Sharing, person: string, over: Parameters<typeof runCall>[1], refused: string | null];
  const runCases: RunCase[] = [
    ["a run that the owner started uses the own connection", "owner", OWNER, {}, null],
    ["a run that a colleague started uses a shared one", "workspace", MEMBER, {}, null],
    ["a run of a colleague does not use one that is not shared", "owner", MEMBER, {}, "not_visible"],
    ["a run that no person started does not", "owner", OWNER, { humanPresent: null }, "run_not_started_by_person"],
    ["a run with an immediate trigger does", "owner", OWNER, { trigger: "immediate" }, null],
    ["a run that another than its person started at once does not", "owner", OWNER, { trigger: "immediate", startedByOther: true }, "run_on_a_schedule"],
    ["a run and a token that both name no attempt do not", "owner", OWNER, { noAttempt: true }, "call_not_answered"],
    ["a run scheduled for a time does not", "owner", OWNER, { trigger: "scheduled" }, "run_on_a_schedule"],
    ["a run on a recurring schedule does not", "owner", OWNER, { trigger: "recurring" }, "run_on_a_schedule"],
    ["a run that has ended does not", "owner", OWNER, { status: "completed" }, "call_not_answered"],
    ["a token of an earlier attempt does not", "owner", OWNER, { attempt: "earlier" }, "call_not_answered"],
  ];

  const READ = { got: "made-up-value", reads: 1 };
  const NOT_READ = { got: "refused", reads: 0, message: REFUSED.message };
  const NOT_READ_RUN = { got: "refused", reads: 0, message: RUN_REFUSED.message };
  /** The published ask, for the call of a run. */
  const useInRun = (connectionId: string, call: McpRequestContext, during?: () => Promise<unknown>) =>
    use(connectionId, PACKAGE, during, call);

  it.each(runCases)("%s", async (_name, sharing, person, over, refused) => {
    const connection = await connect(sharing);
    const call = await runCall(person, over);
    const got = await useInRun(connection.connectionId, call);
    expect(got).toEqual(refused ? (refused.startsWith("run_") ? NOT_READ_RUN : NOT_READ) : READ);
    const written = await records(connection);
    // One record for a refusal; an answered call is decided before the read and after it.
    expect(written).toHaveLength(refused ? 1 : 2);
    for (const record of written) {
      expect(record).toMatchObject({ decision: refused ? "denied" : "allowed", reason: refused, run: call.runId });
    }
  });

  it.each([
    ["ends", "UPDATE %s.agent_runs SET status = 'completed' WHERE id = $1", "call_not_answered", REFUSED],
    ["gets a schedule", "INSERT INTO %s.agent_run_triggers (run_id, trigger_type) VALUES ($1, 'scheduled')", "run_on_a_schedule", RUN_REFUSED],
  ] as const)("throws away what a run read when the run %s during the read", async (_name, change, reason, refusal) => {
    const connection = await connect("owner");
    const call = await runCall(OWNER);
    const during = () => db.query(change.replace("%s", `"${SCHEMA}"`), [call.runId]);
    expect(await useInRun(connection.connectionId, call, during)).toEqual({ got: "refused", reads: 1, message: refusal.message });
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason, run: call.runId });
  });

  /** As the executor of held calls runs a confirmed one. */
  const released = <T>(runId: string | undefined, fn: () => Promise<T>) =>
    runWithOutwardHoldRelease({ pendingCallId: randomUUID(), toolName: "made_up_tool", args: {}, runId }, fn);

  it("refuses the confirmed held call of a run, under a frame that would be answered without the release", async () => {
    const connection = await connect("owner");
    const call = await runCall(OWNER);
    expect(await released(call.runId, () => useInRun(connection.connectionId, call))).toEqual(NOT_READ);
    expect(await records(connection)).toEqual([expect.objectContaining({ decision: "denied", reason: "call_not_answered", run: call.runId })]);
    expect(await useInRun(connection.connectionId, call)).toEqual(READ);
  });

  it("refuses the confirmed held call of a chat", async () => {
    const connection = await connect("owner");
    expect(await released(undefined, () => use(connection.connectionId, PACKAGE, undefined, frame(OWNER)))).toEqual(NOT_READ);
    expect((await records(connection)).at(-1)).toMatchObject({ decision: "denied", reason: "call_not_answered" });
  });

  // A frame and its run have to agree on every part; each case changes one of them.
  type Twist = (call: McpRequestContext) => McpRequestContext;
  const token = (call: McpRequestContext, over: object) => ({ ...call.delegatedActor!, ...over }) as McpRequestContext["delegatedActor"];
  it.each<[string, Twist, string]>([
    ["whose transport does not say the person calls", (call) => ({ ...call, userIsCaller: false }), "person_is_not_the_caller"],
    ["whose transport names another person", (call) => ({ ...call, userId: MEMBER }), "call_not_answered"],
    ["whose transport names another organization", (call) => ({ ...call, orgId: OTHER }), "call_not_answered"],
    ["whose transport names another run", (call) => ({ ...call, runId: randomUUID() }), "call_not_answered"],
    ["for a person the run does not belong to", (call) => ({ ...call, userId: MEMBER, delegatedActor: token(call, { userId: MEMBER }) }), "call_not_answered"],
    ["for an organization the run does not belong to", (call) => ({ ...call, orgId: OTHER, delegatedActor: token(call, { orgId: OTHER }) }), "call_not_answered"],
  ])("refuses the call of a run %s", async (_name, twist, reason) => {
    const connection = await connect("workspace");
    const call = twist(await runCall(OWNER));
    expect(await useInRun(connection.connectionId, call)).toEqual(NOT_READ);
    expect(await records(connection)).toEqual([expect.objectContaining({ decision: "denied", reason })]);
  });

  it.each(["scheduled", "recurring"] as const)("a run whose %s schedule its person switches to immediate uses a connection", async (triggerType) => {
    const connection = await connect("owner");
    const call = await runCall(OWNER);
    const { createOrUpdateRunTrigger } = await import("@cinatra-ai/agents/trigger-store");
    await createOrUpdateRunTrigger({ runId: call.runId!, triggerType });
    expect(await useInRun(connection.connectionId, call)).toEqual(NOT_READ_RUN);
    await createOrUpdateRunTrigger({ runId: call.runId!, triggerType: "immediate" });
    expect(await useInRun(connection.connectionId, call)).toEqual(READ);
  });

  it("a run waiting for its time that its person starts now uses a connection, asked through the port", async () => {
    const connection = await connect("owner");
    // The agent of the run, open to the organization: a start asks for it.
    await db.query(`UPDATE "${SCHEMA}".agent_templates SET org_id = $1, owner_level = 'organization', owner_id = $1 WHERE id = 'made-up-template'`, [OWN]);
    const call = await runCall(OWNER, { status: "armed", trigger: "scheduled" });
    const { setRunTriggerForActor } = await import("@cinatra-ai/agents/trigger-service");
    expect(await setRunTriggerForActor({ userId: OWNER, source: "ui" }, { runId: call.runId!, triggerType: "immediate" })).toMatchObject({ ok: true });
    const { rows } = await db.query(`SELECT status FROM "${SCHEMA}".agent_runs WHERE id = $1`, [call.runId]);
    expect(rows).toEqual([{ status: "queued" }]);
    // As the worker takes it up.
    await db.query(`UPDATE "${SCHEMA}".agent_runs SET status = 'running' WHERE id = $1`, [call.runId]);

    const { providersForCaller } = await import("@/lib/extension-capabilities-registry");
    const [provider] = providersForCaller(
      "@cinatra-ai/host:instance-connection-gate",
      [{ impl: { withConnectionForCurrentCall } }],
      PACKAGE,
    );
    const port = provider!.impl as { withConnectionForCurrentCall: (input: unknown, read: () => Promise<string>) => Promise<string> };
    const got = mcpRequestContextStorage.run(call, () =>
      port.withConnectionForCurrentCall({ connectorKey: KEY, connectionId: connection.connectionId, source: "asking-connector" }, async () => "made-up-value"),
    );
    await expect(got).resolves.toBe("made-up-value");
  });

  it("records the refusal of each run, also for the same connection and reason", async () => {
    const connection = await connect("owner");
    const first = await runCall(OWNER, { humanPresent: null });
    const second = await runCall(OWNER, { humanPresent: null });
    await useInRun(connection.connectionId, first);
    await useInRun(connection.connectionId, second);
    expect((await records(connection)).map((r) => r.run).sort()).toEqual([first.runId, second.runId].sort());
  });
});

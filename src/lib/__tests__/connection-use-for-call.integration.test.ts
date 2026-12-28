/**
 * cinatra#7169 — who may use a saved connection, against a real database.
 *
 * One table: every kind of caller asks for the same connections, and the
 * answer is the same for all of them. Each kind comes in through the entry
 * point it has in the product:
 *   - a chat, a step of an agent run and an outside client call a tool of the
 *     MCP server over its HTTP handler, with a signed token of their own kind;
 *   - a connector queues a timed job through its jobs port for worker dispatch;
 *   - a recurring trigger starts a new run through the release worker;
 *   - a signed-in person has the session of the request.
 *
 * The jobs port, dispatch, trigger release, run creation and execution enqueue
 * are real, as are token checks, memberships, teams, policies and audit rows.
 * The queue keeps BullMQ entries in memory and Redis acknowledges the release
 * flag.
 * The test delivers jobs and supplies the running step and token in place of
 * the agent runtime. It also supplies the session, issuer's public keys and
 * a React cache that never forgets.
 *
 * The database is the suite's own (vitest/integration/7169.global-setup.ts).
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Entry = { name: string; data: { runId?: string }; id: string };
const h = vi.hoisted(() => ({
  session: null as null | { principalId: string; organizationId: string },
  queue: [] as Entry[],
}));

vi.mock("bullmq", async (original) => ({
  ...(await original<object>()),
  Queue: class {
    constructor(_name: string, readonly opts: { connection: unknown }) {}
    async waitUntilReady() {}
    async add(name: string, data: unknown, opts: { jobId?: string }) {
      const entry = { name, data: JSON.parse(JSON.stringify(data)), id: opts.jobId ?? randomUUID() };
      h.queue.push(entry);
      return entry;
    }
    async removeJobScheduler() {}
    async upsertJobScheduler() {}
  },
  Worker: class {
    on() { return this; }
    async waitUntilReady() {}
  },
}));
vi.mock("ioredis", () => ({
  default: class {
    on() { return this; }
    async set() { return "OK"; }
  },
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
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getActorContext: async () =>
    h.session
      ? { principalType: "HumanUser", ...h.session, authSource: "ui", policyVersion: "test" }
      : undefined,
}));

import { createMcpServerMount } from "@cinatra-ai/mcp-server";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { coreDelegatedChatAdmissionSnapshot } from "@cinatra-ai/mcp-server/core-delegated-chat-surface";
import { createRunStepToolPolicy, isRunExecutedSourceCurrent } from "@cinatra-ai/agents/store";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { insertNangoConnection, type NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";
import { installExtensionManifest, recordExtensionConnectorConnectionDeclaration } from "@cinatra-ai/extensions/lifecycle-primitive";
import { defaultAccessPolicyForKind } from "@cinatra-ai/extensions/install-access-contract";
import { writeExtensionAccessPolicy } from "@cinatra-ai/extensions/permissions-store";
import { issueAgentRunMcpActorToken, verifyAgentRunMcpActorToken } from "@/lib/agent-run-mcp-actor-token";
import { auth } from "@/lib/auth";
import { __dispatchBackgroundJobForS2Tests } from "@/lib/background-jobs";
import { issueChatMcpActorToken, verifyChatMcpActorToken } from "@/lib/chat-mcp-actor-token";
import * as gate from "@/lib/connection-use-gate";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { registerExtensionJobAccess } from "@/lib/extension-job-access";
import { registerExtensionJobDispatch } from "@/lib/extension-job-dispatch";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { firstScheduleId } from "../../../packages/agents/src/trigger-job-id";
import { outwardActionPolicyDdlSql } from "../../../migrations/core/core__0132_run-outward-action-policy-and-resume-claim.mjs";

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
const PACKAGE = "@fixture/instance-connector";
const CONNECTOR = "fixtureInstance";
const ORIGIN = "http://localhost:3000";
const STATED_RUN = randomUUID();
/** The run that the last call of an agent run belonged to. */
let lastRun = "";
const STEP = "ask";
/** The flow of an agent with one step. */
const FLOW = JSON.stringify({
  component_type: "Flow",
  id: "fixture-flow",
  name: "Fixture",
  nodes: [{ $component_ref: STEP }],
  $referenced_components: {
    [STEP]: { component_type: "ApiNode", id: STEP, name: "Ask", url: "https://step.example.test", http_method: "POST", data: {} },
  },
});

type Person = { userId: string; orgId: string };
type Answer = { allowed: true } | { refused: string };
type Ask = () => Promise<Answer>;

/** The decision, as a value that every entry point can carry back. */
const decide = (identity: NangoConnectionIdentity, source = "test"): Ask => async () => {
  try {
    const decision = await gate.enforceConnectionUseForCall({ identity, source, statedRunId: STATED_RUN });
    return { allowed: decision.allowed as true };
  } catch (err) {
    if (!(err instanceof gate.ConnectionUseDeniedError)) throw err;
    return { refused: err.message };
  }
};

/** Runs `ask` as the body of a tool of the MCP server, called with `token`. */
async function overMcp(token: string, ask: Ask): Promise<Answer> {
  let answer: Answer | undefined;
  const mount = createMcpServerMount({
    auth,
    getSession: async () => null,
    verifyDelegatedActorToken: async (input) =>
      (await verifyChatMcpActorToken(input)) ?? verifyAgentRunMcpActorToken(input),
    isRunExecutedSourceCurrent,
    loadDelegatedChatAdmissionSnapshot: async () => coreDelegatedChatAdmissionSnapshot(),
    registerCapabilities: (srv) => {
      srv.registerTool("artifacts_list", { description: "ask", inputSchema: z.object({}) }, async () => {
        answer = await ask();
        return { content: [{ type: "text", text: "asked" }] };
      });
    },
  });
  const response = await mount.TransportHandlers.POST(
    new Request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "artifacts_list", arguments: {} },
      }),
    }),
  );
  if (answer) return answer;
  // The server's own check of the caller refuses before the tool runs.
  const text = await response.text();
  if (text.includes("Authorization denied")) return { refused: text };
  throw new Error(`The tool was not reached: ${response.status} ${text}`);
}

const issuer = generateKeyPairSync("ed25519");
/** The token that an outside client gets when a person signs in to it. */
function outsideClientToken(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${part({ alg: "EdDSA", typ: "JWT", kid: X })}.${part({
    sub: userId,
    azp: "outside-client",
    scope: "mcp:connect",
    aud: `${ORIGIN}/api/mcp`,
    iss: `${ORIGIN}/api/auth`,
    iat: now,
    exp: now + 300,
  })}`;
  return `${input}.${sign(null, Buffer.from(input), issuer.privateKey).toString("base64url")}`;
}

async function insertRun(who: Person): Promise<string> {
  const runId = randomUUID();
  await db.query(
    `INSERT INTO "${SCHEMA}".agent_runs (id, template_id, org_id, status, input_params, run_by)
     VALUES ($1, $2, $3, 'armed', '{}', $4)`,
    [runId, `fixture-agent-${who.orgId}`, who.orgId, who.userId],
  );
  return runId;
}

/** Stand in for the running step. Both callers take the person from the run row. */
async function askFromRun(runId: string, ask: Ask): Promise<Answer> {
  const [attempt, contextId] = [randomUUID(), randomUUID()];
  lastRun = runId;
  const policy = createRunStepToolPolicy({ contextId, rawSource: FLOW });
  const { rows } = await db.query(
    `UPDATE "${SCHEMA}".agent_runs SET status = 'running', execution_attempt_id = $2, a2a_context_id = $3
     WHERE id = $1 RETURNING run_by, org_id`,
    [runId, attempt, contextId],
  );
  if (!rows[0]?.run_by) throw new Error(`Run ${runId} has no run_by`);
  const { run_by: userId, org_id: orgId } = rows[0];
  await db.query(
    `INSERT INTO "${SCHEMA}".agent_run_outward_action_policies (run_id, org_id, execution_attempt_id, policy)
     VALUES ($1, $2, $3, $4)`,
    [runId, orgId, attempt, JSON.stringify(policy)],
  );
  const token = issueAgentRunMcpActorToken({
    userId,
    orgId,
    delegation: "agent_run",
    runId,
    platformRole: "member",
    oboCeiling: [{ tier: "organization", id: orgId }],
    executionAttemptId: attempt,
    verifiedStepId: STEP,
    verifiedExecutedSource: {
      contextId,
      stepId: STEP,
      executionAttemptId: attempt,
      sourceSha256: policy.sourceSha256,
      executedSourceSha256: policy.executedSourceSha256,
      declarationSourceSha256: policy.declarationSourceSha256,
    },
  });
  return overMcp(token, ask);
}

/** Runs `ask` as a tool call of a step of a run that belongs to the person. */
async function inAgentRun(who: Person, ask: Ask): Promise<Answer> {
  return askFromRun(await insertRun(who), ask);
}

const deliver = (entry: Entry) => __dispatchBackgroundJobForS2Tests(entry as never);

/** Runs `ask` in the run that a tick of the person's schedule starts. */
async function inScheduledRun(who: Person, ask: Ask): Promise<Answer> {
  const runId = await insertRun(who);
  const scheduleId = firstScheduleId(runId);
  await db.query(
    `INSERT INTO "${SCHEMA}".agent_run_triggers (run_id, trigger_type, cron_expression, enabled, job_scheduler_id)
     VALUES ($1, 'recurring', '0 9 * * *', true, $2)`,
    [runId, scheduleId],
  );
  // The real release handler launches the copy and queues its execution.
  const start = h.queue.length;
  await deliver({ name: "agent-run-trigger-release", data: { runId }, id: `repeat:${scheduleId}:${Date.now()}` });
  const execution = h.queue.slice(start).find((entry) => entry.name === "agent-builder-execution");
  const copyId = execution?.data.runId;
  if (!copyId || copyId === runId) throw new Error("The schedule did not queue a new run.");
  return askFromRun(copyId, ask);
}

/** Runs `ask` as the worker of a timed job. The queue attaches the person. */
async function asJob(who: Person, ask: Ask): Promise<Answer> {
  let answer: Answer | undefined;
  const jobs = createExtensionHostContext(PACKAGE, ["jobs"]).jobs;
  jobs.registerWorker("ask", async () => { answer = await ask(); });
  const { id } = await withActorContext(
    {
      principalType: "HumanUser",
      principalId: who.userId,
      organizationId: who.orgId,
      authSource: "ui",
      policyVersion: "test",
    },
    () => jobs.enqueue("ask", {}, { delay: 60_000 }),
  );
  const entry = h.queue.find((job) => job.id === id);
  if (!entry) throw new Error("The connector did not queue its job.");
  await deliver(entry);
  return answer!;
}

/** The kinds of caller: how each comes in, and whether its call is one of a run. */
const CALLERS: Array<[string, { ofRun: boolean; ask: (who: Person, ask: Ask) => Promise<Answer> }]> = [
  [
    "a signed-in person",
    {
      ofRun: false,
      ask: async (who, ask) => {
        h.session = { principalId: who.userId, organizationId: who.orgId };
        return ask();
      },
    },
  ],
  [
    "a chat",
    { ofRun: false, ask: (who, ask) => overMcp(issueChatMcpActorToken({ ...who, platformRole: "member" } as never), ask) },
  ],
  [
    // A direct run and a scheduled copy each use their own stored owner.
    "an agent run",
    { ofRun: true, ask: inAgentRun },
  ],
  ["a connector's queued or timed job", { ofRun: false, ask: asJob }],
  ["an agent run that a schedule started", { ofRun: true, ask: inScheduledRun }],
  [
    // Its token names the person only: the organization is the one the person
    // is a member of, and none for a person of several.
    "an outside client",
    { ofRun: false, ask: (who, ask) => overMcp(outsideClientToken(who.userId), ask) },
  ],
];

type Connection = { ownerUserId?: string; organizationId?: string | null; openTo?: string };
const ADMINISTRATOR = "An administrator of the organization can give access.";
const OWNER_NAMED = `${OWNER} or an administrator of the organization can give access.`;

/** The answers, the same for every kind of caller. `null`: allowed. */
const ANSWERS: Array<[string, Person, Connection, string | null | RegExp]> = [
  ["a member, a connection open to the organization", { userId: MEMBER, orgId: OWN }, {}, null],
  ["a member of another organization", { userId: OUTSIDER, orgId: OTHER }, {}, ADMINISTRATOR],
  ["the owner, from another organization", { userId: BOTH, orgId: OTHER }, { ownerUserId: BOTH }, /./],
  ["the owner, a connection kept private", { userId: OWNER, orgId: OWN }, { openTo: "owner" }, null],
  ["a colleague, a connection kept private", { userId: MEMBER, orgId: OWN }, { openTo: "owner" }, OWNER_NAMED],
  ["a member of the team it is open to", { userId: TEAM_MEMBER, orgId: OWN }, { openTo: `team:${TEAM}` }, null],
  ["a member outside that team", { userId: MEMBER, orgId: OWN }, { openTo: `team:${TEAM}` }, OWNER_NAMED],
  ["the owner, a connection without an organization", { userId: OWNER, orgId: OWN }, { organizationId: null }, null],
  ["anybody else, that connection", { userId: MEMBER, orgId: OWN }, { organizationId: null }, ADMINISTRATOR],
];

let db: Client;

async function connection(asked: Connection = {}): Promise<NangoConnectionIdentity> {
  const identity = await insertNangoConnection({
    organizationId: OWN,
    connectorPackageId: PACKAGE,
    connectorKey: CONNECTOR,
    connectionId: `instance-${randomUUID()}`,
    ownerUserId: OWNER,
    ...asked,
  });
  const visibility = [asked.openTo ?? "workspace"];
  await writeExtensionAccessPolicy("connection", identity.id, {
    ...defaultAccessPolicyForKind("connection"),
    runListVisibility: visibility,
    runDataVisibility: visibility,
    runExecuteVisibility: visibility,
  } as never);
  return identity;
}

const records = async (where: string, value: string) =>
  (await db.query(`SELECT * FROM "${SCHEMA}".audit_events WHERE ${where} = $1 AND operation = 'use'`, [value])).rows;

describe.skipIf(!DB_URL)("who may use a saved connection", () => {
  beforeAll(async () => {
    db = new Client({ connectionString: DB_URL });
    await db.connect();
    const { rows } = await db.query(`SELECT current_database() AS name`);
    if (!rows[0].name.startsWith("connection_use_")) {
      throw new Error("This suite runs only in the database its own config creates for it.");
    }
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
    await replayStoreSchema(db, buildCreateStoreSchemaQueries(SCHEMA));

    await db.query(`SET search_path TO "${SCHEMA}"; ${outwardActionPolicyDdlSql}; RESET search_path`);

    // The connector is installed; without its row only the owner may use it.
    const install = { actor: { source: "fixture" }, reason: "fixture" };
    const { id } = await installExtensionManifest(
      {
        id: randomUUID(),
        packageName: PACKAGE,
        ownerLevel: "workspace",
        ownerId: "__platform__",
        organizationId: null,
        kind: "connector",
        source: {
          type: "verdaccio",
          registryUrl: "fixture",
          packageName: PACKAGE,
          version: "1.0.0",
          integrity: "fixture",
        },
        requiredInProd: false,
        dependencies: [],
        manifestHash: null,
      },
      install,
    );
    await recordExtensionConnectorConnectionDeclaration(id, { connectionKeys: [CONNECTOR] }, install);
    for (const user of [OWNER, MEMBER, TEAM_MEMBER, OUTSIDER, BOTH]) {
      await db.query(
        `INSERT INTO public."user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, false)`,
        [user, `${user}@example.test`],
      );
    }
    for (const [organization, members] of [
      [OWN, [OWNER, MEMBER, TEAM_MEMBER, BOTH]],
      [OTHER, [OUTSIDER, BOTH]],
    ] as const) {
      await db.query(
        `INSERT INTO public."organization"(id, slug, name, "createdAt") VALUES ($1, $1, $1, now())`,
        [organization],
      );
      for (const user of members) await addMember(organization, user);
    }
    await db.query(
      `INSERT INTO public."team"(id, "organizationId", name, slug, "createdAt") VALUES ($1, $2, $1, $1, now())`,
      [TEAM, OWN],
    );
    await db.query(`INSERT INTO public."teamMember"(id, "teamId", "userId") VALUES ($1, $2, $3)`, [
      randomUUID(), TEAM, TEAM_MEMBER,
    ]);

    for (const org of [OWN, OTHER]) {
      await db.query(
        `INSERT INTO "${SCHEMA}".agent_templates (id, name, package_name, source_nl, compiled_plan, input_schema,
          output_schema, approval_policy, org_id, owner_level, owner_id)
         VALUES ($1, 'Fixture', $2, '', '[]', '{}', '{}', '{}', $3, 'organization', $3)`,
        [`fixture-agent-${org}`, `@fixture/agent-${org}`, org],
      );
    }
    registerExtensionJobAccess();
    registerExtensionJobDispatch();
    // No development bypass: every token is checked.
    vi.stubEnv("A2A_DEV_BYPASS", "false");
    vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
    vi.stubGlobal("fetch", async (asked: string | URL | Request) => {
      const url = asked instanceof Request ? asked.url : String(asked);
      if (url !== `${ORIGIN}/api/auth/jwks`) throw new Error(`Unexpected request: ${url}`);
      return Response.json({
        keys: [{ ...issuer.publicKey.export({ format: "jwk" }), kid: X, alg: "EdDSA", use: "sig" }],
      });
    });
  });

  const addMember = (organization: string, user: string) =>
    db.query(
      `INSERT INTO public."member"(id, "organizationId", "userId", "createdAt", role) VALUES ($1, $2, $3, now(), 'member')`,
      [randomUUID(), organization, user],
    );

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await db?.end();
  });

  beforeEach(() => {
    h.session = null;
    h.queue.length = 0;
    // The decision for a call exists; without it nothing below is asked.
    expect(gate).toHaveProperty("enforceConnectionUseForCall");
  });

  describe.each(CALLERS)("%s", (_caller, { ofRun, ask }) => {
    it.each(ANSWERS)("%s", async (_who, who, asked, refusal) => {
      const answer = await ask(who, decide(await connection(asked)));
      if (refusal === null) return expect(answer).toEqual({ allowed: true });
      expect(answer).toEqual({
        refused: typeof refusal === "string" ? expect.stringContaining(refusal) : expect.stringMatching(refusal),
      });
      // The owner is named only to a member of the connection's organization.
      if (refusal !== OWNER_NAMED) expect(JSON.stringify(answer)).not.toContain(asked.ownerUserId ?? OWNER);
    });

    it("is recorded with the person, the organization and the run of the call itself", async () => {
      const refused = await connection();
      await ask({ userId: OUTSIDER, orgId: OTHER }, decide(refused));
      expect(await records("resource_id", refused.id)).toMatchObject([
        {
          organization_id: OWN,
          actor_principal_id: OUTSIDER,
          decision: "denied",
          run_id: ofRun ? lastRun : null,
          metadata: { reason: "cross_org", callOrganizationId: OTHER, statedRunId: STATED_RUN },
        },
      ]);
      const used = await connection();
      await ask({ userId: MEMBER, orgId: OWN }, decide(used));
      expect(await records("resource_id", used.id)).toMatchObject([
        {
          organization_id: OWN,
          actor_principal_id: MEMBER,
          decision: "allowed",
          run_id: ofRun ? lastRun : null,
          metadata: { statedRunId: STATED_RUN },
        },
      ]);
    });
  });

  it("refuses a person who is no member of the organization the call names", async () => {
    const who = { userId: OUTSIDER, orgId: OWN };
    const identity = await connection();
    for (const [caller, { ask }] of CALLERS.slice(0, 3)) {
      expect(await ask(who, decide(identity)), caller).toEqual({
        refused: expect.stringContaining(ADMINISTRATOR),
      });
    }
    // The dispatch of a job refuses such a person before the worker runs.
    await expect(asJob(who, decide(identity))).rejects.toThrow("no longer a member of its organisation");
  });

  it("refuses and records a call without a person or without an organization", async () => {
    for (const frame of [undefined, { userId: OWNER }, { orgId: OWN }]) {
      const identity = await connection();
      const ask = decide(identity);
      const answer = await (frame ? mcpRequestContextStorage.run(frame as never, ask) : ask());
      expect(answer).toEqual({ refused: expect.stringContaining("this call names none") });
      expect(await records("resource_id", identity.id)).toMatchObject([
        { decision: "denied", run_id: null, metadata: { reason: "no_actor", statedRunId: STATED_RUN } },
      ]);
    }
  });

  it.each([
    ["owner,admin", true],
    ["member, admin", true],
    ["guest,member", true],
    ["guest", false],
  ])("reads the stored membership role %j", async (role, isMember) => {
    const identity = await connection();
    const setRole = (value: string) =>
      db.query(`UPDATE public."member" SET role = $1 WHERE "organizationId" = $2 AND "userId" = $3`, [
        value, OWN, MEMBER,
      ]);
    await setRole(role);
    try {
      h.session = { principalId: MEMBER, organizationId: OWN };
      expect(await decide(identity)()).toEqual(
        isMember ? { allowed: true } : { refused: expect.stringContaining(ADMINISTRATOR) },
      );
    } finally {
      await setRole("member");
    }
  });

  it("reads the membership as it is now, not as an earlier use saw it", async () => {
    const identity = await connection();
    h.session = { principalId: MEMBER, organizationId: OWN };
    await expect(decide(identity)()).resolves.toEqual({ allowed: true });
    await db.query(`DELETE FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2`, [OWN, MEMBER]);
    try {
      await expect(decide(identity)()).resolves.toEqual({ refused: expect.stringContaining(ADMINISTRATOR) });
    } finally {
      await addMember(OWN, MEMBER);
    }
  });

  it("records the same refusal at most once per connection per process and minute", async () => {
    h.session = { principalId: OUTSIDER, organizationId: OTHER };
    const [first, second] = [await connection(), await connection()];
    for (const identity of [first, second, first]) await decide(identity)();
    expect(await records("resource_id", first.id)).toHaveLength(1);
    expect(await records("resource_id", second.id)).toHaveLength(1);
  });

  it("records the refusal of a connection that has no identity row", async () => {
    const [noCall, noRow] = [randomUUID(), randomUUID()];
    lastRun = randomUUID();
    const asked = {
      connectorKey: CONNECTOR, registrationId: randomUUID(), connectionId: "instance-1", statedRunId: STATED_RUN,
    };
    await expect(
      gate.refuseConnectionForCall({
        ...asked, call: null, source: noCall, reason: "switched_off", message: "Switched off.",
      }),
    ).rejects.toMatchObject({ connectionUseDenied: true, statusCode: 401, reason: "no_session" });
    await mcpRequestContextStorage.run({ userId: MEMBER, orgId: OWN, runId: lastRun } as never, async () => {
      const call = await gate.resolveConnectionCall();
      await expect(
        gate.refuseConnectionForCall({
          ...asked, call, source: noRow, reason: "no_recorded_owner", message: "Save it again.",
        }),
      ).rejects.toThrow("Save it again.");
    });
    const row = { resource_id: `connector:${CONNECTOR}`, decision: "denied" };
    expect(await records("metadata->>'source'", noCall)).toMatchObject([
      { ...row, run_id: null, metadata: { ...asked, reason: "switched_off" } },
    ]);
    expect(await records("metadata->>'source'", noRow)).toMatchObject([
      {
        ...row,
        organization_id: OWN,
        actor_principal_id: MEMBER,
        run_id: lastRun,
        metadata: { ...asked, reason: "no_recorded_owner" },
      },
    ]);
  });
});

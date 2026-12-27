// The job, claim, access decision, binding query, gates and status transitions
// run against a private schema. No application or Better Auth bootstrap needed.
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { triggerSchemaQueries } from "@/lib/trigger-schema";

const url = process.env.SUPABASE_DB_URL ?? "";
const schema = "fire_" + randomUUID().replaceAll("-", "");
const client = new Client({ connectionString: url });
const audit = vi.fn();
const enqueue = vi.fn();
const gate = vi.fn();
const projectGrants = [{ projectId: "project", effectiveRole: "write" as const }];
const grants = vi.fn(async () => ({ teamIds: [] as string[], projectGrants }));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: { getStore: () => undefined } }));
vi.mock("@cinatra-ai/a2a", () => ({ expireRunStream: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: grants, resolveOrgRoleForUser: async () => "member",
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/authz", async (original) => ({ ...await original<object>(), logAuditEvent: audit }));
vi.mock("@/lib/better-auth-db", () => ({ readUserIsPlatformAdmin: async () => false }));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionInstalledBy: async () => null, readExtensionCoOwners: async () => [],
}));
vi.mock("@/lib/agent-run-enqueue", () => ({ enqueueAgentRun: enqueue }));
vi.mock("@/lib/background-jobs", () => ({ getRedisConnection: async () => ({ set: gate }) }));
vi.mock("@/lib/pm-integration-providers", () => ({ readRunTriggerPmState: async () => ({ kind: "no-link" }) }));
vi.mock("@/lib/org-write/dispatch-freeze", () => ({ readOrgArchivedAtForDispatch: async () => false }));
vi.mock("@/lib/org-write/agent-run-authority-mint", () => ({ mintTriggerReleaseAuthority: () => ({ orgId: "org" }) }));
vi.mock("@/lib/org-write/run-creation-authority", () => ({ resolveRunCreationAuthority: vi.fn() }));
vi.mock("../recommendation-hold", () => ({ maybeHoldRunForRecommendation: vi.fn() }));
vi.mock("../lifecycle-part-outbox", () => ({ emitLifecycleMomentOpened: vi.fn() }));
vi.mock("../run-wait-notifier", () => ({ dispatchRunWaitTransition: vi.fn() }));
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: vi.fn() }));
// Supply a real transaction without the unrelated public organization tables.
vi.mock("../org-write-run-seam", async () => {
  const { db } = await import("../db");
  return { guardedRunWrite: (_authority: unknown, _options: unknown, write: Parameters<typeof db.transaction>[0]) =>
    db.transaction(write) };
});

async function insertRun(id: string, status: string) {
  await client.query(`INSERT INTO ${schema}.agent_runs (id, org_id, status) VALUES ($1, 'org', $2)`, [id, status]);
  return readRun(id);
}
async function readRun(id: string) {
  const { rows } = await client.query(`SELECT id, org_id AS "orgId", status FROM ${schema}.agent_runs WHERE id = $1`, [id]);
  return rows[0] && { ...rows[0], templateId: "tpl", runBy: "person", lifecycleMoment: null };
}
vi.mock("../store", async () => ({
  transitionRunStatus: (await import("../run-transition")).transitionRunStatus,
  RunTransitionError: (await import("../run-status")).RunTransitionError,
  readAgentRunById: readRun,
  createAgentRunPendingInput: () => insertRun("copy", "pending_input"),
  readAgentTemplateById: async () => ({
    id: "tpl", ownerLevel: "user", ownerId: "other", creatorId: "other",
    agentAuthPolicy: {
      runExecuteVisibility: ["team:blue"], runListVisibility: ["owner"],
      runDataVisibility: ["owner"], allowRunSharing: false,
    },
  }),
}));

describe.skipIf(!url || isPlaceholderDbUrl(url))("schedule fire access", () => {
  let fire: typeof import("../trigger-release-job").runAgentRunTriggerReleaseJob;
  let triggers: typeof import("../trigger-store");
  beforeAll(async () => {
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    await client.connect();
    await client.query(`
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.agent_runs (
        id text PRIMARY KEY, org_id text, status text, execution_leg integer,
        execution_seconds_left double precision, human_wait_attempt_id text,
        pause_generation bigint DEFAULT 0, pause_claim_token text, pause_claim_phase text,
        pause_claim_expires_at timestamptz, pause_send_alive_at timestamptz
      );
      CREATE TABLE ${schema}.project_agent_template_bindings (
        agent_template_id text, project_id text, visibility text
      )`);
    for (const statement of triggerSchemaQueries(schema)) await client.query(statement.text);
    triggers = await import("../trigger-store");
    fire = (await import("../trigger-release-job")).runAgentRunTriggerReleaseJob;
  }, 60_000);

  afterAll(async () => {
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      vi.unstubAllEnvs();
      await client.end();
    }
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await client.query(`TRUNCATE ${schema}.agent_runs, ${schema}.project_agent_template_bindings CASCADE`);
  });

  async function schedule(kind: "scheduled" | "recurring", status: string) {
    await insertRun("source", status);
    const jobSchedulerId = "trigger-release-source";
    await triggers.createOrUpdateRunTrigger({ runId: "source", triggerType: kind, jobSchedulerId });
    return () => fire({ runId: "source" }, kind === "scheduled" ? jobSchedulerId : `repeat:${jobSchedulerId}:123`);
  }

  for (const kind of ["scheduled", "recurring"] as const) {
    for (const status of ["queued", "pending_approval", "armed", "completed"]) {
      it.each(["yes", "no", "unreadable"])(kind + " / " + status + " / %s", async (answer) => {
        const run = await schedule(kind, status);
        const repeated = kind === "recurring";
        const checked = !(repeated && status === "pending_approval");
        const allowed = checked && answer === "yes";
        const copy = repeated && allowed;
        const release = !repeated && allowed;
        const dispatch = copy || (release && (status === "armed" || status === "queued"));
        if (answer === "yes") {
          await client.query(`INSERT INTO ${schema}.project_agent_template_bindings VALUES ('tpl','project','visible')`);
        }
        if (answer === "unreadable") {
          await client.query(`ALTER TABLE ${schema}.project_agent_template_bindings RENAME TO unavailable`);
          try {
            if (checked) await expect(run()).rejects.toThrow(/project_agent_template_bindings/);
            else await run();
          } finally {
            await client.query(`ALTER TABLE ${schema}.unavailable RENAME TO project_agent_template_bindings`);
          }
        } else {
          await run();
        }
        expect(grants).toHaveBeenCalledTimes(checked ? 1 : 0);
        expect(audit.mock.calls.filter(([e]) => e.decision === "denied" && e.resourceType === "agent_run"))
          .toHaveLength(checked && answer === "no" ? 1 : 0);
        expect((await readRun("source")).status).toBe(release && status === "armed" ? "queued" : status);
        const trigger = await triggers.readRunTriggerByRunId("source");
        expect(trigger).toMatchObject({
          releasedAt: release ? expect.any(Date) : null,
          lastFiredAt: copy ? expect.any(Date) : null,
          enabled: true,
        });
        expect((await readRun("copy"))?.status).toBe(copy ? "queued" : undefined);
        if (copy) expect((await triggers.readRunTriggerByRunId("copy"))?.releasedAt).toBeInstanceOf(Date);
        expect(gate).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(enqueue).toHaveBeenCalledTimes(dispatch ? 1 : 0);
        if (dispatch) expect(enqueue.mock.calls[0]?.[0]).toEqual({ runId: copy ? "copy" : "source" });
      });
    }
  }

  it("keeps listings closed and allows direct team access when bindings cannot be read", async () => {
    const run = await schedule("scheduled", "armed");
    const { resolveAgentProjectAccess } = await import("@/lib/authz/agent-project-access");
    await client.query(`ALTER TABLE ${schema}.project_agent_template_bindings RENAME TO unavailable`);
    try {
      expect(await resolveAgentProjectAccess("tpl", { projectGrants })).toEqual({ granted: false });
      grants.mockResolvedValueOnce({ teamIds: ["blue"], projectGrants });
      await run();
      expect((await readRun("source")).status).toBe("queued");
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      await client.query(`ALTER TABLE ${schema}.unavailable RENAME TO project_agent_template_bindings`);
    }
  });

  it("preserves a setup pause committed after the job read queued and before it decides release", async () => {
    const run = await schedule("scheduled", "queued");
    grants.mockImplementationOnce(async () => {
      const { transitionRunStatus } = await import("../run-transition");
      // The write seam of this suite opens a plain transaction and reads only the organization.
      await transitionRunStatus("source", "queued", "pending_approval", undefined, { orgId: "org" } as never);
      return { teamIds: [], projectGrants: [] };
    });
    await run();
    expect((await readRun("source")).status).toBe("pending_approval");
    expect((await triggers.readRunTriggerByRunId("source"))?.releasedAt).toBeNull();
    expect(gate).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

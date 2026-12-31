// cinatra#8895 — the three limits on submissions, on Postgres and through the tools the chat calls:
// an agent, a skill and an artifact type count together, an empty limit is no limit, and two calls
// at the same moment never pass a limit that has room for one.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ duringCheck: null as null | (() => Promise<void>), blockers: [] as unknown[] }));
vi.mock("../agent-creation-review", () => ({
  handleAgentCreationReview: vi.fn(async () => {
    await hooks.duringCheck?.();
    return { ok: true, blockers: hooks.blockers, warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };
  }),
}));

import { ensurePostgresSchema } from "@/lib/database";
import { handleAgentCreationRequestEdit, handleAgentCreationRequestPropose } from "../mcp/agent-creation-request-handlers";
import { createExtensionCreationRequestHandlers } from "../mcp/extension-creation-request-handlers";

const KINDS = ["agent", "skill", "artifact"] as const;
type Kind = (typeof KINDS)[number];
type Answer = { code?: string; limit?: string; max?: number; error?: string; retryAfter?: string };
type Limits = { openPerPerson?: number; openInOrganization?: number; checksPerPersonIn24Hours?: number };

const schema = (process.env.SUPABASE_SCHEMA?.trim() || "cinatra").replaceAll('"', '""');
const SETTING = "connector_config:extension_submissions";
const url = process.env.CINATRA_TEST_DB_URL;
const other = createExtensionCreationRequestHandlers({
  checkFiles: async (kind) => {
    await hooks.duringCheck?.();
    return hooks.blockers.length
      ? { ok: false, refusals: [{ rule: "made.up", detail: "refused" }] }
      : ({ ok: true, packageName: `@quarry/tide-${kind}`, packageVersion: "0.1.0" } as never);
  },
});

let pool: Pool;
let org: string;
let settingBefore: string | undefined;
const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const setLimits = (limits: Limits) =>
  sql(`INSERT INTO "${schema}"."metadata" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [
    SETTING,
    JSON.stringify(limits),
  ]);
const request = (primitiveName: string, input: unknown, userId: string) =>
  ({
    primitiveName, input, mode: "deterministic",
    actor: { actorType: "human", source: "ui", userId, orgId: org, organizationId: org, platformRole: "member" },
  }) as never;

/** Send one submission of a kind; the answer's code is undefined when it was stored. */
async function submit(kind: Kind, userId = "user-fennel"): Promise<Answer> {
  if (kind !== "agent") return (await other[`${kind}_creation_request_propose`]!(request("", { files: [] }, userId))) as Answer;
  const slug = `tide-${randomUUID().slice(0, 8)}-agent`;
  return (await handleAgentCreationRequestPropose(
    request("agent_creation_request_propose", {
      packageSlug: slug, packageName: `@quarry/${slug}`, packageVersion: "0.1.0", skillMd: null,
      oas: { agentspec_version: "26.1.0", component_type: "Flow", name: slug },
      packageJson: { name: `@quarry/${slug}`, version: "0.1.0", license: "MIT" },
    }, userId),
  )) as Answer;
}
const openCount = async () =>
  Number(
    (
      await sql(
        `SELECT (SELECT count(*) FROM "${schema}"."agent_creation_request" WHERE org_id = $1 AND status = 'proposed')
           + (SELECT count(*) FROM "${schema}"."extension_creation_request" WHERE org_id = $1 AND status = 'proposed') AS n`,
        [org],
      )
    )[0].n,
  );
const rejectAll = async () => {
  for (const table of ["agent_creation_request", "extension_creation_request"]) {
    await sql(`UPDATE "${schema}"."${table}" SET status = 'rejected' WHERE org_id = $1`, [org]);
  }
};

describe.skipIf(!url)("cinatra#8895 — the limits on submissions of every kind", () => {
  beforeAll(async () => {
    ensurePostgresSchema();
    pool = new Pool({ connectionString: url });
    settingBefore = (await sql(`SELECT value FROM "${schema}"."metadata" WHERE key = $1`, [SETTING]))[0]?.value;
  });
  afterAll(async () => {
    await sql(`DELETE FROM "${schema}"."metadata" WHERE key = $1`, [SETTING]);
    if (settingBefore !== undefined) await sql(`INSERT INTO "${schema}"."metadata" (key, value) VALUES ($1, $2)`, [SETTING, settingBefore]);
    await pool.end();
  });
  beforeEach(async () => {
    org = `org-${randomUUID()}`;
    hooks.duringCheck = null;
    hooks.blockers = [];
    await sql(`DELETE FROM "${schema}"."metadata" WHERE key = $1`, [SETTING]);
  });

  it("a new instance has no limit: more pass than any limit there was", async () => {
    for (let i = 0; i < 27; i++) expect((await submit(KINDS[i % 3]!)).code, `submission ${i + 1}`).toBeUndefined();
    expect(await openCount()).toBe(27);
  });

  it("open submissions per person: the three kinds count together, and the next one is refused with the sentence", async () => {
    await setLimits({ openPerPerson: 3 });
    for (const kind of KINDS) expect((await submit(kind)).code, kind).toBeUndefined();
    for (const kind of KINDS) {
      expect(await submit(kind), kind).toEqual({
        code: "extension_submission_limit_reached", limit: "openPerPerson", max: 3,
        error:
          'The limit "Open submissions per person" is reached: one person can have at most 3 submissions waiting for a decision at ' +
          "the same time. Wait until an administrator approves or rejects one of yours, then send this again. An administrator can change this limit.",
      });
    }
    // Another person has room, and a decision frees a place.
    expect((await submit("skill", "user-moss")).code).toBeUndefined();
    await rejectAll();
    expect((await submit("agent")).code).toBeUndefined();
  });

  it("open submissions in the organization: the kinds and the people count together", async () => {
    await setLimits({ openInOrganization: 3 });
    for (const [i, kind] of KINDS.entries()) expect((await submit(kind, `user-${i}`)).code, kind).toBeUndefined();
    for (const kind of KINDS) {
      expect(await submit(kind), kind).toEqual({
        code: "extension_submission_limit_reached", limit: "openInOrganization", max: 3,
        error:
          'The limit "Open submissions in the organization" is reached: all people together can have at most 3 submissions waiting for ' +
          "a decision at the same time. Wait until an administrator approves or rejects one of them, then send this again. An administrator can change this limit.",
      });
    }
    org = `org-${randomUUID()}`;
    expect((await submit("agent")).code, "another organization").toBeUndefined();
  });

  it("automatic checks per person in 24 hours: every kind, a refused check and a change count, and the answer says when there is room", async () => {
    await setLimits({ checksPerPersonIn24Hours: 5 });
    for (const kind of KINDS) expect((await submit(kind)).code, kind).toBeUndefined();
    hooks.blockers = [{ source: "rule-check", severity: "blocker", code: "made_up", message: "refused" }];
    expect((await submit("agent")).code).toBe("review_blocked");
    hooks.blockers = [];
    // A change of a rejected submission is the fifth check.
    await rejectAll();
    const [{ id }] = await sql(`SELECT id FROM "${schema}"."extension_creation_request" WHERE org_id = $1 AND kind = 'skill'`, [org]);
    expect(((await other.skill_creation_request_edit!(request("", { id, files: [] }, "user-fennel"))) as Answer).error).toBeUndefined();
    for (const kind of KINDS) {
      const answer = await submit(kind);
      expect(answer, kind).toMatchObject({ code: "extension_submission_limit_reached", limit: "checksPerPersonIn24Hours", max: 5 });
      expect(answer.error).toBe(
        'The limit "Automatic checks per person in 24 hours" is reached: one person can run at most 5 checks in 24 hours, and every ' +
          `submission and every change runs one. Send this again after ${answer.retryAfter!.slice(0, 16).replace("T", " ")} UTC. An administrator can change this limit.`,
      );
      expect(Date.parse(answer.retryAfter!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    }
    const [agent] = await sql(`SELECT id FROM "${schema}"."agent_creation_request" WHERE org_id = $1`, [org]);
    const edit = (await handleAgentCreationRequestEdit(
      request("agent_creation_request_edit", { id: agent.id, packageVersion: "0.2.0" }, "user-fennel"),
    )) as Answer;
    expect(edit.limit).toBe("checksPerPersonIn24Hours");
    // The oldest check leaves the 24 hours: room for one.
    await sql(
      `UPDATE "${schema}"."extension_submission_check" SET started_at = started_at - interval '24 hours'
WHERE id = (SELECT id FROM "${schema}"."extension_submission_check" WHERE org_id = $1 ORDER BY started_at LIMIT 1)`,
      [org],
    );
    expect((await submit("skill")).code).toBeUndefined();
    expect((await submit("skill")).limit).toBe("checksPerPersonIn24Hours");
  });

  const pairs: Array<[Kind, Kind]> = [["agent", "agent"], ["agent", "skill"], ["skill", "artifact"], ["artifact", "artifact"]];
  const oneRoom: Limits[] = [{ openPerPerson: 1 }, { openInOrganization: 1 }, { checksPerPersonIn24Hours: 1 }];
  it.each(pairs.flatMap((pair) => oneRoom.map((limits) => [...pair, limits] as const)))(
    "two at the same moment, %s and %s, with room for one: %o",
    async (first, second, limits) => {
      await setLimits(limits);
      for (let round = 0; round < 5; round++) {
        org = `org-${randomUUID()}`;
        // A passed check goes on only when the other call has its answer or is in its check too.
        let reached = 0;
        let open!: () => void;
        const both = new Promise<void>((resolve) => (open = resolve));
        const arrive = () => void (++reached === 2 && open());
        hooks.duringCheck = async () => {
          arrive();
          await both;
        };
        const send = async (kind: Kind) => {
          const answer = await submit(kind);
          if (answer.code) arrive();
          return answer;
        };
        const answers = await Promise.all([send(first), send(second)]);
        expect(answers.map((a) => a.limit).filter(Boolean)).toEqual(Object.keys(limits));
        expect(await openCount()).toBe(1);
      }
    },
  );

  it("two at the same moment while another process holds the lock both wait, and one passes", async () => {
    await setLimits({ openInOrganization: 1 });
    const holder = await pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('cinatra-extension-submissions'), hashtext($1))", [org]);
    let done = 0;
    const calls = [submit("skill"), submit("artifact")].map((call) => call.finally(() => done++));
    await vi.waitFor(async () => {
      const [{ n }] = await sql("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      expect(n).toBeGreaterThanOrEqual(2);
    });
    expect(done).toBe(0);
    await holder.query("COMMIT");
    holder.release();
    expect((await Promise.all(calls)).filter((a) => a.limit === "openInOrganization")).toHaveLength(1);
    expect(await openCount()).toBe(1);
  });

  it("a check without a submission gives its place back at once", async () => {
    await setLimits({ openPerPerson: 1 });
    for (const kind of KINDS) {
      hooks.blockers = [{ source: "rule-check", severity: "blocker", code: "made_up", message: "refused" }];
      expect((await submit(kind)).error, kind).toBeDefined();
      hooks.blockers = [];
      hooks.duringCheck = async () => {
        throw new Error("the check broke");
      };
      if (kind !== "agent") await expect(submit(kind)).rejects.toThrow("the check broke");
      hooks.duringCheck = null;
    }
    expect((await submit("agent")).code).toBeUndefined();
  });

  it.each(KINDS)("a check that outlives its place stores nothing: %s", async (kind) => {
    await setLimits({ openPerPerson: 1 });
    hooks.duringCheck = async () => {
      await sql(`UPDATE "${schema}"."extension_submission_check" SET running_until = clock_timestamp() - interval '1 hour' WHERE org_id = $1`, [org]);
    };
    expect(await submit(kind)).toEqual({
      code: "extension_submission_check_too_long",
      error: "Nothing was saved, because the automatic check took too long. Send this again.",
    });
    expect(await openCount()).toBe(0);
  });

  it("a stored limit that cannot be read is an error, never no limit", async () => {
    for (const value of ['{"openPerPerson":0}', '{"openPerPerson":"5"}', '{"openPerPerson":2.5}', "[]"]) {
      await sql(`INSERT INTO "${schema}"."metadata" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SETTING, value]);
      await expect(submit("skill"), value).rejects.toThrow(/cannot be read/);
    }
    expect(await openCount()).toBe(0);
    await setLimits({ openPerPerson: null } as never);
    expect((await submit("skill")).code).toBeUndefined();
  });
});

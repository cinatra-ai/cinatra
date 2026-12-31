// cinatra#8895 — the three limits on submissions, on Postgres and through the tools the chat calls:
// an agent, a skill and an artifact type count together, an empty limit is no limit, and no two
// writers that add to a count ever pass a limit that has room for one, however long one of them waits.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The limits hold for the whole instance, so this file has a schema of its own: other files that
// run at the same moment would stand under them too.
const schema = vi.hoisted(() => (process.env.SUPABASE_SCHEMA = `limits_8895_${crypto.randomUUID().replaceAll("-", "")}`));
const hooks = vi.hoisted(() => ({ duringCheck: null as null | (() => Promise<void>), blockers: [] as unknown[], ran: 0, refusedAtTheWrite: false, wrong: [] as unknown[], check: () => {} }));
vi.mock("../agent-creation-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-creation-review")>()),
  handleAgentCreationReview: vi.fn(async () => {
    hooks.check();
    await hooks.duringCheck?.();
    return { ok: true, blockers: hooks.blockers, warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };
  }),
}));

import { decideAgentCreationRequestCas } from "@/lib/agent-creation-requests-store";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";
import { handleAgentCreationRequestEdit, handleAgentCreationRequestPropose } from "../mcp/agent-creation-request-handlers";
import { createExtensionCreationRequestHandlers } from "../mcp/extension-creation-request-handlers";

const KINDS = ["agent", "skill", "artifact"] as const;
type Kind = (typeof KINDS)[number];
type Answer = { code?: string; limit?: string; max?: number; error?: string; retryAfter?: string };
type Limits = { openPerPerson?: number; openInOrganization?: number; checksPerPersonIn24Hours?: number };

const SETTING = "connector_config:extension_submissions";
const url = process.env.CINATRA_TEST_DB_URL;
const checkFiles: NonNullable<Parameters<typeof createExtensionCreationRequestHandlers>[0]>["checkFiles"] = async (kind) => {
  hooks.check();
  await hooks.duringCheck?.();
  return hooks.blockers.length
    ? { ok: false, refusals: [{ rule: "made.up", detail: "refused" }] }
    : ({ ok: true, packageName: `@quarry/tide-${kind}`, packageVersion: "0.1.0" } as never);
};
const other = createExtensionCreationRequestHandlers({ checkFiles });

let pool: Pool;
let org: string;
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

const oneCall = new AsyncLocalStorage<{ ran: number }>();
hooks.check = () => {
  hooks.ran++;
  oneCall.getStore()!.ran++;
};
/**
 * Every submission and every change of this file goes through here, also those at the same moment:
 * its own check ran once, or not at all when a limit or a damaged setting refuses it at the start.
 */
async function atItsCost(send: () => Promise<unknown>): Promise<Answer> {
  const call = { ran: 0 };
  let free = false;
  try {
    const answer = (await oneCall.run(call, send)) as Answer;
    free = answer.limit !== undefined && !hooks.refusedAtTheWrite;
    return answer;
  } catch (error) {
    free = /The stored limit/.test(String(error));
    throw error;
  } finally {
    // Read after the test, so that no expected failure of a call hides it.
    if (call.ran !== (free ? 0 : 1)) hooks.wrong.push({ ran: call.ran, free });
  }
}
/** Send one submission of a kind; the answer's code is undefined when it was stored. */
async function submit(
  kind: Kind,
  userId = "user-fennel",
  through: { propose: typeof handleAgentCreationRequestPropose; other: typeof other } = { propose: handleAgentCreationRequestPropose, other },
): Promise<Answer> {
  if (kind !== "agent") return atItsCost(() => through.other[`${kind}_creation_request_propose`]!(request("", { files: [] }, userId)));
  const slug = `tide-${randomUUID().slice(0, 8)}-agent`;
  return atItsCost(() => through.propose(
    request("agent_creation_request_propose", {
      packageSlug: slug, packageName: `@quarry/${slug}`, packageVersion: "0.1.0", skillMd: null,
      oas: { agentspec_version: "26.1.0", component_type: "Flow", name: slug },
      packageJson: { name: `@quarry/${slug}`, version: "0.1.0", license: "MIT" },
    }, userId),
  ));
}
/** Change a rejected submission, which sends it for approval again. */
async function change(kind: Kind, id: string, userId = "user-fennel"): Promise<Answer> {
  if (kind !== "agent") return atItsCost(() => other[`${kind}_creation_request_edit`]!(request("", { id, files: [] }, userId)));
  return atItsCost(() => handleAgentCreationRequestEdit(request("agent_creation_request_edit", { id, packageVersion: "0.2.0" }, userId)));
}
const tableOf = (kind: Kind) => `"${schema}"."${kind === "agent" ? "agent" : "extension"}_creation_request"`;
const openCount = async () =>
  Number(
    (
      await sql(
        `SELECT (SELECT count(*) FROM ${tableOf("agent")} WHERE org_id = $1 AND status = 'proposed')
           + (SELECT count(*) FROM ${tableOf("skill")} WHERE org_id = $1 AND status = 'proposed') AS n`,
        [org],
      )
    )[0].n,
  );
const checkCount = async () => (await sql(`SELECT count(*)::int AS n FROM "${schema}"."extension_submission_check" WHERE org_id = $1`, [org]))[0].n as number;
/** Send what a limit refuses: no automatic check runs and none is counted. */
async function refusedAtOnce<T>(send: () => Promise<T>): Promise<T> {
  const before = await checkCount();
  let ran = 0;
  hooks.duringCheck = async () => void ran++;
  const answer = await send();
  hooks.duringCheck = null;
  expect([ran, await checkCount()], "checks that ran, checks that are counted").toEqual([0, before]);
  return answer;
}
const rejectAll = async () => {
  for (const kind of ["agent", "skill"] as const) await sql(`UPDATE ${tableOf(kind)} SET status = 'rejected' WHERE org_id = $1`, [org]);
};

/** Everything that adds to a count: a new submission and a change of a rejected one, of every kind. */
const WRITERS = KINDS.flatMap((kind) => [`new ${kind}`, `changed ${kind}`] as const);
type Writer = (typeof WRITERS)[number];
/** Make the writer ready; what it returns sends it. */
async function ready(writer: Writer, userId: string): Promise<() => Promise<Answer>> {
  const [act, kind] = writer.split(" ") as ["new" | "changed", Kind];
  if (act === "new") return () => submit(kind, userId);
  expect((await submit(kind, userId)).code).toBeUndefined();
  const [{ id }] = await sql(`UPDATE ${tableOf(kind)} SET status = 'rejected' WHERE org_id = $1 AND author_id = $2 AND status = 'proposed' RETURNING id`, [
    org,
    userId,
  ]);
  return () => change(kind, id, userId);
}
/** Hold what `text` locks in a session of its own. */
async function hold(text: string, values: unknown[]) {
  const session = await pool.connect();
  await session.query("BEGIN");
  await session.query(text, values);
  const pid = Number((await session.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
  return {
    /** How many sessions wait for this one. */
    waiting: async () => (await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [pid]))[0].n as number,
    release: async () => {
      await session.query("COMMIT");
      session.release();
    },
  };
}
const holdOrganization = () => hold("SELECT pg_advisory_xact_lock(hashtext('cinatra-extension-submissions'), hashtext($1))", [org]);
const soon = { timeout: 10_000, interval: 20 };

describe.skipIf(!url)("cinatra#8895 — the limits on submissions of every kind", () => {
  /** Set once the schema is this run's own: only then is it dropped. */
  let created = false;
  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    // The replay leaves the tables that every schema shares as they are.
    await sql(`CREATE SCHEMA "${schema}"`);
    created = true;
    await replayStoreSchema(pool, buildCreateStoreSchemaQueries(schema));
    globalThis.__cinatraPostgresSchemaInitialized = true;
    // Each check and each submission that is written: does the session that writes it hold the lock of the organization?
    await sql(`
CREATE TABLE "${schema}"."write_seen" (id serial, org_id text, written text, locked boolean);
CREATE FUNCTION "${schema}"."see_write"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO "${schema}"."write_seen" (org_id, written, locked) VALUES (NEW.org_id, TG_TABLE_NAME, EXISTS (
    SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
      AND objid = (hashtext(NEW.org_id)::bigint & 4294967295)::oid));
  RETURN NEW;
END $$;
CREATE TRIGGER see_new BEFORE INSERT ON "${schema}"."extension_submission_check" FOR EACH ROW EXECUTE FUNCTION "${schema}"."see_write"();
${(["agent", "skill"] as const)
  .map(
    (kind) => `
CREATE TRIGGER see_new BEFORE INSERT ON ${tableOf(kind)} FOR EACH ROW EXECUTE FUNCTION "${schema}"."see_write"();
CREATE TRIGGER see_changed BEFORE UPDATE ON ${tableOf(kind)} FOR EACH ROW
  WHEN (OLD.status <> 'proposed' AND NEW.status = 'proposed') EXECUTE FUNCTION "${schema}"."see_write"();`,
  )
  .join("")}`);
  });
  afterAll(async () => {
    if (created) await sql(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    globalThis.__cinatraPostgresSchemaInitialized = undefined;
    await pool.end();
  });
  beforeEach(async () => {
    org = `org-${randomUUID()}`;
    hooks.duringCheck = null;
    hooks.blockers = [];
    hooks.ran = 0;
    hooks.refusedAtTheWrite = false;
    await sql(`DELETE FROM "${schema}"."write_seen"`);
    await sql(`DELETE FROM "${schema}"."metadata" WHERE key = $1`, [SETTING]);
  });
  // In every test here: an automatic check that ran was counted, and one that was counted ran once.
  afterEach(async () => {
    expect(hooks.wrong.splice(0), "calls that did not run one check, or none where a limit refuses at the start").toEqual([]);
    const [{ n }] = await sql(`SELECT count(*)::int AS n FROM "${schema}"."write_seen" WHERE written = 'extension_submission_check'`);
    expect(hooks.ran, "checks that ran, against checks that were counted").toBe(n);
  });

  // Each limit there was before, alone: 5 open of a kind for one person, 25 open of a kind in the
  // organization, 10 reviews of agents for one person in a time window.
  it.each(KINDS)("a new instance has no limit on what one person has open: %s", async (kind) => {
    for (let i = 1; i <= 6; i++) expect((await submit(kind)).code, `submission ${i}`).toBeUndefined();
    expect(await openCount()).toBe(6);
  });
  it.each(KINDS)("a new instance has no limit on what the organization has open: %s", async (kind) => {
    for (let i = 1; i <= 26; i++) expect((await submit(kind, `user-${i}`)).code, `submission ${i}`).toBeUndefined();
    expect(await openCount()).toBe(26);
  });
  it.each(KINDS)("a new instance has no limit on the checks of one person: %s", async (kind) => {
    hooks.blockers = [{ source: "rule-check", severity: "blocker", code: "made_up", message: "refused" }];
    const refused = kind === "agent" ? "review_blocked" : "proposal_refused";
    for (let i = 1; i <= 11; i++) expect((await submit(kind)).code, `check ${i}`).toBe(refused);
    expect(await openCount()).toBe(0);
  });

  it("open submissions per person: the three kinds count together, and the next one is refused with the sentence", async () => {
    await setLimits({ openPerPerson: 3 });
    for (const kind of KINDS) expect((await submit(kind)).code, kind).toBeUndefined();
    for (const kind of KINDS) {
      expect(await refusedAtOnce(() => submit(kind)), kind).toEqual({
        code: "extension_submission_limit_reached", limit: "openPerPerson", max: 3,
        error:
          'The limit "Open submissions per person" is reached: one person can have at most 3 submissions waiting for a decision at ' +
          "the same time. Wait until an administrator approves or rejects one of yours, then send this again. An administrator can change this limit.",
      });
    }
    expect((await submit("skill", "user-moss")).code, "another person").toBeUndefined();
  });

  it("a decision is written although every limit is reached, and then there is room for one more", async () => {
    for (const decision of ["reject", "approve"] as const) {
      org = `org-${randomUUID()}`;
      await setLimits({});
      expect((await submit("agent")).code).toBeUndefined();
      await setLimits({ openPerPerson: 1, openInOrganization: 1, checksPerPersonIn24Hours: 1 });
      const [{ id, snapshot_hash }] = await sql(`SELECT id, snapshot_hash FROM ${tableOf("agent")} WHERE org_id = $1`, [org]);
      const decided = decideAgentCreationRequestCas({ id, orgId: org, decidedBy: "user-admin", decision, reason: "no", expectedSnapshotHash: snapshot_hash });
      expect(decided.status).toBe(decision === "reject" ? "rejected" : "approved");
      await setLimits({ openPerPerson: 1, openInOrganization: 1 });
      expect((await submit("skill")).code, decision).toBeUndefined();
      expect((await refusedAtOnce(() => submit("artifact"))).limit, decision).toBe("openPerPerson");
    }
  });

  it.each(KINDS)("a refused check stays counted after a restart, with new modules and new connections: %s", async (kind) => {
    await setLimits({ checksPerPersonIn24Hours: 1 });
    hooks.blockers = [{ source: "rule-check", severity: "blocker", code: "made_up", message: "refused" }];
    expect((await submit(kind)).code).toBe(kind === "agent" ? "review_blocked" : "proposal_refused");
    hooks.blockers = [];

    const connections = () => globalThis.__cinatraPooledDb?.get("extension-submission-limits");
    const before = connections();
    globalThis.__cinatraPooledDb = undefined;
    vi.resetModules();
    const { handleAgentCreationRequestPropose: propose } = await import("../mcp/agent-creation-request-handlers");
    const fresh = await import("../mcp/extension-creation-request-handlers");
    const through = { propose, other: fresh.createExtensionCreationRequestHandlers({ checkFiles }) };
    for (const next of KINDS) expect((await refusedAtOnce(() => submit(next, "user-fennel", through))).limit, next).toBe("checksPerPersonIn24Hours");
    // Nothing of the process that counted answered: other code, other connections.
    expect(propose).not.toBe(handleAgentCreationRequestPropose);
    expect([before, connections()]).toEqual([expect.anything(), expect.anything()]);
    expect(connections()).not.toBe(before);
  });

  it("open submissions in the organization: the kinds and the people count together", async () => {
    await setLimits({ openInOrganization: 3 });
    for (const [i, kind] of KINDS.entries()) expect((await submit(kind, `user-${i}`)).code, kind).toBeUndefined();
    for (const kind of KINDS) {
      expect(await refusedAtOnce(() => submit(kind)), kind).toEqual({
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
    expect((await change("skill", id)).error).toBeUndefined();
    // The first check began three hours before the others, on a whole minute; there is room again when it is 24 hours old.
    const beganAt = (past: string) =>
      sql(
        `UPDATE "${schema}"."extension_submission_check" SET started_at = date_trunc('minute', now()) - interval '3 hours' + $2::interval
WHERE id = (SELECT id FROM "${schema}"."extension_submission_check" WHERE org_id = $1 ORDER BY started_at LIMIT 1)
RETURNING date_trunc('minute', now()) + interval '21 hours' AS minute`,
        [org, past],
      ).then(([row]) => (row.minute as Date).getTime());
    const minute = await beganAt("0");
    for (const kind of KINDS) {
      const answer = await refusedAtOnce(() => submit(kind));
      expect(answer, kind).toMatchObject({ code: "extension_submission_limit_reached", limit: "checksPerPersonIn24Hours", max: 5 });
      expect(answer.error).toBe(
        'The limit "Automatic checks per person in 24 hours" is reached: one person can run at most 5 checks in 24 hours, and every ' +
          `submission and every change runs one. Send this again after ${answer.retryAfter!.slice(0, 16).replace("T", " ")} UTC. An administrator can change this limit.`,
      );
      expect(answer.retryAfter).toBe(new Date(minute).toISOString());
    }
    // The smallest time after a whole minute: that minute is too early, so the next one is named.
    for (const past of ["1 microsecond", "59.999999 seconds"]) {
      const then = await beganAt(past);
      expect((await refusedAtOnce(() => submit("agent"))).retryAfter, past).toBe(new Date(then + 60_000).toISOString());
    }
    // Another person has room, and the same person has in another organization.
    expect((await submit("agent", "user-moss")).code, "another person").toBeUndefined();
    const here = org;
    org = `org-${randomUUID()}`;
    expect((await submit("agent")).code, "another organization").toBeUndefined();
    org = here;
    // The oldest check of the person counts to the end of the 24 hours, and no longer.
    const own = await sql(`SELECT id FROM "${schema}"."extension_submission_check" WHERE org_id = $1 AND author_id = 'user-fennel' ORDER BY started_at`, [org]);
    const [oldest, second] = own.map((row) => row.id as string);
    const age = (check: string, past: string) =>
      sql(`UPDATE "${schema}"."extension_submission_check" SET started_at = clock_timestamp() - interval '24 hours' - $2::interval WHERE id = $1`, [check, past]);
    await age(oldest!, "-1 minute");
    expect((await refusedAtOnce(() => submit("skill"))).limit).toBe("checksPerPersonIn24Hours");
    await age(oldest!, "1 minute");
    await age(second!, "-1 minute");
    expect((await submit("skill")).code).toBeUndefined();
    const left = (await sql(`SELECT id FROM "${schema}"."extension_submission_check" WHERE org_id = $1`, [org])).map((row) => row.id);
    expect([left.includes(oldest), left.includes(second)], "only the one that is past the 24 hours is deleted").toEqual([false, true]);
    expect((await refusedAtOnce(() => submit("skill"))).limit).toBe("checksPerPersonIn24Hours");
  });

  it.each(WRITERS.flatMap((writer) => (["openPerPerson", "openInOrganization", "checksPerPersonIn24Hours"] as const).map((limit) => ({ writer, limit }))))(
    "a reached limit is answered at once, no check runs and none is counted: $writer, $limit",
    async ({ writer, limit }) => {
      const send = await ready(writer, "user-fennel");
      expect((await submit("skill")).code).toBeUndefined();
      await setLimits({ [limit]: 1 });
      expect((await refusedAtOnce(send)).limit).toBe(limit);
      expect(await openCount()).toBe(1);
    },
  );

  const pairs = WRITERS.flatMap((first, i) => WRITERS.slice(i).map((second) => [first, second] as const));

  it.each(pairs.flatMap(([first, second]) => (["openPerPerson", "openInOrganization"] as const).map((limit) => ({ first, second, limit }))))(
    "both checked and then written at the same moment, with room for one: $first, $second, $limit",
    async ({ first, second, limit }) => {
      const users = limit === "openPerPerson" ? ["user-fennel", "user-fennel"] : ["user-fennel", "user-moss"];
      const send = [await ready(first, users[0]!), await ready(second, users[1]!)];
      await setLimits({ [limit]: 1 });
      const before = await checkCount();
      hooks.refusedAtTheWrite = true;
      // Both have started, so both had room; then both reach their write while another session holds the lock.
      let started = 0;
      let open!: () => void;
      const both = new Promise<void>((resolve) => (open = resolve));
      const locked = both.then(holdOrganization);
      hooks.duringCheck = async () => {
        if (++started === 2) open();
        await locked;
      };
      const answers = Promise.all(send.map((go) => go()));
      const held = await locked;
      try {
        await vi.waitFor(async () => expect(await held.waiting()).toBe(2), soon);
        expect(await openCount()).toBe(0);
      } finally {
        await held.release();
      }
      expect((await answers).map((a) => a.limit).filter(Boolean)).toEqual([limit]);
      // The check of the refused one ran, once, so it stays counted.
      expect([await openCount(), started, (await checkCount()) - before]).toEqual([1, 2, 2]);
    },
  );

  it.each(pairs)("both started at the same moment, with room for one check: %s, %s", async (first, second) => {
    const send = [await ready(first, "user-fennel"), await ready(second, "user-fennel")];
    await sql(`DELETE FROM "${schema}"."extension_submission_check" WHERE org_id = $1`, [org]);
    await setLimits({ checksPerPersonIn24Hours: 1 });
    let ran = 0;
    hooks.duringCheck = async () => void ran++;
    const held = await holdOrganization();
    const answers = Promise.all(send.map((go) => go()));
    try {
      await vi.waitFor(async () => expect(await held.waiting()).toBe(2), soon);
      expect(await checkCount()).toBe(0);
    } finally {
      await held.release();
    }
    expect((await answers).map((a) => a.limit).filter(Boolean)).toEqual(["checksPerPersonIn24Hours"]);
    expect([ran, await checkCount(), await openCount()]).toEqual([1, 1, 1]);
  });

  it.each(WRITERS)("the check and the submission are written in the transaction that holds the lock: %s", async (writer) => {
    const send = await ready(writer, "user-fennel");
    const [{ last }] = await sql(`SELECT coalesce(max(id), 0) AS last FROM "${schema}"."write_seen"`);
    expect((await send()).code).toBeUndefined();
    const table = writer.endsWith("agent") ? "agent_creation_request" : "extension_creation_request";
    expect(await sql(`SELECT written, locked FROM "${schema}"."write_seen" WHERE org_id = $1 AND id > $2 ORDER BY id`, [org, last])).toEqual([
      { written: "extension_submission_check", locked: true },
      { written: table, locked: true },
    ]);
  });

  it.each(KINDS.flatMap((kind) => WRITERS.map((second) => [kind, second] as const)))(
    "a changed %s whose write waits for its row keeps the count closed until it is saved: %s",
    async (kind, second) => {
      const first = await ready(`changed ${kind}`, "user-fennel");
      const [{ id }] = await sql(`SELECT id FROM ${tableOf(kind)} WHERE org_id = $1`, [org]);
      const next = await ready(second, "user-moss");
      await setLimits({ openInOrganization: 1 });
      const before = await checkCount();
      let ran = 0;
      hooks.duringCheck = async () => void ran++;
      const row = await hold(`SELECT 1 FROM ${tableOf(kind)} WHERE id = $1 FOR UPDATE`, [id]);
      let answered = 0;
      const answers: Promise<Answer>[] = [];
      try {
        answers.push(first().finally(() => answered++));
        await vi.waitFor(async () => expect(await row.waiting()).toBe(1), soon);
        answers.push(next().finally(() => answered++));
        // The second waits for the first, whatever time that takes; it is not counted beside it.
        await vi.waitFor(
          async () =>
            expect(
              (
                await sql(
                  `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                     AND objid = (hashtext($1)::bigint & 4294967295)::oid`,
                  [org],
                )
              )[0].n,
            ).toBe(1),
          soon,
        );
        expect(answered).toBe(0);
      } finally {
        await row.release();
      }
      expect((await Promise.all(answers)).map((a) => a.limit)).toEqual([undefined, "openInOrganization"]);
      expect([await openCount(), ran, (await checkCount()) - before]).toEqual([1, 1, 1]);
    },
  );

  it.each(KINDS)("a check that breaks is counted and stores nothing: %s", async (kind) => {
    await setLimits({ openPerPerson: 1 });
    const send = await ready(`changed ${kind}`, "user-fennel");
    const before = await checkCount();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let ran = 0;
    hooks.duringCheck = async () => {
      ran++;
      throw new Error("the check broke");
    };
    const answers = [await submit(kind).catch(String), await send().catch(String)];
    log.mockRestore();
    expect(answers).toEqual(
      kind === "agent"
        ? [expect.objectContaining({ code: "review_report_missing" }), expect.objectContaining({ code: "review_report_missing" })]
        : ["Error: the check broke", "Error: the check broke"],
    );
    expect([await openCount(), ran, (await checkCount()) - before]).toEqual([0, 2, 2]);
    hooks.duringCheck = null;
    expect((await submit(kind)).code).toBeUndefined();
  });

  it("without a limit an administrator still finds the oldest open agent, also behind more than 200 of the own ones", async () => {
    const { agentCreationRequestsSource: inbox } = await import("@/lib/approvals/sources/agent-creation-requests");
    expect((await submit("agent", "user-sorrel")).code).toBeUndefined();
    const [{ id }] = await sql(`SELECT id FROM ${tableOf("agent")} WHERE org_id = $1`, [org]);
    const columns = (await sql(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'agent_creation_request'`, [schema]))
      .map(({ column_name }) => `"${column_name}"`);
    const other: Record<string, string> = { '"id"': "gen_random_uuid()::text", '"author_id"': "'user-admin'", '"created_at"': "created_at + interval '1 minute'" };
    await sql(
      `INSERT INTO ${tableOf("agent")} (${columns.join(", ")}) SELECT ${columns.map((column) => other[column] ?? column).join(", ")} FROM ${tableOf("agent")}, generate_series(1, 201) WHERE id = $1`,
      [id],
    );
    const viewer = { userId: "user-admin", orgId: org, isAdmin: true };
    expect((await inbox.fetchInbox(viewer)).rows.map((row) => row.id)).toEqual([id]);
    expect(await inbox.counts(viewer)).toEqual({ inbox: 1, mine: 201 });
    // The own list holds every open one too, and still the older decided one.
    const [{ id: decided }] = await sql(
      `UPDATE ${tableOf("agent")} SET status = 'rejected', decided_at = now(), created_at = created_at - interval '1 hour'
WHERE id = (SELECT id FROM ${tableOf("agent")} WHERE org_id = $1 AND author_id = 'user-admin' LIMIT 1) RETURNING id`,
      [org],
    );
    await sql(
      `INSERT INTO ${tableOf("agent")} (${columns.join(", ")}) SELECT ${columns.map((column) => (column === '"id"' ? other[column] : column)).join(", ")} FROM ${tableOf("agent")} WHERE org_id = $1 AND author_id = 'user-admin' AND status = 'proposed' LIMIT 1`,
      [org],
    );
    for (const status of [undefined, "all"]) {
      const mine = (await inbox.fetchMine(viewer, { status } as never)).rows;
      expect([mine.length, mine.at(-1)?.id], String(status)).toEqual([202, decided]);
    }
    expect((await inbox.fetchMine(viewer, { status: "proposed" } as never)).rows).toHaveLength(201);
  });

  it.each(WRITERS)("a stored limit that cannot be read is an error, never no limit, and no check runs: %s", async (writer) => {
    const send = await ready(writer, "user-fennel");
    for (const value of ["{", "null", '{"openPerPerson":0}', '{"openPerPerson":"5"}', '{"openPerPerson":2.5}', "[]"]) {
      await sql(`INSERT INTO "${schema}"."metadata" (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SETTING, value]);
      expect(await refusedAtOnce(() => send().catch(String)), value).toMatch(
        /^Error: The stored limit(s on submissions| "Open submissions per person") cannot be read\.$/,
      );
    }
    expect(await openCount()).toBe(0);
    await setLimits({ openPerPerson: null } as never);
    expect((await send()).code).toBeUndefined();
  });
});

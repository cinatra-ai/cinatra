/**
 * cinatra#5983 step 2, DB tier: a run whose sender of a person's answer died does not stay `running` for ever.
 *
 * The publish card's Allow, the ordinary approve (Continue) and the resume tool claim the pause, fence it (`pending_approval → running`, which
 * starts the sender's alive time) and send the answer; their keeper renews the time every 100 seconds while the sender
 * lives. The dead-sender sweep (run-dead-sender-sweep.ts) ends a `running` run whose time is older than the bound:
 *   - a process that stops between the fence and the send (or during it): the time goes stale, the run ends;
 *   - a send that throws: the sender settles with `sendFailed`, and the next pass ends the run;
 *   - the flow runtime does not know the task: the run ends failed with a reason a person can read;
 *   - a final state of the task the runtime reports goes to the ordinary handler.
 * And it stays safe against a live sender:
 *   - a fresh time (the fence's own, or the keeper's) is never ended, and a road that keeps no time is never read;
 *   - a run with several gates that is fenced again: an earlier send's stale time never stands for the new send;
 *   - the take-over waits for a fenced write of the old sender that holds the row, then every later write of the old
 *     sender is refused, and a write of the keeper that lands first keeps the run alive.
 * The ordinary handler (execution.ts handleWayflowTaskState) runs for real; only the stream and the wait notice are
 * doubles.
 *
 * Red at the base commit: ../run-dead-sender-sweep does not exist, and the fence writes no alive time.
 * The resume tool's cases (its real road, run-resume-under-claim.ts) are red before it keeps the time: its fence
 * cleared the time, so the sweep never read its run.
 *
 * DB-gated: self-skips unless a real SUPABASE_DB_URL is provided. With X5983_DEAD_SENDER_REALDB=1 a missing database
 * throws instead of skipping.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

vi.mock("@cinatra-ai/a2a", async (orig) => {
  const actual = await orig<typeof import("@cinatra-ai/a2a")>();
  return { ...actual, expireRunStream: vi.fn(async () => undefined), publishAgUiEvent: vi.fn(async () => undefined) };
});
vi.mock("../wayflow-run-token-carrier", () => ({
  mintResumeRunTokenMetadata: vi.fn(async () => ({ token: "t" })),
}));
vi.mock("../run-wait-notifier", async (orig) => {
  const actual = await orig<typeof import("../run-wait-notifier")>();
  return { ...actual, dispatchRunWaitTransition: vi.fn(async () => undefined) };
});

const TEST_SCHEMA = `cinatra_test_dead_sender_5983_${process.pid}`;
const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.X5983_DEAD_SENDER_REALDB === "1" && !HAS_DB) {
  throw new Error("the #5983 dead-sender sweep DB tier needs a live Postgres in SUPABASE_DB_URL; refusing to skip");
}
const q = (s: string) => s.replaceAll('"', '""');
const T = (table: string) => `"${q(TEST_SCHEMA)}"."${table}"`;
const ORG = "org-5983-dead";
const USER = "user-5983-dead";
const SESSION = { orgId: ORG, can: () => true } as never;

let dbMod: typeof import("../db");
let store: typeof import("../store");
let claims: typeof import("../run-pause-claim");
let fence: typeof import("../run-send-fence");
let receipt: typeof import("../run-final-response-receipt");
let sweep: typeof import("../run-dead-sender-sweep");
let resumer: typeof import("../run-resume-under-claim");

async function pool(text: string, values: unknown[] = []) {
  return dbMod.agentBuilderPool.query(text, values);
}

/** A run that waits at a person's question (its task: taskOf(id)), the way an Allow or an approve finds it. */
async function seedWaitingRun(): Promise<string> {
  const id = `run-${randomUUID()}`;
  await pool(
    `INSERT INTO ${T("agent_runs")} (id, template_id, org_id, status, input_params, run_by, pause_generation,
       a2a_task_id, a2a_context_id)
     VALUES ($1, $2, $3, 'pending_approval', '{}', $4, 1, $5, 'ctx-5983')`,
    [id, `tpl-${randomUUID()}`, ORG, USER, taskOf(id)],
  );
  return id;
}

const taskOf = (id: string) => `task-gate-${id}`;

/** The person's answer: the claim and the fence, as the Allow and the approve take them. Returns the sender's token. */
async function claimAndFence(id: string, keepsSenderAlive: boolean): Promise<string> {
  const { rows } = await pool(`SELECT pause_generation AS g FROM ${T("agent_runs")} WHERE id = $1`, [id]);
  const claim = await claims.claimPause({ runId: id, orgId: ORG, generation: Number((rows[0] as { g: number }).g) }, SESSION);
  if (claim.kind !== "claimed") throw new Error(`claim refused: ${claim.reason}`);
  await store.transitionRunStatus(id, "pending_approval", "running",
    { pauseFence: { token: claim.token, generation: claim.generation, ...(keepsSenderAlive ? { keepsSenderAlive: true as const } : {}) } }, SESSION);
  return claim.token;
}

/** Time passes and the sender's keeper writes nothing (its process is gone): the fence and its alive time move into
 *  the past together, by more than the bound. */
async function ageAliveTime(id: string): Promise<void> {
  await pool(
    `UPDATE ${T("agent_runs")}
        SET pause_send_alive_at = pause_send_alive_at - make_interval(secs => $2::float8),
            pause_claim_expires_at = pause_claim_expires_at - make_interval(secs => $2::float8)
      WHERE id = $1`,
    [id, claims.SENDER_ALIVE_STALE_SECONDS + 60],
  );
}

async function runRow(id: string) {
  const { rows } = await pool(
    `SELECT status, error, pause_claim_token AS token, pause_claim_phase AS phase, pause_send_alive_at AS alive,
            a2a_context_id AS context
       FROM ${T("agent_runs")} WHERE id = $1`,
    [id],
  );
  return rows[0] as { status: string; error: string | null; token: string | null; phase: string | null; alive: Date | null; context: string | null };
}

async function taskRow(id: string): Promise<string | null> {
  const { rows } = await pool(`SELECT a2a_task_id AS task FROM ${T("agent_runs")} WHERE id = $1`, [id]);
  return (rows[0] as { task: string | null }).task;
}

const asked = vi.fn();
function answering(answer: import("../run-dead-sender-sweep").RuntimeAnswer) {
  return async (run: { id: string; a2aTaskId?: string | null }) => {
    asked(run.id, run.a2aTaskId);
    return answer;
  };
}

/** One pass of the sweep over this test's runs only (other tests' runs stay out of its counts). */
async function pass(answer: import("../run-dead-sender-sweep").RuntimeAnswer, only: string[]) {
  const outcomes: string[] = [];
  for (const c of await sweep.listDeadSends(500)) {
    if (!only.includes(c.runId)) continue;
    outcomes.push(await sweep.endDeadSend(c, SESSION, { askRuntime: answering(answer) as never }));
  }
  return outcomes;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.SUPABASE_SCHEMA = TEST_SCHEMA;
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${q(TEST_SCHEMA)}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(TEST_SCHEMA), { additionalHeads: ["DO $$ "] });
    const { agentRunPauseClaimSchemaQueries } = await import("@/lib/agent-run-created-at-schema");
    for (const s of agentRunPauseClaimSchemaQueries(TEST_SCHEMA)) await admin.query(s.text);
    await admin.query(
      `INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now()) ON CONFLICT (id) DO NOTHING`,
      [ORG],
    );
  } finally {
    await admin.end().catch(() => {});
  }
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  dbMod = await import("../db");
  store = await import("../store");
  claims = await import("../run-pause-claim");
  fence = await import("../run-send-fence");
  receipt = await import("../run-final-response-receipt");
  sweep = await import("../run-dead-sender-sweep");
  resumer = await import("../run-resume-under-claim");
}, 90_000);

afterAll(async () => {
  if (!HAS_DB) return;
  await dbMod?.agentBuilderPool?.end().catch(() => {});
  const admin = new Client({ connectionString: DB_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${q(TEST_SCHEMA)}" CASCADE`).catch(() => {});
  await admin.end().catch(() => {});
  delete (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized;
});

describe.skipIf(!HAS_DB)("cinatra#5983 the dead-sender sweep (real database)", () => {
  it("a process that stops between marking the run running and the send: the run ends failed with a readable reason", async () => {
    const id = await seedWaitingRun();
    await claimAndFence(id, true);
    // The fence started the alive time: a pass right after it leaves the run alone.
    expect((await runRow(id)).alive).toBeInstanceOf(Date);
    expect(await pass({ kind: "not-final" }, [id])).toEqual([]);
    expect((await runRow(id)).status).toBe("running");

    // No keeper writes any more (the process is gone): once the time is old, the next pass ends the run.
    await ageAliveTime(id);
    expect(await pass({ kind: "not-final" }, [id])).toEqual(["failed"]);
    expect(asked).toHaveBeenLastCalledWith(id, taskOf(id));
    const row = await runRow(id);
    expect(row).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.notFinal, token: null, phase: null, alive: null });
    expect(row.error).toBe(
      "Cinatra could not confirm that your answer reached the flow or what the flow did with it, so the run was ended. " +
        "Start it again.",
    );
    expect(row.error).not.toMatch(/task-gate|ctx-5983|tok|http|run-/);
    // Nothing was sent on this road: no reason may claim a send, a stopped process or a publish.
    for (const reason of Object.values(sweep.DEAD_SEND_REASON)) {
      expect(reason).not.toMatch(/was sent|stopped|publish/i);
    }
  });

  it("a send that fails after the person's answer: the sender's settle hands the run to the next pass, without a person acting", async () => {
    // The Allow and the approve settle a send that threw with `sendFailed` (publish-decision-approve.test.ts,
    // approve-sender-alive-5983.test.ts); this is what that settle leaves and what the sweep does with it.
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    expect(await claims.settlePauseSend({ runId: id, orgId: ORG, token }, SESSION, { sendFailed: true })).toBe("settled");
    expect(await runRow(id)).toMatchObject({ status: "running", token: null, alive: new Date(0) });

    // The flow runtime no longer knows the task the run waits at: the run ends failed with that reason.
    expect(await pass({ kind: "unknown" }, [id])).toEqual(["failed"]);
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.unknown, token: null, alive: null });
  });

  it("two sweeps at once: one takes the run and ends it, the other skips it", async () => {
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    await ageAliveTime(id);
    const [candidate] = (await sweep.listDeadSends(500)).filter((c) => c.runId === id);
    expect(candidate).toEqual({ runId: id, orgId: ORG, token });
    const ask = vi.fn(async () => ({ kind: "unknown" as const }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let outcomes: string[];
    try {
      outcomes = await Promise.all([
        sweep.endDeadSend(candidate!, SESSION, { askRuntime: ask as never }),
        sweep.endDeadSend(candidate!, SESSION, { askRuntime: ask as never }),
      ]);
    } finally {
      warn.mockRestore();
    }
    expect([...outcomes].sort()).toEqual(["alive", "failed"]);
    expect(ask, "only the sweep that took the run asks the runtime").toHaveBeenCalledTimes(1);
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.unknown, token: null });
  });

  it("a send whose runtime cannot be asked ends with that reason", async () => {
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    await claims.settlePauseSend({ runId: id, orgId: ORG, token }, SESSION, { sendFailed: true });
    expect(await pass({ kind: "unreachable" }, [id])).toEqual(["failed"]);
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.unreachable });
  });

  it("a final state the runtime reports for the run's task goes to the ordinary handler", async () => {
    const id = await seedWaitingRun();
    await claimAndFence(id, true);
    await ageAliveTime(id);
    const task = {
      id: taskOf(id),
      contextId: "ctx-5983",
      status: { state: "failed", message: { parts: [{ kind: "text", text: "the flow's own failure" }] } },
    };
    expect(await pass({ kind: "final", task }, [id])).toEqual(["handed-final"]);
    expect(await runRow(id)).toMatchObject({ status: "failed", error: "the flow's own failure", token: null });
  });

  it("a send that was answered is settled as such and never read by the sweep", async () => {
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    expect(await claims.settlePauseSend({ runId: id, orgId: ORG, token }, SESSION)).toBe("settled");
    expect(await runRow(id)).toMatchObject({ token: null, alive: null });
    expect(await pass({ kind: "unknown" }, [id])).toEqual([]);
    expect((await runRow(id)).status).toBe("running");
  });

  it("a road that keeps no alive time is never read, and a stale time of an earlier send never stands for a new one", async () => {
    // A run with several gates: an earlier send left an old time on the row (as before this change, when the fence
    // kept it). A road that keeps no time (the resume after a review) fences again: the fence clears the time.
    const keeperless = await seedWaitingRun();
    await pool(`UPDATE ${T("agent_runs")} SET pause_send_alive_at = now() - interval '1 day' WHERE id = $1`, [keeperless]);
    await claimAndFence(keeperless, false);
    expect((await runRow(keeperless)).alive).toBeNull();

    // An Allow fences again: the fence starts the time anew, so the new send is not taken for dead.
    const allow = await seedWaitingRun();
    await pool(`UPDATE ${T("agent_runs")} SET pause_send_alive_at = now() - interval '1 day' WHERE id = $1`, [allow]);
    await claimAndFence(allow, true);
    expect(await pass({ kind: "unknown" }, [keeperless, allow])).toEqual([]);
    expect((await runRow(keeperless)).status).toBe("running");
    expect((await runRow(allow)).status).toBe("running");
  });

  it("a time left by an earlier send never makes a live send dead, and a time that is not the hand-over mark is never read", async () => {
    // Rows written before the fence cleared the time (or by a road that keeps none): the time is older than this
    // send's fence, so it is not this send's. A send in phase `sending` with such a time is not read.
    const sending = await seedWaitingRun();
    await claimAndFence(sending, false);
    await pool(`UPDATE ${T("agent_runs")} SET pause_send_alive_at = now() - interval '2 days' WHERE id = $1`, [sending]);
    // A run with no token that is running (a first dispatch after a retry) and an old time that a status change of
    // older code left: only the epoch, which a failed send's settle writes, hands a run with no token to the sweep.
    const dispatch = await seedWaitingRun();
    await pool(
      `UPDATE ${T("agent_runs")} SET status = 'running', pause_send_alive_at = now() - interval '2 days' WHERE id = $1`,
      [dispatch],
    );
    expect(await pass({ kind: "unknown" }, [sending, dispatch])).toEqual([]);
    expect((await runRow(sending)).status).toBe("running");
    expect((await runRow(dispatch)).status).toBe("running");
    expect((await claims.takeOverDeadSend({ runId: dispatch, orgId: ORG, token: null }, SESSION)).kind).toBe("alive");
  });

  it("every status change clears the alive time", async () => {
    const id = await seedWaitingRun();
    await claimAndFence(id, true);
    await ageAliveTime(id);
    // The run's own reply moved it back to a question (a run with several gates).
    await store.transitionRunStatus(id, "running", "pending_approval", { pauseTaskId: `${taskOf(id)}-next` }, SESSION);
    expect(await runRow(id)).toMatchObject({ status: "pending_approval", alive: null });
  });

  it("a keeper's write that lands first keeps the run alive: the take-over does not land", async () => {
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    await ageAliveTime(id);
    const [candidate] = (await sweep.listDeadSends(500)).filter((c) => c.runId === id);
    expect(candidate).toEqual({ runId: id, orgId: ORG, token });
    // The sender was only slow: its keeper writes before the take-over runs.
    const keeper = claims.keepSenderAlive({ runId: id, orgId: ORG, token }, SESSION, { everyMs: 60_000 });
    await vi.waitFor(async () => {
      const alive = (await runRow(id)).alive;
      expect(alive && alive.getTime() > Date.now() - 60_000).toBe(true);
    });
    keeper.stop();
    expect(await sweep.endDeadSend(candidate!, SESSION, { askRuntime: answering({ kind: "unknown" }) as never })).toBe("alive");
    expect(await runRow(id)).toMatchObject({ status: "running", token, phase: "sending" });
  });

  it("the take-over waits for a fenced write of the old sender, and every later write of the old sender is refused", async () => {
    const id = await seedWaitingRun();
    const token = await claimAndFence(id, true);
    await ageAliveTime(id);

    // The old sender is inside a fenced write: it holds the run row FOR SHARE under its token.
    const client = await dbMod.agentBuilderPool.connect();
    let takeOver: Promise<import("../run-pause-claim").DeadSendTakeOver> | undefined;
    try {
      await client.query("BEGIN");
      const held = await client.query(
        `SELECT 1 FROM ${T("agent_runs")} WHERE id = $1 AND pause_claim_token = $2 AND pause_claim_phase = 'sending' FOR SHARE`,
        [id, token],
      );
      expect(held.rowCount).toBe(1);
      let settled = false;
      takeOver = claims.takeOverDeadSend({ runId: id, orgId: ORG, token }, SESSION);
      void takeOver.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled, "the take-over did not wait for the fenced write").toBe(false);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const taken = await takeOver!;
    expect(taken.kind).toBe("taken");

    // The old sender's reply arrives late: nothing of it lands.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fence.writeFencedContextId(id, "ctx-late", { token });
      await expect(receipt.recordRunFinalResponseMessage({ runId: id, text: "late", sendFence: { token } }))
        .rejects.toMatchObject({ code: "send_fence_lost" });
      await expect(store.transitionRunStatus(id, "running", "completed", { completedAt: new Date(), sendFence: { token } }, SESSION))
        .rejects.toMatchObject({ code: "stale_from_status" });
    } finally {
      warn.mockRestore();
    }
    // Its keeper and its settle find another token and write nothing.
    expect(await claims.settlePauseSend({ runId: id, orgId: ORG, token }, SESSION)).toBe("already-cleared");
    const row = await runRow(id);
    expect(row).toMatchObject({ status: "running", phase: "sending", context: "ctx-5983" });
    expect(row.token).not.toBe(token);
  });

  it("a stop that lands while the sweep handles the run wins: the sweep's own writes are refused", async () => {
    const id = await seedWaitingRun();
    await claimAndFence(id, true);
    await ageAliveTime(id);
    const [candidate] = (await sweep.listDeadSends(500)).filter((c) => c.runId === id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await sweep.endDeadSend(candidate!, SESSION, {
        askRuntime: async () => {
          // A person stops the run while the sweep asks the runtime. Under the sweep's live lease a stop is refused as
          // under any live send (rule 4); here that lease has run out, so the stop lands.
          await pool(`UPDATE ${T("agent_runs")} SET pause_claim_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
          await store.transitionRunStatus(id, "running", "stopped", { completedAt: new Date() }, SESSION);
          return { kind: "unknown" };
        },
      });
      expect(outcome).toBe("failed");
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "stopped", token: null, error: null });
  });
});

describe.skipIf(!HAS_DB)("cinatra#5983 the resume tool's sender is swept too (its real road, real database)", () => {
  type Reply = { id: string; contextId: string; status: { state: string } };
  /** The resume tool answers the waiting run; its send waits until the test lets the runtime reply. */
  async function resumeThroughTheTool(id: string, send: () => Promise<Reply>) {
    const run = await store.readAgentRunById(id);
    const sendTask = vi.fn(send);
    const resuming = resumer.resumeWayflowUnderPauseClaim({
      run: run as never,
      client: { sendTask } as never,
      resumeText: "go on",
      prompt: { agentId: "@cinatra-ai/test-5983", message: "go on", submittedValues: null },
      authority: SESSION,
      readRun: () => store.readAgentRunById(id),
    });
    return { sendTask, resuming };
  }
  function heldReply() {
    let reply!: (task: Reply) => void;
    const answered = new Promise<Reply>((resolve) => { reply = resolve; });
    return { send: () => answered, reply };
  }
  const nextGate = (id: string): Reply => ({ id: `${taskOf(id)}-next`, contextId: "ctx-5983", status: { state: "input-required" } });

  it("a resume whose send fails after the person's answer: the run ends without a person acting", async () => {
    const id = await seedWaitingRun();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { resuming } = await resumeThroughTheTool(id, async () => { throw new Error("the flow runtime timed out"); });
      await expect(resuming).rejects.toThrow("the flow runtime timed out");
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "running", token: null, alive: new Date(0) });
    expect(await pass({ kind: "unknown" }, [id])).toEqual(["failed"]);
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.unknown, token: null, alive: null });
  });

  it("a resume whose sender dies during the send: the run ends, and a late reply of that sender lands nothing", async () => {
    const id = await seedWaitingRun();
    const held = heldReply();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { sendTask, resuming } = await resumeThroughTheTool(id, held.send);
      await vi.waitFor(() => expect(sendTask).toHaveBeenCalledTimes(1));
      // The fence started the time: the sender's send is not taken for dead.
      expect(await runRow(id)).toMatchObject({ status: "running", phase: "sending" });
      expect((await runRow(id)).alive).toBeInstanceOf(Date);
      await new Promise((r) => setTimeout(r, 300)); // the keeper's first write lands; its next one is 100 seconds away
      expect(await pass({ kind: "not-final" }, [id])).toEqual([]);

      // No keeper writes any more (the process is gone): once the time is old, the next pass ends the run.
      await ageAliveTime(id);
      expect(await pass({ kind: "not-final" }, [id])).toEqual(["failed"]);
      expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.notFinal, token: null });

      // The sender was only slow after all: its reply arrives, and nothing of it lands on the ended run. The resume
      // tool answers with the run's real status, never with the reply's pause.
      held.reply(nextGate(id));
      const answer = await resuming;
      expect(answer).toMatchObject({ runId: id, status: "failed" });
      expect(answer.error).toMatch(/the reply was not applied/);
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.notFinal, token: null, alive: null });
    expect(await taskRow(id)).toEqual(taskOf(id));
  });

  it("a reply of a dead-taken resume that lands WHILE the sweep asks the runtime writes nothing; the sweep ends the run", async () => {
    const id = await seedWaitingRun();
    const held = heldReply();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { sendTask, resuming } = await resumeThroughTheTool(id, held.send);
      await vi.waitFor(() => expect(sendTask).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 300)); // the keeper's first write lands
      await ageAliveTime(id);
      const [candidate] = (await sweep.listDeadSends(500)).filter((c) => c.runId === id);
      let answer: Record<string, unknown> | undefined;
      const outcome = await sweep.endDeadSend(candidate!, SESSION, {
        askRuntime: async () => {
          // The sweep holds the send now and asks the runtime; the old sender's reply arrives in between.
          held.reply(nextGate(id));
          answer = await resuming;
          // Nothing of the reply landed: the run still waits for the sweep, at its own task and context.
          expect(await runRow(id)).toMatchObject({ status: "running", phase: "sending", context: "ctx-5983" });
          expect(await taskRow(id)).toEqual(taskOf(id));
          return { kind: "not-final" };
        },
      });
      expect(outcome).toBe("failed");
      expect(answer).toMatchObject({ runId: id, status: "running" });
      expect(answer!.error).toMatch(/the reply was not applied/);
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "failed", error: sweep.DEAD_SEND_REASON.notFinal, token: null, alive: null });
    expect(await taskRow(id)).toEqual(taskOf(id));
  });

  it("a live resume sender is never ended, and its reply is handled as before", async () => {
    const id = await seedWaitingRun();
    const held = heldReply();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { sendTask, resuming } = await resumeThroughTheTool(id, held.send);
      await vi.waitFor(() => expect(sendTask).toHaveBeenCalledTimes(1));
      expect(await pass({ kind: "unknown" }, [id])).toEqual([]);
      expect(await runRow(id)).toMatchObject({ status: "running", phase: "sending" });
      held.reply(nextGate(id));
      await expect(resuming).resolves.toMatchObject({ runId: id, status: "pending_approval" });
    } finally {
      warn.mockRestore();
    }
    expect(await runRow(id)).toMatchObject({ status: "pending_approval", token: null, alive: null });
    expect(await pass({ kind: "unknown" }, [id])).toEqual([]);
  });
});

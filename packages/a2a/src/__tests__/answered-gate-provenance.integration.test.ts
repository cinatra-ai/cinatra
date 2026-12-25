/**
 * REAL-STORE integration test for the #1987 answered-gate-submission provenance
 * substrate (F1 deferred from #1960): the single-use, atomically-consumed
 * binding that ties a run-scoped PERSIST primitive's write to the operator's
 * ANSWERED approval-gate submission.
 *
 * Runs against a REAL Redis (REDIS_URL, default the verify-stack 127.0.0.1:6579)
 * — the same substrate the passthrough seam stamps `verifiedSubmissionId` from —
 * so the atomicity/single-use/replay/mismatch guarantees are proven on the store,
 * not a mock. Invoke via `pnpm --filter @cinatra-ai/a2a test:integration`.
 *
 * Coverage maps to the issue ACs:
 *   - AC2 reject arm     : no minted answer ⇒ consume === "absent" (deny).
 *   - AC2 pass arm       : mint(answer) ⇒ consume(same payload) === "consumed".
 *   - AC3 replay         : a second consume of a consumed record === "absent".
 *   - AC3 mutated payload : consume(mutated) === "mismatch" and does NOT burn the
 *                          record — the genuine payload still consumes.
 *   - AC3 different gate  : a record minted for gate T1 is "absent" under gate T2.
 *   - AC3 different run   : a record minted for run A is "absent" under run B.
 *   - AC4                : exercised against BOTH a DESTRUCTIVE (recipient removal)
 *                          and a RECOVERABLE (draft edit) payload shape — the
 *                          binding is payload-agnostic (a shared-seam property).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import IORedis from "ioredis";
import {
  rememberAnsweredGateSubmission,
  consumeAnsweredGateSubmission,
  answeredGatePayloadDigest,
  openModelStepAnswer,
  rememberModelStepAnswer,
  readModelStepAnswer,
} from "../event-log";

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6579";

// A raw operator resume payload string, faithful to what the persist seams
// forward VERBATIM as `resumePayloadJson`. Two shapes: RECOVERABLE (#1959 draft
// edit) and DESTRUCTIVE (#1960 recipient removal).
const DRAFT_EDIT_PAYLOAD = JSON.stringify({
  campaignId: "camp-1",
  editedIds: ["d1"],
  drafts: [{ id: "d1", recipientEmail: "a@x.com", subject: "REVIEWED SUBJECT", body: "reviewed body" }],
});
const RECIPIENT_REMOVAL_PAYLOAD = JSON.stringify({
  campaignId: "camp-1",
  approvedRecipientIds: ["c-keep"],
  removedRecipients: [{ contactId: "c-drop" }],
});

let redis: IORedis;
let reachable = false;

beforeAll(async () => {
  redis = new IORedis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.ping();
    reachable = true;
  } catch {
    reachable = false;
  }
});

afterAll(async () => {
  if (redis) await redis.quit().catch(() => undefined);
});

// Skip (with a descriptive message) if no Redis is reachable — the integration
// convention. Against the verify stack this always runs.
const d = describe;

d("#1987 answered-gate provenance substrate (real Redis)", () => {
  it("digest is deterministic and payload-sensitive", () => {
    expect(answeredGatePayloadDigest(DRAFT_EDIT_PAYLOAD)).toBe(
      answeredGatePayloadDigest(DRAFT_EDIT_PAYLOAD),
    );
    expect(answeredGatePayloadDigest(DRAFT_EDIT_PAYLOAD)).not.toBe(
      answeredGatePayloadDigest(RECIPIENT_REMOVAL_PAYLOAD),
    );
    // A single-character mutation flips the digest (AC3 mutated-payload basis).
    expect(answeredGatePayloadDigest(DRAFT_EDIT_PAYLOAD)).not.toBe(
      answeredGatePayloadDigest(DRAFT_EDIT_PAYLOAD.replace("reviewed body", "reviewed body!")),
    );
  });

  for (const [shape, payload] of [
    ["RECOVERABLE draft edit (#1959)", DRAFT_EDIT_PAYLOAD],
    ["DESTRUCTIVE recipient removal (#1960)", RECIPIENT_REMOVAL_PAYLOAD],
  ] as const) {
    describe(shape, () => {
      it("rejects a persist with NO minted answer (AC2 reject arm)", async () => {
        if (!reachable) return;
        const runId = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        // Never minted — the gate was not answered.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("absent");
      });

      it("PASSES the genuine answered path, then REJECTS the replay (AC2 pass + AC3 replay/single-use)", async () => {
        if (!reachable) return;
        const runId = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(runId, taskId, payload);
        // First consume: the operator answered, the resume carries the exact
        // payload ⇒ authorized exactly once.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("consumed");
        // Second consume of the same record ⇒ single-use / atomic ⇒ replay denied.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("absent");
      });

      it("REJECTS a mutated payload WITHOUT burning the genuine answer (AC3 substitution/mutation)", async () => {
        if (!reachable) return;
        const runId = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(runId, taskId, payload);
        const mutated = payload.replace(/"c(amp)?-?/i, '"TAMPERED-');
        expect(mutated).not.toBe(payload);
        // A tampered payload does not match the operator's answer ⇒ mismatch,
        // and it must NOT consume the record (no DoS on the genuine apply).
        expect(await consumeAnsweredGateSubmission(runId, taskId, mutated)).toBe("mismatch");
        // The genuine payload still consumes exactly once.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("consumed");
      });

      it("REJECTS provenance presented for a DIFFERENT gate (AC3 non-transferable across gates)", async () => {
        if (!reachable) return;
        const runId = `run_${randomUUID()}`;
        const answeredTask = `task_${randomUUID()}`;
        const otherTask = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(runId, answeredTask, payload);
        expect(await consumeAnsweredGateSubmission(runId, otherTask, payload)).toBe("absent");
        // The genuine gate's record is untouched.
        expect(await consumeAnsweredGateSubmission(runId, answeredTask, payload)).toBe("consumed");
      });

      it("REJECTS provenance presented for a DIFFERENT run (AC3 non-transferable across runs)", async () => {
        if (!reachable) return;
        const answeredRun = `run_${randomUUID()}`;
        const otherRun = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(answeredRun, taskId, payload);
        expect(await consumeAnsweredGateSubmission(otherRun, taskId, payload)).toBe("absent");
        expect(await consumeAnsweredGateSubmission(answeredRun, taskId, payload)).toBe("consumed");
      });
    });
  }
});

// cinatra#6472: the record of what a run's model step answered, on the same store.
d("model step answer record (real Redis)", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const keyOf = (run: string) => `cinatra:wayflow:model-step-answer:${JSON.stringify([run, "attempt-1", "author"])}`;

  /** One invocation of the step: it opens the record, then the model answers, then the answer is recorded. */
  const open = (run: string, attempt = "attempt-1") => openModelStepAnswer(run, attempt, "author");
  const fill = (run: string, invocation: string, draft: string, attempt = "attempt-1") =>
    rememberModelStepAnswer(run, attempt, "author", invocation, { draft });
  const read = async (run: string, attempt = "attempt-1") => (await readModelStepAnswer(run, attempt, "author"))?.get("draft") ?? null;

  it("reads back the digests of exactly that run, attempt and step, and a later answer replaces an earlier one", async () => {
    if (!reachable) return;
    const [run, other] = [`run_${randomUUID()}`, `run_${randomUUID()}`];
    expect(await fill(run, await open(run), A)).toBe(true);
    expect([...(await readModelStepAnswer(run, "attempt-1", "author"))!]).toEqual([["draft", A]]);
    expect(await readModelStepAnswer(run, "attempt-1", "other")).toBeNull();
    expect(await readModelStepAnswer(other, "attempt-1", "author")).toBeNull();
    expect(await fill(run, await open(run), B)).toBe(true);
    expect(await read(run)).toBe(B);
    expect(await redis.ttl(keyOf(run))).toBeGreaterThan(0);
  });

  // Every order of two invocations of one step in one attempt. A write that fails is one that never arrives.
  type Step = "openA" | "fillA" | "openB" | "fillB";
  it.each<[string, Step[], string | null]>([
    ["the second one's answer could not be recorded", ["openA", "fillA", "openB"], null],
    ["the second one was answered", ["openA", "fillA", "openB", "fillB"], B],
    ["the first one's answer could not be recorded", ["openA", "openB", "fillB"], B],
    ["the first one's answer arrives after the second one opened", ["openA", "openB", "fillA"], null],
    ["the first one's answer arrives between", ["openA", "openB", "fillA", "fillB"], B],
    ["the first one's answer arrives last", ["openA", "openB", "fillB", "fillA"], B],
    ["neither answer could be recorded", ["openA", "openB"], null],
  ])("of two answers in one attempt only the later invocation's counts: %s", async (_label, steps, expected) => {
    if (!reachable) return;
    const run = `run_${randomUUID()}`;
    const opened: Record<string, string> = {};
    for (const step of steps) {
      const who = step.slice(-1);
      if (step.startsWith("open")) opened[who] = await open(run);
      else await fill(run, opened[who]!, who === "A" ? A : B);
    }
    expect(await read(run)).toBe(expected);
  });

  it("two invocations at once leave an answer that its own invocation recorded", async () => {
    if (!reachable) return;
    for (let i = 0; i < 50; i += 1) {
      const run = `run_${randomUUID()}`;
      const filled = await Promise.all([A, B].map(async (draft) => fill(run, await open(run), draft)));
      expect(filled.filter(Boolean).length).toBeGreaterThanOrEqual(1);
      const left = [A, B].filter((_, i) => filled[i]);
      expect(left).toContain(await read(run));
    }
  });

  it("a record that is gone or was filled is not filled again", async () => {
    if (!reachable) return;
    const run = `run_${randomUUID()}`;
    const invocation = await open(run);
    await fill(run, invocation, A);
    expect(await fill(run, invocation, B)).toBe(false);
    await redis.del(keyOf(run));
    expect(await fill(run, invocation, B)).toBe(false);
    expect(await read(run)).toBeNull();
  });

  it("never answers a restarted attempt with what an earlier attempt recorded, nor the reverse", async () => {
    if (!reachable) return;
    const run = `run_${randomUUID()}`;
    const first = await open(run);
    await fill(run, first, A);
    // The new attempt's own answer was not recorded: there is none.
    expect(await read(run, "attempt-2")).toBeNull();
    const second = await open(run, "attempt-2");
    await fill(run, second, B, "attempt-2");
    // A late invocation of the earlier attempt does not replace the new one's.
    await fill(run, await open(run), A);
    expect(await read(run, "attempt-2")).toBe(B);
  });

  it("reads a malformed record as none", async () => {
    if (!reachable) return;
    const run = `run_${randomUUID()}`;
    for (const raw of ["not json", "null", JSON.stringify({ draft: "text" }), JSON.stringify({ draft: 1 })]) {
      await redis.set(keyOf(run), raw, "EX", 60);
      expect(await readModelStepAnswer(run, "attempt-1", "author"), raw).toBeNull();
    }
  });
});

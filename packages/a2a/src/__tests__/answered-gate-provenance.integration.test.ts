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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

// Only the store tests need Redis. The digest runs even when Redis is down.
function requireRedis() {
  beforeEach((context) => {
    if (!reachable) context.skip("Redis is unreachable");
  });
}

describe("#1987 answered-gate provenance substrate (real Redis)", () => {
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
      requireRedis();
      // red-first-pin: rejects a persist with NO minted answer (AC2 reject arm)
      it("rejects a persist with NO minted answer (AC2 reject arm)", async () => {
        const runId = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        // Never minted — the gate was not answered.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("absent");
      });

      // red-first-pin: PASSES the genuine answered path, then REJECTS the replay (AC2 pass + AC3 replay/single-use)
      it("PASSES the genuine answered path, then REJECTS the replay (AC2 pass + AC3 replay/single-use)", async () => {
        const runId = `run_${randomUUID()}`;
        const taskId = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(runId, taskId, payload);
        // First consume: the operator answered, the resume carries the exact
        // payload ⇒ authorized exactly once.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("consumed");
        // Second consume of the same record ⇒ single-use / atomic ⇒ replay denied.
        expect(await consumeAnsweredGateSubmission(runId, taskId, payload)).toBe("absent");
      });

      // red-first-pin: REJECTS a mutated payload WITHOUT burning the genuine answer (AC3 substitution/mutation)
      it("REJECTS a mutated payload WITHOUT burning the genuine answer (AC3 substitution/mutation)", async () => {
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

      // red-first-pin: REJECTS provenance presented for a DIFFERENT gate (AC3 non-transferable across gates)
      it("REJECTS provenance presented for a DIFFERENT gate (AC3 non-transferable across gates)", async () => {
        const runId = `run_${randomUUID()}`;
        const answeredTask = `task_${randomUUID()}`;
        const otherTask = `task_${randomUUID()}`;
        await rememberAnsweredGateSubmission(runId, answeredTask, payload);
        expect(await consumeAnsweredGateSubmission(runId, otherTask, payload)).toBe("absent");
        // The genuine gate's record is untouched.
        expect(await consumeAnsweredGateSubmission(runId, answeredTask, payload)).toBe("consumed");
      });

      // red-first-pin: REJECTS provenance presented for a DIFFERENT run (AC3 non-transferable across runs)
      it("REJECTS provenance presented for a DIFFERENT run (AC3 non-transferable across runs)", async () => {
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
describe("model step answer record (real Redis)", () => {
  requireRedis();
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const keyOf = (contextId: string) => `cinatra:wayflow:model-step-answer:${JSON.stringify([contextId, "attempt-1", "author"])}`;

  /** One invocation of the step: it opens the record, then the model answers, then the answer is recorded. */
  const open = (contextId: string, attempt = "attempt-1") => openModelStepAnswer(contextId, attempt, "author");
  const fill = (contextId: string, invocation: string, draft: string, attempt = "attempt-1") =>
    rememberModelStepAnswer(contextId, attempt, "author", invocation, { draft });
  const read = async (contextId: string, attempt = "attempt-1") => (await readModelStepAnswer(contextId, attempt, "author"))?.get("draft") ?? null;

  // red-first-expect: is not a function
  it("reads back the digests of exactly that contextId, attempt and step, and a later answer replaces an earlier one", async () => {
    const [contextId, other] = [`ctx_${randomUUID()}`, `ctx_${randomUUID()}`];
    expect(await fill(contextId, await open(contextId), A)).toBe(true);
    expect([...(await readModelStepAnswer(contextId, "attempt-1", "author"))!]).toEqual([["draft", A]]);
    expect(await readModelStepAnswer(contextId, "attempt-1", "other")).toBeNull();
    expect(await readModelStepAnswer(other, "attempt-1", "author")).toBeNull();
    expect(await fill(contextId, await open(contextId), B)).toBe(true);
    expect(await read(contextId)).toBe(B);
    expect(await redis.ttl(keyOf(contextId))).toBeGreaterThan(0);
  });

  // Every order of two invocations of one step in one attempt. A write that fails is one that never arrives.
  type Step = "openA" | "fillA" | "openB" | "fillB";
  // red-first-expect: is not a function
  it.each<[string, Step[], string | null]>([
    ["the second one's answer could not be recorded", ["openA", "fillA", "openB"], null],
    ["the second one was answered", ["openA", "fillA", "openB", "fillB"], B],
    ["the first one's answer could not be recorded", ["openA", "openB", "fillB"], B],
    ["the first one's answer arrives after the second one opened", ["openA", "openB", "fillA"], null],
    ["the first one's answer arrives between", ["openA", "openB", "fillA", "fillB"], B],
    ["the first one's answer arrives last", ["openA", "openB", "fillB", "fillA"], B],
    ["neither answer could be recorded", ["openA", "openB"], null],
  ])("of two answers in one attempt only the later invocation's counts: %s", async (_label, steps, expected) => {
    const contextId = `ctx_${randomUUID()}`;
    const opened: Record<string, string> = {};
    for (const step of steps) {
      const who = step.slice(-1);
      if (step.startsWith("open")) opened[who] = await open(contextId);
      else await fill(contextId, opened[who]!, who === "A" ? A : B);
    }
    expect(await read(contextId)).toBe(expected);
  });

  // red-first-expect: is not a function
  it("two invocations at once leave an answer that its own invocation recorded", async () => {
    for (let i = 0; i < 50; i += 1) {
      const contextId = `ctx_${randomUUID()}`;
      const filled = await Promise.all([A, B].map(async (draft) => fill(contextId, await open(contextId), draft)));
      expect(filled.filter(Boolean).length).toBeGreaterThanOrEqual(1);
      const left = [A, B].filter((_, i) => filled[i]);
      expect(left).toContain(await read(contextId));
    }
  });

  // red-first-expect: is not a function
  it("a record that is gone or was filled is not filled again", async () => {
    const contextId = `ctx_${randomUUID()}`;
    const invocation = await open(contextId);
    await fill(contextId, invocation, A);
    expect(await fill(contextId, invocation, B)).toBe(false);
    await redis.del(keyOf(contextId));
    expect(await fill(contextId, invocation, B)).toBe(false);
    expect(await read(contextId)).toBeNull();
  });

  // red-first-expect: is not a function
  it("never answers a restarted attempt with what an earlier attempt recorded, nor the reverse", async () => {
    const contextId = `ctx_${randomUUID()}`;
    const first = await open(contextId);
    await fill(contextId, first, A);
    // The new attempt's own answer was not recorded: there is none.
    expect(await read(contextId, "attempt-2")).toBeNull();
    const second = await open(contextId, "attempt-2");
    await fill(contextId, second, B, "attempt-2");
    // A late invocation of the earlier attempt does not replace the new one's.
    await fill(contextId, await open(contextId), A);
    expect(await read(contextId, "attempt-2")).toBe(B);
  });

  // red-first-expect: is not a function
  it("reads a malformed record as none", async () => {
    const contextId = `ctx_${randomUUID()}`;
    await redis.set(keyOf(contextId), "{}", "EX", 60);
    expect(await readModelStepAnswer(contextId, "attempt-1", "author")).toEqual(new Map());
    for (const raw of ["not json", "null", "false", "42", JSON.stringify("text"), JSON.stringify([A]), JSON.stringify({ draft: "text" }), JSON.stringify({ draft: 1 })]) {
      await redis.set(keyOf(contextId), raw, "EX", 60);
      expect(await readModelStepAnswer(contextId, "attempt-1", "author"), raw).toBeNull();
    }
  });
});

import "server-only";

import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";

// cinatra#6472 — what a model step answered, as digests by output name.
// One call may take as long as a command of the bridge's run-context client
// (commandTimeout in src/lib/agent-run-context-durable.ts).
// ioredis 5.11.1 schedules connect, then arms the command timer before socket
// creation and queueing. It runs through the ready check, queue and EVAL.
// socketTimeout destroys a silent socket so the client can reconnect.
//
// A timeout rejects the caller. The command can still arrive later, and after a
// reconnect ioredis can send it a second time. A late fill needs its own opening
// to be last. A late open can clear a newer answer; a reader then finds none.
//
// The store trusts the records it wrote itself. A record altered in Redis by
// something else is outside this change.
export const MODEL_STEP_ANSWER_LIMIT_MS = 1_500;
const ANSWER_TTL_S = 7 * 24 * 3600;
const ANSWER_DIGEST = /^[0-9a-f]{64}$/;

let client: Redis | undefined;

async function withStore<T>(command: (redis: Redis) => Promise<T>): Promise<T> {
  try {
    if (!client) {
      client = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
        lazyConnect: true,
        commandTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
        connectTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
        socketTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
        maxRetriesPerRequest: 1,
      });
      // Report failures to callers once, without logging each reconnect.
      client.on("error", () => {});
    }
    return await command(client);
  } catch {
    // Constructor and transport errors may include connection details.
    throw new Error("Model step answer store unavailable");
  }
}

/** Test teardown, including when the store is silent. */
export function __disconnectModelStepAnswer(): void {
  client?.disconnect();
  client = undefined;
}

/** With `pauseTaskId`: the answer as it stood when the run paused for a person at that task. */
function modelStepAnswerKey(contextId: string, executionAttemptId: string, stepId: string, pauseTaskId?: string): string {
  const parts = [contextId, executionAttemptId, stepId, ...(pauseTaskId ? [pauseTaskId] : [])];
  return `cinatra:wayflow:model-step-answer:${JSON.stringify(parts)}`;
}

const openRecordOf = (invocation: string): string => JSON.stringify({ open: invocation });

/** Replace any previous answer and return the invocation that can fill this record. */
export async function openModelStepAnswer(contextId: string, executionAttemptId: string, stepId: string): Promise<string> {
  if (!contextId || !executionAttemptId || !stepId) throw new Error("a model step's answer record needs its context, attempt and step");
  const invocation = randomUUID();
  const key = modelStepAnswerKey(contextId, executionAttemptId, stepId);
  await withStore((redis) => redis.set(key, openRecordOf(invocation), "EX", ANSWER_TTL_S));
  return invocation;
}

const FILL_MODEL_STEP_ANSWER_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

// Take the entries once so the values we check are the ones we store.
function answerEntries(value: unknown): [string, string][] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every(([, digest]) => typeof digest === "string" && ANSWER_DIGEST.test(digest))) return null;
  return entries as [string, string][];
}

/**
 * Fill once. False when this opening is not the last one, is gone or was filled already;
 * also when the reply to a fill was lost and its second sending met the filled
 * record. The outputs are nested, so no output name makes a filled record look open.
 */
export async function rememberModelStepAnswer(
  contextId: string,
  executionAttemptId: string,
  stepId: string,
  invocation: string,
  digests: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (!contextId || !executionAttemptId || !stepId || !invocation) return false;
  const key = modelStepAnswerKey(contextId, executionAttemptId, stepId);
  const entries = answerEntries(digests);
  if (!entries) throw new Error("Invalid model step answer digest");
  const record = JSON.stringify({ answers: Object.fromEntries(entries) });
  const filled = await withStore((redis) =>
    redis.eval(FILL_MODEL_STEP_ANSWER_LUA, 1, key, openRecordOf(invocation), record, ANSWER_TTL_S),
  );
  return filled === 1;
}

/**
 * Keep the step's answer as it stands now under the pause the person is asked at, so a later call of the step does
 * not change what the person was asked about. The first copy of a pause stays. It lives as long as its record.
 */
export async function keepModelStepAnswerForPause(
  contextId: string,
  executionAttemptId: string,
  stepId: string,
  pauseTaskId: string,
): Promise<void> {
  if (!contextId || !executionAttemptId || !stepId || !pauseTaskId) return;
  await withStore((redis) => redis.copy(modelStepAnswerKey(contextId, executionAttemptId, stepId),
    modelStepAnswerKey(contextId, executionAttemptId, stepId, pauseTaskId)));
}

/** Open, absent, expired or malformed records read as null. Rejects when the store does not answer. With
 * `pauseTaskId` it reads the copy kept for that pause (`keepModelStepAnswerForPause`). */
export async function readModelStepAnswer(
  contextId: string,
  executionAttemptId: string,
  stepId: string,
  pauseTaskId?: string,
): Promise<ReadonlyMap<string, string> | null> {
  if (!contextId || !executionAttemptId || !stepId) return null;
  const raw = await withStore((redis) => redis.get(modelStepAnswerKey(contextId, executionAttemptId, stepId, pauseTaskId)));
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const fields = Object.entries(parsed);
    if (fields.length !== 1 || fields[0]?.[0] !== "answers") return null;
    const entries = answerEntries(fields[0][1]);
    return entries ? new Map(entries) : null;
  } catch {
    return null;
  }
}

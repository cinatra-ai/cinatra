import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __disconnectModelStepAnswer,
  MODEL_STEP_ANSWER_LIMIT_MS,
  openModelStepAnswer,
  readModelStepAnswer,
  rememberModelStepAnswer,
} from "../model-step-answer";

let redis: Redis;
let reachable = false;

beforeAll(async () => {
  const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6579";
  vi.stubEnv("REDIS_URL", url);
  redis = new Redis(url, {
    lazyConnect: true,
    retryStrategy: () => null,
    connectTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
    commandTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
    socketTimeout: MODEL_STEP_ANSWER_LIMIT_MS,
  });
  redis.on("error", () => {});
  reachable = await redis.ping().then(() => true, () => false);
});

afterAll(() => {
  __disconnectModelStepAnswer();
  redis?.disconnect();
  vi.unstubAllEnvs();
});

describe("model step answer record (real Redis)", () => {
  beforeEach((context) => {
    if (!reachable) context.skip("Redis is unreachable");
  });

  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const keyOf = (contextId: string) => `cinatra:wayflow:model-step-answer:${JSON.stringify([contextId, "attempt-1", "author"])}`;
  const open = (contextId: string, attempt = "attempt-1") => openModelStepAnswer(contextId, attempt, "author");
  const fill = (contextId: string, invocation: string, draft: string, attempt = "attempt-1") =>
    rememberModelStepAnswer(contextId, attempt, "author", invocation, { draft });
  const read = async (contextId: string, attempt = "attempt-1") =>
    (await readModelStepAnswer(contextId, attempt, "author"))?.get("draft") ?? null;

  it("reads only that context, attempt and step, and replaces an earlier answer", async () => {
    const contextId = randomUUID();
    expect(await fill(contextId, await open(contextId), A)).toBe(true);
    expect(await readModelStepAnswer(contextId, "attempt-1", "author")).toEqual(new Map([["draft", A]]));
    expect(await readModelStepAnswer(contextId, "attempt-1", "other")).toBeNull();
    expect(await readModelStepAnswer(randomUUID(), "attempt-1", "author")).toBeNull();
    expect(await fill(contextId, await open(contextId), B)).toBe(true);
    expect(await read(contextId)).toBe(B);
  });

  it("lives seven days from its last write", async () => {
    const contextId = randomUUID();
    const week = 7 * 24 * 3600;
    const invocation = await open(contextId);
    const opened = await redis.ttl(keyOf(contextId));
    expect(opened).toBeLessThanOrEqual(week);
    expect(week - opened).toBeLessThan(60);
    await redis.expire(keyOf(contextId), 100);
    expect(await fill(contextId, invocation, A)).toBe(true);
    const left = await redis.ttl(keyOf(contextId));
    expect(left).toBeLessThanOrEqual(week);
    expect(week - left).toBeLessThan(60);
  });

  // Every order of two invocations in one attempt. A failed write never arrives.
  type Step = "openA" | "fillA" | "openB" | "fillB";
  it.each<[string, Step[], string | null]>([
    ["the second answer is missing", ["openA", "fillA", "openB"], null],
    ["both answered in order", ["openA", "fillA", "openB", "fillB"], B],
    ["the first answer is missing", ["openA", "openB", "fillB"], B],
    ["the first answer arrives after the second opening", ["openA", "openB", "fillA"], null],
    ["the first answer arrives between", ["openA", "openB", "fillA", "fillB"], B],
    ["the first answer arrives last", ["openA", "openB", "fillB", "fillA"], B],
    ["neither answer arrives", ["openA", "openB"], null],
  ])("only the later invocation counts when %s", async (_label, steps, expected) => {
    const contextId = randomUUID();
    const opened: Record<string, string> = {};
    for (const step of steps) {
      const who = step.slice(-1);
      if (step.startsWith("open")) opened[who] = await open(contextId);
      else await fill(contextId, opened[who]!, who === "A" ? A : B);
    }
    expect(await read(contextId)).toBe(expected);
  });

  it("two invocations at once leave an answer that its own invocation recorded", async () => {
    for (let i = 0; i < 50; i += 1) {
      const contextId = randomUUID();
      const filled = await Promise.all([A, B].map(async (draft) => fill(contextId, await open(contextId), draft)));
      expect(filled.filter(Boolean).length).toBeGreaterThanOrEqual(1);
      expect([A, B].filter((_, index) => filled[index])).toContain(await read(contextId));
    }
  });

  it("a record that is gone or was filled is not filled again", async () => {
    const contextId = randomUUID();
    const invocation = await open(contextId);
    await fill(contextId, invocation, A);
    expect(await fill(contextId, invocation, B)).toBe(false);
    expect(await read(contextId)).toBe(A);
    await redis.del(keyOf(contextId));
    expect(await fill(contextId, invocation, B)).toBe(false);
    expect(await read(contextId)).toBeNull();
  });

  it("keeps answers separate across restarted attempts in both directions", async () => {
    const contextId = randomUUID();
    await fill(contextId, await open(contextId), A);
    expect(await read(contextId, "attempt-2")).toBeNull();
    await fill(contextId, await open(contextId, "attempt-2"), B, "attempt-2");
    expect(await read(contextId)).toBe(A);
    await fill(contextId, await open(contextId), A);
    expect(await read(contextId, "attempt-2")).toBe(B);
  });

  it("cannot fill again with the digest of an output named open", async () => {
    const step = [randomUUID(), "attempt-1", "author"] as const;
    expect(await rememberModelStepAnswer(...step, await openModelStepAnswer(...step), { open: B })).toBe(true);
    expect(await rememberModelStepAnswer(...step, B, { draft: A })).toBe(false);
    expect(await readModelStepAnswer(...step)).toEqual(new Map([["open", B]]));
  });

  it("reads open, answers and __proto__ as output names", async () => {
    const step = [randomUUID(), "attempt-1", "author"] as const;
    const outputs = { open: A, answers: B, ["__proto__"]: "c".repeat(64) };
    expect(await rememberModelStepAnswer(...step, await openModelStepAnswer(...step), outputs)).toBe(true);
    expect(await readModelStepAnswer(...step)).toEqual(new Map(Object.entries(outputs)));
  });

  it("reads a filled record without outputs as an empty map", async () => {
    const contextId = randomUUID();
    await rememberModelStepAnswer(contextId, "attempt-1", "author", await open(contextId), {});
    expect(await readModelStepAnswer(contextId, "attempt-1", "author")).toEqual(new Map());
  });

  it("reads a malformed record as none", async () => {
    const contextId = randomUUID();
    for (const raw of ["not json", "null", "false", "42", JSON.stringify("text"), JSON.stringify([A]),
      "{}", JSON.stringify({ draft: A }), JSON.stringify({ answers: {}, extra: A }),
      JSON.stringify({ answers: null }), JSON.stringify({ answers: [A] }),
      JSON.stringify({ answers: { draft: "text" } }), JSON.stringify({ answers: { draft: 1 } })]) {
      await redis.set(keyOf(contextId), raw, "EX", 60);
      expect(await readModelStepAnswer(contextId, "attempt-1", "author"), raw).toBeNull();
    }
  });
});

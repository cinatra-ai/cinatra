// cinatra#7013: the check of a proposed package runs with a time limit, and the checks of a
// server run one after the other. The files and their rules are real; the thread is the real
// one, or one that never answers.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

const thread = vi.hoisted(() => ({ limit: null as null | number, code: null as null | string, running: 0, most: 0, started: 0 }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  function Worker(file: URL, options: never) {
    thread.started += 1;
    return new real.Worker(thread.code === null ? file : new URL(`data:text/javascript,${encodeURIComponent(thread.code)}`), options);
  }
  return { ...real, Worker, default: { ...real, Worker } };
});
vi.mock("../../../packages/extensions/check/src/supervise.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/supervise.mjs")>();
  return { ...real, superviseThread: ((prepare, options) => {
    thread.most = Math.max(thread.most, (thread.running += 1));
    return real.superviseThread(prepare, { ...options, timeoutMs: thread.limit ?? options.timeoutMs }).finally(() => void (thread.running -= 1));
  }) as typeof real.superviseThread };
});

import { checkProposedFiles } from "@/lib/extension-creation-request-files";

const files = [
  { path: "package.json", content: JSON.stringify({ name: "@example/made-up-skill", version: "0.1.0", cinatra: { kind: "skill" } }) },
  { path: "skills/made-up/SKILL.md", content: "---\nname: made-up\ndescription: Use when a text is made up.\n---\n\nSay so.\n" },
];
const check = (...more: typeof files) => checkProposedFiles("skill", [...files, ...more], { isExactVersion: () => true } as never);
const PASSED = { ok: true, packageName: "@example/made-up-skill", packageVersion: "0.1.0" };

// A folder of its own for the proposals: another test counts those in the shared one.
const own = mkdtempSync(join(tmpdir(), "proposal-reading-"));
vi.stubEnv("TMPDIR", own);
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(own, { recursive: true, force: true });
});

beforeEach(() => void Object.assign(thread, { limit: null, code: null, running: 0, most: 0, started: 0 }));
afterEach(() => void vi.useRealTimers());

// red-first-expect: to deeply equal { ok: false
it("refuses a proposal whose check does not end", async () => {
  Object.assign(thread, { limit: 200, code: "for (;;);" });
  expect(await check()).toEqual({ ok: false, refusals: [{ rule: "proposal.not-read", detail: "the check of its files did not end within 20 seconds." }] });
});

// What the thread throws comes back as a refusal with the rule that names it.
// red-first-pin: names a file that the rules cannot read: one that is nested too deep
// red-first-pin: names a file that the rules cannot read: one that does not parse
it.each([
  ["one that is nested too deep", `import "react";\n${"(".repeat(20_000)}1${")".repeat(20_000)};\n`, "proposal.nesting-too-deep"],
  ["one that does not parse", 'import "react";\nimport {', "proposal.code-unreadable"],
])("names a file that the rules cannot read: %s", async (_what, content, rule) => {
  expect(await check({ path: "skills/made-up/scripts/a.mjs", content })).toMatchObject({ ok: false, refusals: [{ rule }] });
});

// red-first-expect: to deeply equal { started: 3
it("checks one proposal at a time, each in one thread", async () => {
  const answers = await Promise.all([check(), check(), check()]);
  expect({ started: thread.started, most: thread.most }).toEqual({ started: 3, most: 1 });
  expect(answers).toEqual([PASSED, PASSED, PASSED]);
});

// red-first-expect: to be 1
it("refuses a proposal that waited 60 seconds for the others, and checks the next one", async () => {
  // The first check never ends by itself. Its thread is ended when the wait of the second is over.
  Object.assign(thread, { limit: 3_000, code: "for (;;);" });
  const first = check();
  await vi.waitFor(() => expect(thread.started).toBe(1));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const second = check();
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), { timeout: 2_000, interval: 5 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await second).toEqual({ ok: false, refusals: [{ rule: "proposal.check-busy", detail: "Another proposal is being checked. Try again in a moment." }] });
  expect(thread.started).toBe(1);
  vi.useRealTimers();
  expect(await first).toMatchObject({ ok: false, refusals: [{ rule: "proposal.not-read" }] });
  Object.assign(thread, { limit: null, code: null });
  expect(await check()).toEqual(PASSED);
});

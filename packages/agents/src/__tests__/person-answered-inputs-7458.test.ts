/**
 * cinatra#7458 — which doors may record a setup answer as the person's own. Only the signed-in person's Continue and the
 * website widget's Continue do. A start that brings its inputs (the run tool, the chat's named start, another service, a
 * schedule, a copy) and every other answer road leave the record alone.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../../../..");
const sources = ["src", ...readdirSync(join(ROOT, "packages")).map((name) => `packages/${name}/src`)].flatMap((dir) => {
  try {
    return readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((file) => join(dir, file));
  } catch { return []; }
}).filter((file) => /\.tsx?$/.test(file) && !/__tests__|\.test\.|node_modules/.test(file))
  .map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
const naming = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

describe("the record of a person's setup answers", () => {
  it("is written by the resume of the setup form alone", () => {
    // red-first-expect: the only modules that name the record
    expect(naming(/personAnsweredInputs|person_answered_inputs/), "the only modules that name the record").toEqual([
      "packages/agents/src/resume-run-from-setup-approval.ts",
      "packages/agents/src/run-action-decision-consumption.ts",
      "packages/agents/src/schema.ts",
      "src/lib/agent-run-created-at-schema.ts",
    ]);
    expect(naming(/personAnswers:/)).toEqual([
      "packages/agents/src/review-task-actions.ts",
      "packages/agents/src/run-action-decision-consumption.ts",
    ]);
  });

  it("is asked for by the person's two doors alone", () => {
    const calls = sources.flatMap(({ file, text }) =>
      Array.from(text.matchAll(/await approve(?:ReviewTaskInternal)?\(([\s\S]*?)\n\s*\);/g), ([, args]) => ({ file, person: /"person"/.test(args!) })));
    expect(calls.filter((call) => call.person).map((call) => call.file).sort()).toEqual([
      "packages/agents/src/actions.ts",
      "packages/agents/src/agent-hitl-screen-submit.ts",
    ]);
    expect([...new Set(calls.filter((call) => !call.person).map((call) => call.file))].sort()).toEqual([
      "packages/agents/src/mcp/handlers.ts",
      "src/app/api/a2a/resume/route.ts",
      "src/lib/lifecycle/lent-action-mcp.ts",
    ]);
  });
});

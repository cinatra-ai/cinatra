import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HOST_PASSTHROUGH_URL } from "@cinatra-ai/agents/artifact-binding";
import { PASSTHROUGH_STEP_REFUSALS, readPassthroughStepRefusal } from "@cinatra-ai/agents/run-status";
import { passthroughStepRefusalText } from "../run-action-refusal";

const prefix = `error executing POST request to ${HOST_PASSTHROUGH_URL}: 403, `;
const code = "passthrough_step_unverified";
const error = "The host could not verify which step of the running agent made this call.";
const failure = prefix + JSON.stringify({ error, code });

describe("passthrough step failure text", () => {
  it("uses the same refusal codes and sentences in the WayFlow loader", () => {
    const loader = readFileSync(new URL("../../../docker/wayflow/agent_loader.py", import.meta.url), "utf8");
    const pairs = loader.match(/^_PASSTHROUGH_STEP_REFUSALS = (\{[\s\S]*?^\})/m);
    expect(pairs && JSON.parse(pairs[1]!)).toEqual(PASSTHROUGH_STEP_REFUSALS);
  });

  it.each([
    ["passthrough_step_unverified", "The host could not verify which step of the running agent made this call."],
    ["passthrough_step_tool_not_listed", "This step of the agent's flow does not call this tool."],
    ["passthrough_step_not_publishing", "This tool writes outside, so only a top-level publishing step of the agent's flow may call it."],
    ["passthrough_step_declaration_refused", "The connector's declaration of this tool does not allow a flow step to call it."],
    ["passthrough_step_arguments_invalid", "The tool does not accept the arguments of this call."],
    ["passthrough_step_argument_unreadable", "The flow writes an argument of this call in a form the host cannot compare with what the person released."],
    ["passthrough_step_argument_not_released", "An argument of this call is not what the person released."],
    ["passthrough_step_argument_not_shown", "An argument of this call was not shown to the person who released it."],
    ["passthrough_step_answer_not_recorded", "An argument of this call is not what the agent's model step answered in this run."],
    ["passthrough_step_answer_not_sent", "No person sent this answer on, so it is not filed."],
    ["passthrough_step_answer_already_filed", "This answer was already filed. A person must send a new one."],
    ["passthrough_step_not_authorized", "The person this run works for may not call this tool here."],
    ["action_executed_source_missing_or_stale", "The run has stopped, or it no longer runs the flow this step belongs to."],
    ["action_run_source_stale", "The run has stopped, or it no longer runs the flow this step belongs to."],
    ["action_person_decision_already_consumed", "This release was already used for one call. A person must release the step again."],
    ["action_release_on_earlier_reviews", "This release rests on a review of an earlier run, so a flow step cannot write with it."],
  ])("reads the host sentence for %s", (code, sentence) => {
    expect(passthroughStepRefusalText(code)).toBe(sentence);
    // red-first-expect: is not a function
    expect(readPassthroughStepRefusal(prefix + JSON.stringify({ error: sentence, code }))).toEqual({ code, sentence });
  });

  it.each([
    ["another address", failure.replace(HOST_PASSTHROUGH_URL, "http://app.test:3000/api/agents/passthrough")],
    ["another path before the call", failure.replace(HOST_PASSTHROUGH_URL, "http://app.test:3000/other/api/agents/passthrough")],
    ["another secure address", failure.replace(HOST_PASSTHROUGH_URL, "https://other.test/api/agents/passthrough")],
    ["a path in front", failure.replace("/api/", "/other/api/")],
    ["a slash at the end", failure.replace("/passthrough", "/passthrough/")],
    ["another route", failure.replace("/passthrough", "/other")],
    ["the path in a query", failure.replace("/api/", "/other?next=/api/")],
    ["another status", failure.replace("403", "500")],
    ["another method", failure.replace("POST", "GET")],
    ["another sentence", prefix + JSON.stringify({ error: "another sentence", code })],
    ["an unknown code", prefix + JSON.stringify({ error, code: "unknown" })],
    ["the general sentence", prefix + JSON.stringify({ error: "The run's tool call was refused.", code })],
    ["a field too many", prefix + JSON.stringify({ error, code, extra: true })],
    ["no JSON", prefix + "{broken}"],
    ["a list", prefix + "[]"],
    ["words before", "before " + failure],
    ["words after", failure + " after"],
    ["a line break after", failure + "\n"],
  ])("leaves a text with %s unchanged", (_what, text) => {
    // red-first-expect: is not a function
    expect(readPassthroughStepRefusal(text)).toBeNull();
  });
});

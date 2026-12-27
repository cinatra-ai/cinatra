import { describe, expect, it } from "vitest";
import { HOST_PASSTHROUGH_URL } from "@cinatra-ai/agents/artifact-binding";
import {
  passthroughStepRefusalText, readPassthroughStepRefusal, RUN_ACTION_REFUSED, WRITTEN_PASSTHROUGH_URL,
} from "../passthrough-step-refusal";

const prefix = `error executing POST request to ${HOST_PASSTHROUGH_URL}: 403, `;
const code = "passthrough_step_unverified";
const error = "The host could not verify which step of the running agent made this call.";
const failure = prefix + JSON.stringify({ error, code });

describe("passthrough step failure text", () => {
  it("matches the URL core writes into the flow", () => {
    expect(WRITTEN_PASSTHROUGH_URL).toBe(HOST_PASSTHROUGH_URL);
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
    ["passthrough_step_not_authorized", "The person this run works for may not call this tool here."],
    ["action_executed_source_missing_or_stale", "The run has stopped, or it no longer runs the flow this step belongs to."],
    ["action_run_source_stale", "The run has stopped, or it no longer runs the flow this step belongs to."],
    ["action_person_decision_already_consumed", "This release was already used for one call. A person must release the step again."],
    ["action_release_on_earlier_reviews", "This release rests on a review of an earlier run, so a flow step cannot write with it."],
  ])("reads the host sentence for %s", (code, sentence) => {
    expect(passthroughStepRefusalText(code)).toBe(sentence);
    expect(readPassthroughStepRefusal(prefix + JSON.stringify({ error: sentence, code }))).toEqual({ code, sentence });
  });

  it.each([
    failure.replace(HOST_PASSTHROUGH_URL, "http://app.test:3000/api/agents/passthrough"),
    failure.replace(HOST_PASSTHROUGH_URL, "http://app.test:3000/other/api/agents/passthrough"),
    failure.replace(HOST_PASSTHROUGH_URL, "https://other.test/api/agents/passthrough"),
    failure.replace("/api/", "/other/api/"),
    failure.replace("/passthrough", "/passthrough/"),
    failure.replace("/passthrough", "/other"),
    failure.replace("/api/", "/other?next=/api/"),
    failure.replace("403", "500"),
    failure.replace("POST", "GET"),
    prefix + JSON.stringify({ error: "another sentence", code }),
    prefix + JSON.stringify({ error, code: "unknown" }),
    prefix + JSON.stringify({ error: RUN_ACTION_REFUSED, code: "unknown" }),
    prefix + JSON.stringify({ error, code, extra: true }),
    prefix + "{broken}",
    prefix + "[]",
    "before " + failure,
    failure + " after",
    failure + "\n",
  ])("leaves %s unchanged", (text) => {
    expect(readPassthroughStepRefusal(text)).toBeNull();
  });
});

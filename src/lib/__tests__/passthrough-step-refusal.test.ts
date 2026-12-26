import { describe, expect, it } from "vitest";
import { passthroughStepRefusalText, readPassthroughStepRefusal, RUN_ACTION_REFUSED } from "../passthrough-step-refusal";

const prefix = "error executing POST request to http://app.test:3000/api/agents/passthrough: 403, ";
const code = "passthrough_step_unverified";
const error = passthroughStepRefusalText(code);
const failure = prefix + JSON.stringify({ error, code });

describe("passthrough step failure text", () => {
  it.each([
    "passthrough_step_unverified",
    "passthrough_step_tool_not_listed",
    "passthrough_step_not_publishing",
    "passthrough_step_declaration_refused",
    "passthrough_step_arguments_invalid",
    "passthrough_step_argument_unreadable",
    "passthrough_step_argument_not_released",
    "passthrough_step_argument_not_shown",
    "passthrough_step_not_authorized",
    "action_executed_source_missing_or_stale",
    "action_run_source_stale",
    "action_person_decision_already_consumed",
    "action_release_on_earlier_reviews",
  ])("reads the host sentence for %s", (code) => {
    const sentence = passthroughStepRefusalText(code);
    expect(sentence).not.toBe(RUN_ACTION_REFUSED);
    expect(readPassthroughStepRefusal(prefix + JSON.stringify({ error: sentence, code }))).toEqual({ code, sentence });
  });

  it.each([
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

/** The one sentence a refused run tool call is answered with. */
export const RUN_ACTION_REFUSED = "The run's tool call was refused.";

/** The sentences of a refused call that a flow step makes without a model of a tool declared `passthroughStep`
 * (cinatra#3745), by the refusal's code. Fixed texts: no tool, step or stored value is named. */
const PASSTHROUGH_STEP_REFUSALS: Readonly<Record<string, string>> = {
  passthrough_step_unverified: "The host could not verify which step of the running agent made this call.",
  passthrough_step_tool_not_listed: "This step of the agent's flow does not call this tool.",
  passthrough_step_not_publishing: "This tool writes outside, so only a top-level publishing step of the agent's flow may call it.",
  passthrough_step_declaration_refused: "The connector's declaration of this tool does not allow a flow step to call it.",
  passthrough_step_arguments_invalid: "The tool does not accept the arguments of this call.",
  passthrough_step_argument_unreadable: "The flow writes an argument of this call in a form the host cannot compare with what the person released.",
  passthrough_step_argument_not_released: "An argument of this call is not what the person released.",
  passthrough_step_argument_not_shown: "An argument of this call was not shown to the person who released it.",
  passthrough_step_not_authorized: "The person this run works for may not call this tool here.",
  action_executed_source_missing_or_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_run_source_stale: "The run has stopped, or it no longer runs the flow this step belongs to.",
  action_person_decision_already_consumed: "This release was already used for one call. A person must release the step again.",
  action_release_on_earlier_reviews: "This release rests on a review of an earlier run, so a flow step cannot write with it.",
};

/** The sentence that answers a refused call of that road; the general one for a code without its own. */
export function passthroughStepRefusalText(code: string): string {
  return Object.prototype.hasOwnProperty.call(PASSTHROUGH_STEP_REFUSALS, code) ? PASSTHROUGH_STEP_REFUSALS[code]! : RUN_ACTION_REFUSED;
}

// Keep the server-side artifact binding module out of the browser graph.
export const WRITTEN_PASSTHROUGH_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const refusalPrefix = `error executing POST request to ${WRITTEN_PASSTHROUGH_URL}: 403, `;

/** Read a fixed host refusal from the runtime's failed POST message. */
export function readPassthroughStepRefusal(text: string): { code: string; sentence: string } | null {
  if (typeof text !== "string" || !text.startsWith(refusalPrefix)) return null;
  const payload = text.slice(refusalPrefix.length);
  if (!/^\{.*\}$/.test(payload)) return null;
  try {
    const body: Record<string, unknown> = JSON.parse(payload);
    const { code } = body;
    if (typeof code !== "string" || !Object.hasOwn(PASSTHROUGH_STEP_REFUSALS, code)) return null;
    const sentence = PASSTHROUGH_STEP_REFUSALS[code]!;
    if (body.error !== sentence || Object.keys(body).length !== 2) return null;
    return { code, sentence };
  } catch {
    return null;
  }
}

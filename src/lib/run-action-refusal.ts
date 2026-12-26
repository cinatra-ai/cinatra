// cinatra#3745: the fixed answer to a refused run tool call.
//
// Three refusal classes end a run's tool call: the outward-action refusal and
// the action-check refusal of the host's argument preparation
// (`@/lib/extension-host-context`), and the step-tool policy refusal of the run
// store (`@cinatra-ai/agents/store`). A road that answers a refused call reads
// the code here and answers 403 with one fixed sentence and that code, never
// with exception text. Each class is matched by identity, by
// `runActionRefusalClassCode` of the host's argument preparation, which names
// all three (this module never loads the run store itself). That module is
// loaded only for an error that carries one of the class names, so an ordinary
// error never loads it and keeps its road's generic answer.
// An error with the zod marker, or with a marker that cannot be read, is no
// refusal here, whatever its class: the zod marker takes precedence for every
// marked error (cinatra#4465), so the road's caller-facing answer
// (`@/lib/passthrough-refusal`) answers it from its issues or with its fixed
// sentence.

import { carriesZodMarker } from "@/lib/passthrough-refusal";

/** The one sentence a refused run tool call is answered with. */
export const RUN_ACTION_REFUSED = "The run's tool call was refused.";

export const EARLIER_RELEASE = "action_already_used_in_run";
export const SETTLED_ITEM = "This item was already sent or tried without an answer in this run. It is settled. Do not call again for this item.";

export function runActionRefusalText(code: string): string {
  return code === EARLIER_RELEASE ? SETTLED_ITEM : RUN_ACTION_REFUSED;
}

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
  return Object.prototype.hasOwnProperty.call(PASSTHROUGH_STEP_REFUSALS, code) ? PASSTHROUGH_STEP_REFUSALS[code]! : runActionRefusalText(code);
}

const REFUSAL_CLASS_NAMES: ReadonlySet<string> = new Set([
  "OutwardActionRefusal", "ArtifactActionCheckRefusal", "RunStepToolPolicyRefusal",
]);

/** The code of a refused run tool call, or null for every other error and for every error with the zod marker. */
export async function runActionRefusalCode(err: unknown): Promise<string | null> {
  if (carriesZodMarker(err)) return null;
  // A class question that throws there answers true (no refusal); the roads catch any later throw.
  if (!(err instanceof Error) || !REFUSAL_CLASS_NAMES.has(err.name)) return null;
  try {
    const { runActionRefusalClassCode } = await import("@/lib/extension-host-context");
    return runActionRefusalClassCode(err);
  } catch {
    return null;
  }
}

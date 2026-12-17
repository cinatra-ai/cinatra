// ---------------------------------------------------------------------------
// The call a flow step makes of a connector's tool without a model, read from the run's bound flow (cinatra#3745).
//
// A connector declares which of its tools such a step may call (`passthroughStep`, "read" or "publishing"). The flow
// says which step calls which tool: the step's own `data.tool`, written as a fixed text. Everything here is read from
// the flow the run was dispatched with (its bound source), never from the request.
//
// For a publishing call this module also answers what may be sent. The card in front of the step froze the values that
// the flow hands to the step (the decision's surfaced values). The step's `data.input` says how the flow turns those
// values into the tool's arguments. So the host builds the arguments again from these two and compares them with the
// ones that came in: a step can send only what its own written flow makes of the frozen values. Two forms of a text
// are read, after its `{# comments #}`: fixed text with `{{ name }}` for a text or a whole number, and JSON text with
// `{{ name | tojson }}`. Every other form (a condition, a filter, an expression) is refused, never guessed at.
//
// Not every frozen value is drawn on the card. One that is not (a body too long for a row, the identity of the page's
// state) is served only when the card shows the stored items it releases and the value comes from a step that calls
// the host's own passthrough route: never from a model step, an agent, the start input or an echo of a step's input.
// WHAT THIS CANNOT TELL: that such a step took the value out of the shown item unchanged. Only the agent's own code
// knows how its item is written. The fixed texts of the flow are not shown either; they are the installed agent's.
// ---------------------------------------------------------------------------
import { isDeepStrictEqual } from "node:util";

import { RunStepToolPolicyRefusal } from "./agent-run-serde";
import { isHostPassthroughUrl } from "./artifact-binding";
import { drawnPublishText, publishRowKind, type PublishRowDeclaration } from "./publish-decision-card";
import { forEachRunStep } from "./validate-oas-runtime-invariants";

type Json = Record<string, unknown>;
const refuse = (code: string): never => { throw new RunStepToolPolicyRefusal(code); };
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o: Json, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const refOf = (v: unknown): string | null =>
  isRecord(v) && typeof v.$component_ref === "string" ? v.$component_ref : null;

/** The `data` of the bound flow's step `stepId` when every node of that id calls the host's passthrough route with
 *  exactly this tool, written as fixed text; refused otherwise (`passthrough_step_tool_not_listed`). */
export function assertPassthroughStepTool(source: string, stepId: string, toolName: string): { flow: Json; data: Json } {
  let flow: unknown;
  try { flow = JSON.parse(source); } catch { return refuse("passthrough_step_tool_not_listed"); }
  const calls: unknown[] = [];
  forEachRunStep(flow, ({ node, id }) => {
    if (id !== stepId) return;
    calls.push(node.component_type === "ApiNode" && isHostPassthroughUrl(node.url) ? node.data : null);
  });
  if (!isRecord(flow) || calls.length === 0 || !calls.every((data) => isRecord(data) && data.tool === toolName)) {
    return refuse("passthrough_step_tool_not_listed");
  }
  return { flow, data: calls[0] as Json };
}

/** True when every data edge into this input of the top-level step comes from a step that calls the host's passthrough
 *  route and does not echo its own input. */
function comesFromCodeSteps(flow: Json, stepId: string, input: string): boolean {
  const refs = isRecord(flow.$referenced_components) ? flow.$referenced_components : {};
  const edges = Array.isArray(flow.data_flow_connections) ? flow.data_flow_connections : [];
  // An edge this cannot read could be one into the input, so it counts against it.
  const into = edges.filter((e) => !isRecord(e) || refOf(e.destination_node) === null ||
    (refOf(e.destination_node) === stepId && e.destination_input === input));
  return into.length > 0 && into.every((e) => {
    const from = isRecord(e) ? refOf(e.source_node) : null;
    const node = from === null ? undefined : own(refs, from);
    return isRecord(node) && node.component_type === "ApiNode" && isHostPassthroughUrl(node.url) &&
      isRecord(node.data) && !node.data.result_input_passthrough;
  });
}

// A comment, `{{ name }}` or `{{ name | tojson }}`, or the opening of any other template form.
const TEMPLATE = /\{#[\s\S]*?#\}|\{\{\s*([A-Za-z_]\w*)\s*(\|\s*tojson\s*)?\}\}|\{[{%#]/g;

/** A whole number JavaScript cannot hold exactly would be sent as another one. */
function assertExactNumbers(value: unknown): void {
  if (typeof value === "number" && !Number.isSafeInteger(value) && (Number.isInteger(value) || !Number.isFinite(value))) {
    refuse("passthrough_step_argument_unreadable");
  }
  if (value !== null && typeof value === "object") for (const child of Object.values(value)) assertExactNumbers(child);
}

/** The one argument value the flow's written form makes of the frozen values; refused when the sent one differs. */
function reviewedValue(written: unknown, sent: unknown, take: (name: string) => unknown): unknown {
  if (Array.isArray(written)) {
    if (!Array.isArray(sent) || sent.length !== written.length) return refuse("passthrough_step_argument_not_released");
    return written.map((entry, i) => reviewedValue(entry, sent[i], take));
  }
  if (isRecord(written)) {
    if (!isRecord(sent) || !isDeepStrictEqual(Object.keys(sent).sort(), Object.keys(written).sort())) {
      return refuse("passthrough_step_argument_not_released");
    }
    return Object.fromEntries(Object.keys(written).map((key) => [key, reviewedValue(written[key], sent[key], take)]));
  }
  if (typeof written !== "string") {
    return isDeepStrictEqual(written, sent) ? written : refuse("passthrough_step_argument_not_released");
  }
  let json = false;
  let plain = false;
  const text = written.replace(TEMPLATE, (match: string, name: string | undefined, tojson: string | undefined) => {
    if (name === undefined) return match.startsWith("{#") && match.length > 2 ? "" : refuse("passthrough_step_argument_unreadable");
    const value = take(name);
    assertExactNumbers(value);
    if (tojson !== undefined) { json = true; return JSON.stringify(value); }
    plain = true;
    return typeof value === "string" || Number.isInteger(value) ? String(value) : refuse("passthrough_step_argument_unreadable");
  });
  if (!json) return sent === text ? text : refuse("passthrough_step_argument_not_released");
  if (plain || typeof sent !== "string") return refuse("passthrough_step_argument_unreadable");
  let released: unknown;
  try { released = JSON.parse(text); } catch { return refuse("passthrough_step_argument_unreadable"); }
  let came: unknown;
  try { came = JSON.parse(sent); } catch { return refuse("passthrough_step_argument_not_released"); }
  // Compared as values: the flow service writes the same JSON with other spaces and escapes. The host's text is sent.
  return isDeepStrictEqual(came, released) ? JSON.stringify(released) : refuse("passthrough_step_argument_not_released");
}

/**
 * The arguments of a publishing call, built by the host from the bound flow's written step and the released decision's
 * frozen values (see the module note). `itemsShown`: the card shows every stored item it releases, at least one.
 * Refuses with `passthrough_step_argument_unreadable` (a form this cannot read), `passthrough_step_argument_not_released`
 * (an argument differs, is missing, is extra, or the card froze no value for it) or `passthrough_step_argument_not_shown`.
 */
export function reviewedStepArguments(input: { source: string; stepId: string; toolName: string; sent: unknown;
  declared: readonly PublishRowDeclaration[]; surfaced: Record<string, unknown>; itemsShown: boolean }): Json {
  const { stepId, declared, surfaced, itemsShown } = input;
  const { flow, data } = assertPassthroughStepTool(input.source, stepId, input.toolName);
  if (!isRecord(data.input)) return refuse("passthrough_step_argument_unreadable");
  return reviewedValue(data.input, input.sent, (name) => {
    const value = own(surfaced, name);
    if (value === undefined) return refuse("passthrough_step_argument_not_released");
    const drawn = declared.some((row) => row.input === name && publishRowKind(row) === "text") &&
      (drawnPublishText(value) ?? "").trim() !== "";
    if (!drawn && !(itemsShown && comesFromCodeSteps(flow, stepId, name))) refuse("passthrough_step_argument_not_shown");
    return value;
  }) as Json;
}

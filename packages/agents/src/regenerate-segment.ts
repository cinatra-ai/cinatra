import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { writeStepSnapshotRow, type StepSnapshotWriter } from "./step-snapshots";
import { routeRegenerateFindings } from "@/lib/lifecycle/lifecycle-policy";
import {
  PLATFORM_SUPPLIED_FLOW_INPUTS,
  PLATFORM_SUPPLIED_RUN_TOKEN_KEY,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dependency-free .mjs data module (allowJs)
} from "../../../scripts/extensions/platform-supplied-flow-inputs.mjs";

// ---------------------------------------------------------------------------
// THE REGENERATE SEGMENT RUN, the application's half (cinatra#4264, slice B1b).
//
// A Regenerate on a reviewed (artifact, revision) runs ONE new run that
// executes only the declared `step` and its `artifactNode`, of the flow version
// that produced that revision: the note goes to (`step`, `noteInput`), every
// other input of the two nodes comes from the producing run's step snapshots
// (slice B1a), and the filing node's single write becomes the next revision of
// the reviewed artifact through the existing completer, under one gate.
//
//   - RESOLUTION. A run is a segment run iff its `source_type` is
//     `lifecycle_repair`, its id names a repair whose `regenerate_node_id` is
//     set (written by the Regenerate press; NULL = an ordinary repair, run as
//     before), and the re-derivation agrees: the verified filing node of the
//     repair's base revision (`readVerifiedFilingNode`) IS that node; the
//     template's stored `regenerate` list has an entry for it; and the
//     provenance run holds one non-ambiguous snapshot of `step` and of the node
//     with one flow version. Any disagreement refuses the run before dispatch
//     with a plain reason. No `input_params` key ever makes a segment run.
//   - FENCE. Before anything is sent, the runtime's `/.health` must list
//     `regenerate_segment/1`; else the run fails REGENERATE_RUNTIME_UNSUPPORTED.
//   - MESSAGE. The input params hold the note and the typed request only; the
//     note travels under the flow's ORIGINAL start output that feeds (step,
//     noteInput), read from the agent's flow document. The metadata
//     `cinatra_regenerate_segment` carries {step, artifactNode, noteInput,
//     noteStartOutput, flowSha256, snapshots: [{node, inputs_json, sha256}]},
//     the snapshot strings exactly as stored (never re-serialized). A flow
//     where no single start output feeds the note refuses.
//   - RECEIPT. A finished segment's last message carries
//     `cinatra_segment_receipt` {step, artifactNode, flowSha256, attestation},
//     attestation = "g1:" + HMAC-SHA256(CINATRA_CONTEXT_ATTEST_KEY,
//     "g1\n<runId>\n<step>\n<artifactNode>\n<flowSha256>"). The task handler
//     verifies it against ITS OWN runId before the resync and persists it; the
//     completer refiles only with a valid persisted receipt.
//   - CLAIM. The completer claims a segment run's production only when the run
//     has exactly one non-CMS production, its ledger row in this run has
//     `verified_step_id = regenerate_node_id`, and the receipt is valid;
//     otherwise the repair stays open (`unresolved`).
//   - ONE LEG. A segment run is never resumed: the runtime fails a segment
//     that stops for input, and the one resume carrier refuses a segment run
//     (a resumed leg would carry no segment, pass no fence, sign no receipt).
//   - HISTORY. The stored history keeps each snapshot's node and sha256, never
//     its value (the value stays in agent_run_step_snapshots only).
// ---------------------------------------------------------------------------

/** First-message metadata: the segment the runtime runs. */
export const REGENERATE_SEGMENT_METADATA_KEY = "cinatra_regenerate_segment";
/** Last-message metadata of a finished segment: the runtime's signed receipt. */
export const SEGMENT_RECEIPT_METADATA_KEY = "cinatra_segment_receipt";
/** What `/.health` must list before a segment run is sent. */
export const REGENERATE_SEGMENT_CAPABILITY = "regenerate_segment/1";
/** The fence's refusal. */
export const REGENERATE_RUNTIME_UNSUPPORTED = "REGENERATE_RUNTIME_UNSUPPORTED";
/** The resolution's refusal prefix. */
export const REGENERATE_SEGMENT_REFUSED = "REGENERATE_SEGMENT_REFUSED";
/**
 * The verified receipt of a segment run is kept in the run's own snapshot
 * table (cascades with the run) under this node id. A segment run is a
 * lifecycle repair run, which never records step snapshots (slice B1a), so no
 * node of its own can sit under this id.
 */
export const SEGMENT_RECEIPT_NODE_ID = "cinatra:segment-receipt";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const RECEIPT_ATTESTATION = /^g1:([0-9a-f]{64})$/;
const LIFECYCLE_REPAIR_SOURCE_TYPE = "lifecycle_repair";
const LIFECYCLE_REPAIR_REQUEST_INPUT = "lifecycleRepairRequest";
/**
 * The input names the platform owns in the start message: the run id and its
 * loader alias, the per-run token key, and the typed repair request. The note
 * never travels under one of them (the platform's own value would replace it,
 * or the note would be read as a run id). The same list as the runtime's
 * PLATFORM_OWNED_INPUT_NAMES.
 */
export const PLATFORM_OWNED_INPUT_NAMES: readonly string[] = Object.freeze([
  ...(PLATFORM_SUPPLIED_FLOW_INPUTS as readonly string[]),
  PLATFORM_SUPPLIED_RUN_TOKEN_KEY as string,
  LIFECYCLE_REPAIR_REQUEST_INPUT,
]);
/** The resume carrier's refusal of a segment run. */
export const REGENERATE_SEGMENT_NOT_RESUMABLE = "REGENERATE_SEGMENT_NOT_RESUMABLE";
/** The id prefix of a repair run; equal to REPAIR_RUN_PREFIX of
 *  ./lifecycle-repair-dispatch-store (pinned by the tests), kept here so that
 *  a run that is not a repair run is answered without loading the store. */
export const SEGMENT_REPAIR_RUN_PREFIX = "lifecycle-repair-run:";

/** The repair a repair-run id names, or null. */
export function segmentRepairIdFromRunId(runId: string | null | undefined): string | null {
  if (!runId || !runId.startsWith(SEGMENT_REPAIR_RUN_PREFIX)) return null;
  const id = runId.slice(SEGMENT_REPAIR_RUN_PREFIX.length);
  return id.length > 0 ? id : null;
}

/** The sentinel an escalated repair carries on `change_summary`; read it only
 *  through `dispatchEscalationReason` (`./lifecycle-repair-dispatch-store`,
 *  which re-exports it). It lives here so the run start reaches the escalation
 *  below without the dispatch store (route-graph ratchet). */
export const DISPATCH_ESCALATION_PREFIX = "[escalated] ";

/** Why a Regenerate repair whose run is not in the declared-input form
 *  (`segmentInputsInDeclaredForm`) is escalated (cinatra#4264). */
export const REGENERATE_RUN_NOT_DECLARED_FORM =
  "the Regenerate's repair run was made with other inputs than the reviewer's words in the step's declared input, so it is not run and its work is not applied";

/** The escalation of a finished Regenerate run whose signed receipt names
 *  another segment (another step or node) than the run's recorded input. */
export const REGENERATE_RECEIPT_NOT_RECORDED_SEGMENT =
  "the Regenerate's repair run finished a segment other than the step its dispatch recorded, so its work is not applied";

/**
 * cinatra#4264: escalate the Regenerate repair of a run whose inputs are not
 * the declared-input form. One rule for both readers of such a run: the
 * worker's run start, which fails the run (`resolveRegenerateSegment` refuses
 * it), and the completer, which finds it finished. During a rolling deployment
 * an older dispatcher can create the run in the earlier form and mark its
 * repair `dispatched`; the dispatch drain reads only `requested` repairs, so
 * the escalation takes a `requested` or a `dispatched` repair. Only a repair
 * that names a Regenerate node is taken. A compare-and-set, as the dispatch
 * store's `escalateRepair` (the same transaction carries a declared review's
 * latest decision): a second call for the same repair changes nothing and
 * returns false. Its modules load lazily: the run start's module graph stays
 * as it was (route-graph ratchet).
 */
export async function escalateRegenerateRepairOfUndeclaredRun(
  repairId: string,
  reason: string = REGENERATE_RUN_NOT_DECLARED_FORM,
): Promise<boolean> {
  const [{ carryDeclaredReviewDecision }, { db }, { lifecycleRepair }, { and, eq, inArray, isNotNull, sql }] =
    await Promise.all([import("./lifecycle-repair-store"), import("./db"), import("./schema"), import("drizzle-orm")]);
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(lifecycleRepair)
      .set({
        status: "escalated",
        changeSummary: `${DISPATCH_ESCALATION_PREFIX}${reason}`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(lifecycleRepair.id, repairId),
          and(inArray(lifecycleRepair.status, ["requested", "dispatched"]), isNotNull(lifecycleRepair.regenerateNodeId)),
        ),
      )
      .returning({ lineageId: lifecycleRepair.lineageId });
    if (rows.length !== 1) return false;
    await carryDeclaredReviewDecision(tx, rows[0].lineageId);
    return true;
  });
}
const FENCE_TIMEOUT_MS = 10_000;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function equalHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// The stored declaration.
// ---------------------------------------------------------------------------

export type RegenerateEntry = { artifactNode: string; step: string; noteInput: string };

/**
 * The entry of the template's stored `regenerate` list (its lifecycle_config
 * JSON text, or the parsed object) whose `artifactNode` is `artifactNode`, or
 * null. All or nothing, as the stored shape is written: a list with an entry
 * that is not three non-empty strings, or with one `artifactNode` twice, gives
 * no entry at all.
 */
export function readRegenerateEntry(
  lifecycleConfig: unknown,
  artifactNode: string,
): { step: string; noteInput: string } | null {
  let parsed: unknown = lifecycleConfig;
  if (typeof lifecycleConfig === "string") {
    try {
      parsed = JSON.parse(lifecycleConfig);
    } catch {
      return null;
    }
  }
  if (!plainObject(parsed) || !Array.isArray(parsed.regenerate)) return null;
  const seen = new Set<string>();
  let found: { step: string; noteInput: string } | null = null;
  for (const entry of parsed.regenerate) {
    if (!plainObject(entry)) return null;
    const { artifactNode: node, step, noteInput } = entry;
    if (!nonEmptyString(node) || !nonEmptyString(step) || !nonEmptyString(noteInput)) return null;
    if (seen.has(node)) return null;
    seen.add(node);
    if (node === artifactNode) found = { step, noteInput };
  }
  return found;
}

// ---------------------------------------------------------------------------
// Resolution.
// ---------------------------------------------------------------------------

export type RegenerateRepairIntent = {
  id: string;
  orgId: string;
  regenerateNodeId: string | null;
  baseArtifactId: string;
  baseRepresentationRevisionId: string;
  /** The repair's recorded findings: what the run's declared input must hold
   *  (`segmentInputsInDeclaredForm`). */
  findings?: unknown;
};

export type StoredStepSnapshot = {
  nodeId: string;
  inputsJson: string;
  inputsSha256: string;
  flowSha256: string;
  ambiguous: boolean;
};

export type SegmentSnapshot = { node: string; inputs_json: string; sha256: string };

export type RegenerateSegmentPlan = {
  repairId: string;
  provenanceRunId: string;
  step: string;
  artifactNode: string;
  noteInput: string;
  /** The flow's start output that feeds (step, noteInput): the note's key. */
  noteStartOutput: string;
  flowSha256: string;
  snapshots: SegmentSnapshot[];
};

export type RegenerateSegmentResolution =
  | { kind: "ordinary" }
  | { kind: "segment"; plan: RegenerateSegmentPlan }
  /** `inputsNotDeclared`: the refusal is the run's own inputs, which are not
   *  the declared-input form (`segmentInputsInDeclaredForm`). The run start
   *  then escalates the run's repair as well. */
  | { kind: "refused"; reason: string; inputsNotDeclared?: true };

export type RegenerateSegmentDeps = {
  /** The repair a repair-run id belongs to (null: not a repair run, or no row). */
  readRepairForRun: (runId: string) => Promise<RegenerateRepairIntent | null>;
  readVerifiedFilingNode: (input: {
    orgId: string;
    artifactId: string;
    representationRevisionId: string;
    templateId: string;
  }) => Promise<{ runId: string; nodeId: string } | null>;
  readStepSnapshots: (input: {
    orgId: string;
    runId: string;
    nodeIds: string[];
  }) => Promise<StoredStepSnapshot[]>;
  /** The start output of the agent's flow that feeds (step, noteInput), or
   *  null (see noteStartOutputFromOas). */
  readNoteStartOutput: (input: {
    packageName: string | null;
    step: string;
    noteInput: string;
  }) => Promise<string | null>;
};

function componentRef(value: unknown): string | null {
  return plainObject(value) && nonEmptyString(value.$component_ref) ? value.$component_ref : null;
}

/**
 * The output of the flow's start node that feeds the step's note input, or
 * null: `oas` is not a Flow, its start node is no reference, or not exactly
 * one data edge enters (step, noteInput), or that edge does not leave the
 * start node. The runtime checks the same name against the mounted flow.
 */
export function noteStartOutputFromOas(oas: unknown, step: string, noteInput: string): string | null {
  if (!plainObject(oas) || oas.component_type !== "Flow") return null;
  const startId = componentRef(oas.start_node);
  if (!startId || !Array.isArray(oas.data_flow_connections)) return null;
  const feeding = oas.data_flow_connections.filter(
    (edge) =>
      plainObject(edge) && componentRef(edge.destination_node) === step && edge.destination_input === noteInput,
  ) as Array<Record<string, unknown>>;
  if (feeding.length !== 1) return null;
  const edge = feeding[0]!;
  if (componentRef(edge.source_node) !== startId || !nonEmptyString(edge.source_output)) return null;
  return edge.source_output;
}

/** The note start output read from the package's installed flow document. */
async function readNoteStartOutputFromInstalledOas(input: {
  packageName: string | null;
  step: string;
  noteInput: string;
}): Promise<string | null> {
  if (!nonEmptyString(input.packageName)) return null;
  const [{ resolveInstalledOasPathForRead }, { readFile }] = await Promise.all([
    import("./installed-oas-path"),
    import("node:fs/promises"),
  ]);
  const oasPath = resolveInstalledOasPathForRead(input.packageName);
  if (!oasPath) return null;
  return noteStartOutputFromOas(JSON.parse(await readFile(oasPath, "utf8")), input.step, input.noteInput);
}

/** A usable note key: non-empty and never an input the platform owns. */
function usableNoteKey(name: string | null | undefined): name is string {
  return nonEmptyString(name) && !PLATFORM_OWNED_INPUT_NAMES.includes(name);
}

/**
 * Whether a repair's `regenerate_node_id` is set: a strict NULL check. A
 * blank (non-NULL) value IS an intent, which every reader then refuses; it is
 * never read as an ordinary repair.
 */
export function hasRegenerateIntent(regenerateNodeId: string | null | undefined): boolean {
  return regenerateNodeId !== null && regenerateNodeId !== undefined;
}

async function defaultRegenerateSegmentDeps(): Promise<RegenerateSegmentDeps> {
  const [{ readRepair }, { readVerifiedFilingNode }, { db }, schema, orm] =
    await Promise.all([
      import("./lifecycle-repair-store"),
      import("@/lib/artifacts/regenerate-provenance"),
      import("./db"),
      import("./schema"),
      import("drizzle-orm"),
    ]);
  const t = schema.agentRunStepSnapshots;
  return {
    readRepairForRun: async (runId) => {
      const repairId = segmentRepairIdFromRunId(runId);
      if (!repairId) return null;
      const repair = await readRepair(repairId);
      if (!repair) return null;
      return {
        id: repair.id,
        orgId: repair.orgId,
        regenerateNodeId: repair.regenerateNodeId ?? null,
        baseArtifactId: repair.baseArtifactId,
        baseRepresentationRevisionId: repair.baseRepresentationRevisionId,
        findings: repair.findings,
      };
    },
    readVerifiedFilingNode: (input) => readVerifiedFilingNode(input),
    readStepSnapshots: async ({ orgId, runId, nodeIds }) =>
      db
        .select({
          nodeId: t.nodeId,
          inputsJson: t.inputsJson,
          inputsSha256: t.inputsSha256,
          flowSha256: t.flowSha256,
          ambiguous: t.ambiguous,
        })
        .from(t)
        .where(orm.and(orm.eq(t.orgId, orgId), orm.eq(t.runId, runId), orm.inArray(t.nodeId, nodeIds))),
    readNoteStartOutput: readNoteStartOutputFromInstalledOas,
  };
}

function refused(reason: string): RegenerateSegmentResolution {
  return { kind: "refused", reason: `${REGENERATE_SEGMENT_REFUSED}: ${reason}` };
}

/**
 * The declared input a Regenerate's dispatch wrote its run for (cinatra#4264),
 * recorded in the run's typed request under `regenerateInput` when the run is
 * created: the repaired node, its step, the input the step declares and the
 * flow's start output that feeds it. It carries no words. The run start and
 * the completer read the run against it; the completer reads only it and the
 * repair's findings, never the template or the installed flow, which can
 * change after the run was made. A run made by an earlier build has none.
 */
export type RegenerateInputRecord = {
  artifactNode: string;
  step: string;
  noteInput: string;
  startOutput: string;
};

/** The typed request's key of the `RegenerateInputRecord`. */
export const REGENERATE_INPUT_RECORD_KEY = "regenerateInput";

function parseInputParams(inputParams: unknown): Record<string, unknown> | null {
  let params: unknown = inputParams;
  if (typeof inputParams === "string") {
    try {
      params = JSON.parse(inputParams);
    } catch {
      return null;
    }
  }
  return plainObject(params) ? params : null;
}

function readInputRecord(request: unknown): RegenerateInputRecord | null {
  if (!plainObject(request)) return null;
  const record = request[REGENERATE_INPUT_RECORD_KEY];
  if (!plainObject(record)) return null;
  const { artifactNode, step, noteInput, startOutput } = record;
  if (!nonEmptyString(artifactNode) || !nonEmptyString(step) || !nonEmptyString(noteInput)) return null;
  if (!usableNoteKey(startOutput as string | null)) return null;
  if (Object.keys(record).length !== 4) return null;
  return { artifactNode, step, noteInput, startOutput: startOutput as string };
}

/**
 * Whether a segment run's input params are the declared-input form the drain
 * writes for `expected` (cinatra#4264): exactly the start output and the typed
 * request; the start output holding the value `routeRegenerateFindings` gives
 * for the repair's findings; the request holding no
 * findings and recording exactly `expected`. A run made in the earlier form
 * (the generic findings text, the request with all its findings, no record)
 * is not, and is never sent. `inputParams` is the stored JSON text or its
 * parsed object.
 */
export function segmentInputsInDeclaredForm(
  inputParams: unknown,
  expected: RegenerateInputRecord,
  findings: unknown,
): boolean {
  const params = parseInputParams(inputParams);
  if (!params) return false;
  const keys = Object.keys(params).sort();
  const want = [expected.startOutput, LIFECYCLE_REPAIR_REQUEST_INPUT].sort();
  if (keys.length !== 2 || keys[0] !== want[0] || keys[1] !== want[1]) return false;
  const request = params[LIFECYCLE_REPAIR_REQUEST_INPUT];
  if (!plainObject(request) || !Array.isArray(request.findings) || request.findings.length !== 0) return false;
  const record = readInputRecord(request);
  if (
    !record ||
    record.artifactNode !== expected.artifactNode ||
    record.step !== expected.step ||
    record.noteInput !== expected.noteInput ||
    record.startOutput !== expected.startOutput
  ) {
    return false;
  }
  const delivery = routeRegenerateFindings(findings);
  return !!delivery && params[expected.startOutput] === delivery.value;
}

/**
 * The declared input a finished Regenerate run was made for, read for the
 * completer from the run's own stored inputs (cinatra#4264): the record its
 * dispatch wrote, when it names the repair's node and the run is in the
 * declared-input form for it and the repair's findings
 * (`segmentInputsInDeclaredForm`). Null otherwise, and for a run made by an
 * earlier build (no record). Nothing else is read: a template or flow that
 * changed after the run was made, or is not mounted now, never decides.
 */
export function recordedRegenerateInput(input: {
  regenerateNodeId: string;
  findings: unknown;
  inputParams: unknown;
}): RegenerateInputRecord | null {
  const params = parseInputParams(input.inputParams);
  const record = params ? readInputRecord(params[LIFECYCLE_REPAIR_REQUEST_INPUT]) : null;
  if (!record || record.artifactNode !== input.regenerateNodeId) return null;
  return segmentInputsInDeclaredForm(params, record, input.findings) ? record : null;
}

/**
 * Whether `run` is a Regenerate segment run, and its plan. `ordinary` for a
 * run that is not a lifecycle repair run, a repair run whose id names no
 * repair, and a repair whose `regenerate_node_id` is NULL (both run as before).
 * `refused` for every disagreement of the re-derivation and for a read fault
 * (fail closed: the run is failed before anything is sent). When the caller
 * passes the run's `inputParams` (the worker's run start does), a run whose
 * inputs are not the declared-input form (`segmentInputsInDeclaredForm`) is
 * refused too: a run made in the earlier form, dispatched before this check
 * existed, never runs with the findings text.
 */
export async function resolveRegenerateSegment(
  input: {
    run: {
      id: string;
      orgId: string | null;
      sourceType?: string | null;
      templateId: string;
      inputParams?: unknown;
    };
    lifecycleConfig: unknown;
    /** The template's package: its installed flow names the note's start output. */
    packageName: string | null;
  },
  deps?: RegenerateSegmentDeps,
): Promise<RegenerateSegmentResolution> {
  const { run } = input;
  if (run.sourceType !== LIFECYCLE_REPAIR_SOURCE_TYPE) return { kind: "ordinary" };
  if (!deps && segmentRepairIdFromRunId(run.id) === null) return { kind: "ordinary" };
  try {
    const d = deps ?? (await defaultRegenerateSegmentDeps());
    const repair = await d.readRepairForRun(run.id);
    if (!repair || repair.regenerateNodeId === null || repair.regenerateNodeId === undefined) {
      return { kind: "ordinary" };
    }
    const nodeId = repair.regenerateNodeId;
    if (!nonEmptyString(nodeId)) return refused("the Regenerate intent names no node");
    if (!nonEmptyString(run.orgId) || repair.orgId !== run.orgId) {
      return refused("the repair belongs to another organization than its run");
    }
    const provenance = await d.readVerifiedFilingNode({
      orgId: repair.orgId,
      artifactId: repair.baseArtifactId,
      representationRevisionId: repair.baseRepresentationRevisionId,
      templateId: run.templateId,
    });
    if (!provenance) {
      return refused("the reviewed revision has no verified filing step of this agent");
    }
    if (provenance.nodeId !== nodeId) {
      return refused("the reviewed revision was filed by another step than the one Regenerate names");
    }
    const entry = readRegenerateEntry(input.lifecycleConfig, nodeId);
    if (!entry) return refused("the agent declares no Regenerate entry for the step that filed the revision");
    const noteStartOutput = await d.readNoteStartOutput({
      packageName: input.packageName,
      step: entry.step,
      noteInput: entry.noteInput,
    });
    if (!usableNoteKey(noteStartOutput)) {
      return refused("no single start output of the agent's flow feeds the step's note input");
    }
    if (
      Object.prototype.hasOwnProperty.call(run, "inputParams") &&
      !segmentInputsInDeclaredForm(
        run.inputParams,
        { artifactNode: nodeId, step: entry.step, noteInput: entry.noteInput, startOutput: noteStartOutput },
        repair.findings,
      )
    ) {
      return {
        kind: "refused",
        reason: `${REGENERATE_SEGMENT_REFUSED}: the run's inputs are not the reviewer's words in the step's declared input alone`,
        inputsNotDeclared: true,
      };
    }
    const nodes = [...new Set([entry.step, nodeId])].sort();
    const rows = await d.readStepSnapshots({ orgId: repair.orgId, runId: provenance.runId, nodeIds: nodes });
    const snapshots: SegmentSnapshot[] = [];
    let flowSha256: string | null = null;
    for (const node of nodes) {
      const matching = rows.filter((row) => row.nodeId === node);
      if (matching.length !== 1) return refused("the producing run holds no single snapshot of a segment node");
      const row = matching[0]!;
      if (row.ambiguous) return refused("the producing run recorded two different inputs of a segment node");
      if (!SHA256_HEX.test(row.inputsSha256) || !SHA256_HEX.test(row.flowSha256)) {
        return refused("a stored snapshot is malformed");
      }
      if (sha256Utf8(row.inputsJson) !== row.inputsSha256) return refused("a stored snapshot does not match its sha256");
      if (flowSha256 !== null && flowSha256 !== row.flowSha256) {
        return refused("the segment nodes were recorded under two flow versions");
      }
      flowSha256 = row.flowSha256;
      snapshots.push({ node, inputs_json: row.inputsJson, sha256: row.inputsSha256 });
    }
    return {
      kind: "segment",
      plan: {
        repairId: repair.id,
        provenanceRunId: provenance.runId,
        step: entry.step,
        artifactNode: nodeId,
        noteInput: entry.noteInput,
        noteStartOutput,
        flowSha256: flowSha256!,
        snapshots,
      },
    };
  } catch (err) {
    console.error(
      `[regenerate-segment] run=${run.id} resolution failed: ${err instanceof Error ? err.name : "error"}`,
    );
    return refused("the Regenerate segment could not be resolved");
  }
}

/**
 * What a finished run is to the task handler: `segment` (a lifecycle repair
 * run whose repair names a Regenerate intent, blank included: no end-node
 * binding and no default road), `ordinary` (not a repair run, or a readable
 * repair row with a NULL intent), or `unreadable` (the repair row is missing
 * or could not be read, so whether the run is a segment is unknown: the
 * handler fails the run and writes nothing). Never `ordinary` on a fault or
 * a missing row. A run whose id is not a repair-run id is answered without a
 * read.
 */
export async function classifyRegenerateSegmentRun(
  run: { id: string; sourceType?: string | null },
  deps?: Pick<RegenerateSegmentDeps, "readRepairForRun">,
): Promise<"segment" | "ordinary" | "unreadable"> {
  if (run.sourceType !== LIFECYCLE_REPAIR_SOURCE_TYPE) return "ordinary";
  if (segmentRepairIdFromRunId(run.id) === null) return "ordinary";
  try {
    const read = deps?.readRepairForRun ?? (await defaultRegenerateSegmentDeps()).readRepairForRun;
    const repair = await read(run.id);
    if (!repair) {
      console.error(`[regenerate-segment] run=${run.id} repair row missing; whether it is a segment is unknown`);
      return "unreadable";
    }
    return hasRegenerateIntent(repair.regenerateNodeId) ? "segment" : "ordinary";
  } catch (err) {
    console.error(
      `[regenerate-segment] run=${run.id} repair intent unreadable: ${err instanceof Error ? err.name : "error"}`,
    );
    return "unreadable";
  }
}

/** Whether `run` may be a Regenerate segment run: true for a segment, a
 *  missing repair row and a read fault (fail closed). */
export async function isRegenerateSegmentRun(
  run: { id: string; sourceType?: string | null },
  deps?: Pick<RegenerateSegmentDeps, "readRepairForRun">,
): Promise<boolean> {
  return (await classifyRegenerateSegmentRun(run, deps)) !== "ordinary";
}

/**
 * Throws REGENERATE_SEGMENT_NOT_RESUMABLE for a run that is, or may be, a
 * Regenerate segment run: a repair run whose repair names an intent (blank
 * included), whose repair row is missing, or whose repair cannot be read.
 * Only a readable repair row with a NULL intent resumes. A segment runs in
 * one leg; a resumed leg would carry no segment request, pass no fence and
 * sign no receipt. A run whose id is not a repair-run id resolves without a read.
 * Called by the one resume carrier (`mintResumeRunTokenMetadata`), so every
 * resume road refuses before anything is sent.
 */
export async function refuseRegenerateSegmentResume(
  runId: string,
  deps?: Pick<RegenerateSegmentDeps, "readRepairForRun">,
): Promise<void> {
  if (segmentRepairIdFromRunId(runId) === null) return;
  let segment: boolean;
  try {
    const read = deps?.readRepairForRun ?? (await defaultRegenerateSegmentDeps()).readRepairForRun;
    const repair = await read(runId);
    segment = !repair || hasRegenerateIntent(repair.regenerateNodeId);
  } catch {
    segment = true;
  }
  if (segment) {
    throw new Error(`${REGENERATE_SEGMENT_NOT_RESUMABLE}: a Regenerate segment run is never resumed`);
  }
}

/** The first-message metadata of a segment run. */
export function regenerateSegmentMetadata(plan: RegenerateSegmentPlan): Record<string, unknown> {
  return {
    [REGENERATE_SEGMENT_METADATA_KEY]: {
      step: plan.step,
      artifactNode: plan.artifactNode,
      noteInput: plan.noteInput,
      noteStartOutput: plan.noteStartOutput,
      flowSha256: plan.flowSha256,
      snapshots: plan.snapshots.map((s) => ({ node: s.node, inputs_json: s.inputs_json, sha256: s.sha256 })),
    },
  };
}

/**
 * `history` with every segment request's snapshot VALUES removed: each
 * snapshot keeps its node and sha256. The stored history (task history,
 * `agent_runs.step_results`) never holds a snapshot value; the values live in
 * agent_run_step_snapshots only. The input is not changed.
 */
export function redactSegmentRequests<T extends HistoryLike>(
  history: ReadonlyArray<T> | undefined,
): ReadonlyArray<T> | undefined {
  if (!history) return history;
  return history.map((message) => {
    const metadata = message?.metadata;
    if (!plainObject(metadata) || !(REGENERATE_SEGMENT_METADATA_KEY in metadata)) return message;
    const raw = metadata[REGENERATE_SEGMENT_METADATA_KEY];
    const request: Record<string, unknown> = plainObject(raw) ? { ...raw } : {};
    request.snapshots = (Array.isArray(request.snapshots) ? request.snapshots : [])
      .filter(plainObject)
      .map((snap) => ({ node: snap.node, sha256: snap.sha256 }));
    return { ...message, metadata: { ...metadata, [REGENERATE_SEGMENT_METADATA_KEY]: request } };
  });
}

// ---------------------------------------------------------------------------
// The dispatch drain's half: the run's parent and its input params.
// ---------------------------------------------------------------------------

export type SegmentDispatchPlan =
  | { kind: "segment"; parentRunId: string; inputParams: Record<string, unknown> }
  | { kind: "refused"; reason: string };

/**
 * What the dispatch drain writes for a repair whose `regenerate_node_id` is
 * set: the run's `parent_run_id` is the PROVENANCE run (the run that filed the
 * reviewed revision, so the context inheritance reads that run's answers), and
 * its input params hold the note, under the flow's start output that feeds
 * the entry's `noteInput`, and the typed request only. A provenance that cannot be proven, or another filing node,
 * refuses (the drain escalates the repair; nothing is dispatched).
 *
 * THE WORDS APPEAR ONCE (cinatra#4264). The declared input takes the recorded
 * value of the review field that belongs to the step being regenerated
 * (`routeRegenerateFindings`: the picture's prompt when the review store
 * recorded one, which it does only for a picture with a recorded prompt, and
 * the Note otherwise; the input's name never decides), never a findings text;
 * a blank or absent value refuses, and a field that does not belong to the
 * step is never sent.
 * The typed request is carried with no findings and records the declared
 * input the run is made for (`RegenerateInputRecord`), so the words reach the
 * declared input and no other place of the run's input. The repair row keeps
 * the findings for the record, and the completer marks applied only the
 * findings those words deliver.
 */
export async function planSegmentDispatch(
  input: {
    repair: RegenerateRepairIntent;
    templateId: string;
    packageName: string | null;
    lifecycleConfig: unknown;
    /** The repair's recorded findings: the step's declared input takes its
     *  own field's words from them (`routeRegenerateFindings`). */
    findings: unknown;
    request: Record<string, unknown>;
  },
  deps?: Pick<RegenerateSegmentDeps, "readVerifiedFilingNode" | "readNoteStartOutput">,
): Promise<SegmentDispatchPlan> {
  const { repair } = input;
  const nodeId = repair.regenerateNodeId;
  if (!nonEmptyString(nodeId)) return { kind: "refused", reason: "the Regenerate intent names no node" };
  const read =
    deps?.readVerifiedFilingNode ??
    (await import("@/lib/artifacts/regenerate-provenance")).readVerifiedFilingNode;
  const provenance = await read({
    orgId: repair.orgId,
    artifactId: repair.baseArtifactId,
    representationRevisionId: repair.baseRepresentationRevisionId,
    templateId: input.templateId,
  });
  if (!provenance || provenance.nodeId !== nodeId) {
    return { kind: "refused", reason: "Regenerate refused: the reviewed revision has no verified filing step it names" };
  }
  const entry = readRegenerateEntry(input.lifecycleConfig, nodeId);
  if (!entry) {
    return { kind: "refused", reason: "Regenerate refused: the agent declares no Regenerate entry for that step" };
  }
  const noteStartOutput = await (deps?.readNoteStartOutput ?? readNoteStartOutputFromInstalledOas)({
    packageName: input.packageName,
    step: entry.step,
    noteInput: entry.noteInput,
  });
  if (!usableNoteKey(noteStartOutput)) {
    return {
      kind: "refused",
      reason: "Regenerate refused: no single start output of the agent's flow feeds the step's note input",
    };
  }
  const note = routeRegenerateFindings(input.findings)?.value;
  if (typeof note !== "string") {
    return { kind: "refused", reason: "Regenerate refused: the repair carries no reviewer's words for the step's declared input" };
  }
  const record: RegenerateInputRecord = {
    artifactNode: nodeId,
    step: entry.step,
    noteInput: entry.noteInput,
    startOutput: noteStartOutput,
  };
  return {
    kind: "segment",
    parentRunId: provenance.runId,
    inputParams: {
      [noteStartOutput]: note,
      [LIFECYCLE_REPAIR_REQUEST_INPUT]: { ...input.request, findings: [], [REGENERATE_INPUT_RECORD_KEY]: record },
    },
  };
}

// ---------------------------------------------------------------------------
// The fence.
// ---------------------------------------------------------------------------

/**
 * True only when the runtime's `/.health` answers with a `capabilities` list
 * that names `regenerate_segment/1`. Any other answer, a fault, or no
 * `WAYFLOW_BASE_URL` is false: the caller then fails the run before anything is
 * sent.
 */
export async function fenceRegenerateRuntime(opts?: {
  baseUrl?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const base = (opts?.baseUrl ?? process.env.WAYFLOW_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) return false;
  try {
    const response = await (opts?.fetchImpl ?? fetch)(`${base}/.health`, {
      method: "GET",
      signal: AbortSignal.timeout(FENCE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    if (!plainObject(body) || !Array.isArray(body.capabilities)) return false;
    return body.capabilities.includes(REGENERATE_SEGMENT_CAPABILITY);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The receipt.
// ---------------------------------------------------------------------------

export type SegmentReceipt = { step: string; artifactNode: string; flowSha256: string; attestation: string };

export function segmentReceiptAttestation(
  key: string,
  runId: string,
  step: string,
  artifactNode: string,
  flowSha256: string,
): string {
  const material = `g1\n${runId}\n${step}\n${artifactNode}\n${flowSha256}`;
  return `g1:${createHmac("sha256", key).update(material, "utf8").digest("hex")}`;
}

/** The receipt for `runId` (the handler's own run), or null when the key is
 *  blank or the claim has another shape or does not verify. */
export function verifySegmentReceiptClaim(input: {
  key: string | null | undefined;
  runId: string;
  claim: unknown;
}): SegmentReceipt | null {
  const { key, runId, claim } = input;
  if (!nonEmptyString(key) || key.trim() === "" || !nonEmptyString(runId)) return null;
  if (!plainObject(claim)) return null;
  const { step, artifactNode, flowSha256, attestation } = claim;
  if (!nonEmptyString(step) || !nonEmptyString(artifactNode)) return null;
  if (!nonEmptyString(flowSha256) || !SHA256_HEX.test(flowSha256)) return null;
  if (!nonEmptyString(attestation)) return null;
  const match = RECEIPT_ATTESTATION.exec(attestation);
  if (!match) return null;
  const expected = segmentReceiptAttestation(key, runId, step, artifactNode, flowSha256).slice(3);
  if (!equalHex(match[1]!, expected)) return null;
  return { step, artifactNode, flowSha256, attestation };
}

type HistoryLike = { role?: unknown; metadata?: unknown };

export function extractSegmentReceiptClaims(history: ReadonlyArray<HistoryLike> | undefined): unknown[] {
  const out: unknown[] = [];
  for (const message of history ?? []) {
    if (message?.role !== "agent" && message?.role !== "assistant") continue;
    if (!plainObject(message.metadata)) continue;
    if (SEGMENT_RECEIPT_METADATA_KEY in message.metadata) out.push(message.metadata[SEGMENT_RECEIPT_METADATA_KEY]);
  }
  return out;
}

/** `history` without the receipt (removed from every message's metadata). */
export function stripSegmentReceipts<T extends HistoryLike>(
  history: ReadonlyArray<T> | undefined,
): ReadonlyArray<T> | undefined {
  if (!history) return history;
  return history.map((message) => {
    const metadata = message?.metadata;
    if (!plainObject(metadata) || !(SEGMENT_RECEIPT_METADATA_KEY in metadata)) return message;
    const rest = { ...metadata };
    delete rest[SEGMENT_RECEIPT_METADATA_KEY];
    const copy = { ...message } as T & { metadata?: unknown };
    if (Object.keys(rest).length > 0) copy.metadata = rest;
    else delete copy.metadata;
    return copy;
  });
}

/** The stored form of a verified receipt: sorted keys, one serialization. */
function receiptJson(receipt: SegmentReceipt): string {
  return JSON.stringify({
    artifactNode: receipt.artifactNode,
    attestation: receipt.attestation,
    flowSha256: receipt.flowSha256,
    step: receipt.step,
  });
}

/**
 * Verify and store the receipt a leg's response carries, for `runId` (the
 * handler's own argument), BEFORE the resync. Never throws. Only exactly one
 * verified receipt is stored; none, an unverified one, or two are dropped
 * (logged), and the completer then refiles nothing. So is one that meets
 * another stored receipt of the run (an ambiguous row): that row never reads
 * as a receipt again. `not-stored` is the one open case (cinatra#5961): the
 * receipt is valid, but its write failed.
 */
export async function persistSegmentReceipt(input: {
  runId: string;
  orgId: string | null | undefined;
  history: ReadonlyArray<HistoryLike> | undefined;
  key?: string | null;
  write?: StepSnapshotWriter;
}): Promise<"stored" | "none" | "dropped" | "not-stored"> {
  const claims = extractSegmentReceiptClaims(input.history);
  if (claims.length === 0) return "none";
  const key = input.key === undefined ? process.env.CINATRA_CONTEXT_ATTEST_KEY : input.key;
  const verified = claims.length === 1 ? verifySegmentReceiptClaim({ key, runId: input.runId, claim: claims[0] }) : null;
  if (!verified || !nonEmptyString(input.orgId)) {
    console.warn(`[regenerate-segment] run=${input.runId} dropped an unverified segment receipt`);
    return "dropped";
  }
  const inputsJson = receiptJson(verified);
  try {
    const outcome = await (input.write ?? writeStepSnapshotRow)({
      orgId: input.orgId,
      runId: input.runId,
      nodeId: SEGMENT_RECEIPT_NODE_ID,
      inputsJson,
      inputsSha256: sha256Utf8(inputsJson),
      flowSha256: verified.flowSha256,
    });
    return outcome === "ambiguous" ? "dropped" : "stored";
  } catch (err) {
    console.warn(
      `[regenerate-segment] run=${input.runId} receipt store failed: ${err instanceof Error ? err.name : "error"}`,
    );
    return "not-stored";
  }
}

/** A stored receipt row, re-verified against `runId` (null when absent,
 *  ambiguous, or not valid under the key). */
export function readStoredSegmentReceipt(input: {
  runId: string;
  row: StoredStepSnapshot | null | undefined;
  key?: string | null;
}): SegmentReceipt | null {
  const { row } = input;
  if (!row || row.ambiguous || row.nodeId !== SEGMENT_RECEIPT_NODE_ID) return null;
  if (sha256Utf8(row.inputsJson) !== row.inputsSha256) return null;
  let claim: unknown;
  try {
    claim = JSON.parse(row.inputsJson);
  } catch {
    return null;
  }
  const key = input.key === undefined ? process.env.CINATRA_CONTEXT_ATTEST_KEY : input.key;
  const receipt = verifySegmentReceiptClaim({ key, runId: input.runId, claim });
  return receipt && receipt.flowSha256 === row.flowSha256 ? receipt : null;
}

// ---------------------------------------------------------------------------
// The completer's claim.
// ---------------------------------------------------------------------------

export type SegmentClaimDeps = {
  /** Every non-CMS produced-event row of the run (artifact, revision). */
  listProductions: (orgId: string, runId: string) => Promise<Array<{ artifactId: string; representationRevisionId: string }>>;
  /** The `verified_step_id` of each finalized `materialize_tool` ledger row
   *  of this run for (artifact, revision). */
  readVerifiedSteps: (input: {
    orgId: string;
    runId: string;
    artifactId: string;
    representationRevisionId: string;
  }) => Promise<Array<string | null>>;
  /** The stored receipt row of the run, if any. */
  readReceiptRow: (orgId: string, runId: string) => Promise<StoredStepSnapshot | null>;
};

/** `claimSegmentProduction`'s refusal of a valid receipt that is not the
 *  recorded segment: the repair is escalated, never left open. */
export const SEGMENT_RECEIPT_MISMATCH = "receipt-not-the-recorded-segment" as const;

/**
 * The production a segment run answered with, or null (the repair stays
 * open): exactly one non-CMS production; exactly one finalized ledger row of
 * that revision in this run, whose verified step is the recorded node; and a
 * valid persisted receipt. One verified ledger row of another node is
 * `SEGMENT_RECEIPT_MISMATCH` as well. The receipt is bound to the run's recorded
 * declaration (`recordedRegenerateInput`): every field it attests that the
 * record also holds (the node and the step) must equal the record. A valid
 * receipt that names another step or node (a worker that ran another segment,
 * e.g. an older build that re-derived the step from an updated template) is
 * `SEGMENT_RECEIPT_MISMATCH`, and its work is never applied.
 */
export async function claimSegmentProduction(
  input: { orgId: string; runId: string; record: RegenerateInputRecord; key?: string | null },
  deps: SegmentClaimDeps,
): Promise<{ artifactId: string; representationRevisionId: string } | typeof SEGMENT_RECEIPT_MISMATCH | null> {
  const productions = await deps.listProductions(input.orgId, input.runId);
  if (productions.length !== 1) return null;
  const production = productions[0]!;
  const steps = await deps.readVerifiedSteps({
    orgId: input.orgId,
    runId: input.runId,
    artifactId: production.artifactId,
    representationRevisionId: production.representationRevisionId,
  });
  if (steps.length !== 1) return null;
  // One verified ledger row that names another node than the recorded one: the run filed its work from another
  // segment. That is a mismatch to escalate, never a repair left open forever; an unverified row (no step) stays open.
  if (steps[0] !== input.record.artifactNode) {
    return typeof steps[0] === "string" && steps[0] !== "" ? SEGMENT_RECEIPT_MISMATCH : null;
  }
  const receipt = readStoredSegmentReceipt({
    runId: input.runId,
    row: await deps.readReceiptRow(input.orgId, input.runId),
    key: input.key,
  });
  if (!receipt) return null;
  if (receipt.artifactNode !== input.record.artifactNode || receipt.step !== input.record.step) {
    return SEGMENT_RECEIPT_MISMATCH;
  }
  return { artifactId: production.artifactId, representationRevisionId: production.representationRevisionId };
}

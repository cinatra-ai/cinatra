import "server-only";

// THE PASSTHROUGH'S EXTENSION-SCOPED TOOLS (cinatra#3031, epic #3023 W7; plan
// (C) enablers 0.25/0.26, technical note 8.4).
//
// "The passthrough allowlist grows by these names, each scoped: … the
// extension-data tool to the calling extension's declared tables; the artifact
// reads (list, get, content) to the calling extension's declared artifact
// dependencies."
//
// EACH SCOPE IS DERIVED FROM THE RUN, NEVER FROM THE REQUEST. The route has
// already bound the body's `agent_run_id` to the run actually executing the
// callback (`bindBridgeRunId`), so the run row is trustworthy; this module
// reads the run's template package and its PINNED version from there and
// resolves the manifest at that version. A request that names a package, a
// table outside the declaration, or a type outside the declared dependencies is
// refused with a stated reason — never widened.
//
// §8.7: "Every new admission on the passthrough is by name and by scope, never
// by wildcard, and audited with the calling extension." The audit is written by
// the tools themselves, so it cannot be skipped by a caller reaching them
// another way.

import type { ActorContext } from "@/lib/authz/actor-context";
import { getPooledDb } from "@/lib/db/pooled";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { resolveRunExtensionContext } from "@/lib/extension-run-package";
import { resolveExtensionDataTarget } from "@/lib/extension-data-dependency";
import {
  ExtensionDataRefusal,
  runExtensionDataOperation,
  type ExtensionDataRequest,
} from "@/lib/extension-data-tool";
import {
  ExtensionToolRefusal,
  dispatchExtensionTool, statedStepRefusal,
  type ExtensionToolPorts,
} from "@/lib/extension-tool-dispatch";
import { ExtensionToolModuleRefusal } from "@/lib/extension-tool-module-loader";
import { ExtensionToolOriginRefusal, ORIGIN_CODES, resolveExtensionToolOrigin } from "@/lib/extension-tool-origin";
import { INSTALL_BINDING_CODES } from "@/lib/extension-tool-install-binding";
import { ExtensionObjectsSaveManyWriteFailure, createExtensionObjectsPort, createExtensionObjectsSaveMany, readExtensionObjectByIdentity, type ExtensionObjectsPortInput } from "@/lib/extension-objects-port";
import { isSaveManyListForm, LIST_BIND_MAX_ENTRIES, LIST_BIND_TOOL, readListBindInput, readSaveManyListInput, type ListBindReference } from "@cinatra-ai/agents/artifact-binding";
import { bindListByKey, mapListForSave } from "@/lib/flow-list-bind";
import { attributionFields, type ExtensionToolAttribution } from "@/lib/extension-tool-attribution";
import type { AuditEventInput } from "@/lib/authz/audit";
import {
  ArtifactAdmissionRefusal,
  resolveArtifactDependencyAdmission,
} from "@/lib/artifacts/extension-artifact-admission";
import {
  ArtifactContentRefusal, EXTENSION_ARTIFACT_LIST_MAX_PAGES,
  extensionArtifactContentRead, extensionArtifactContentsRead,
  extensionArtifactGet,
  extensionArtifactsList, extensionArtifactsWalk, extensionArtifactTemplatesList,
} from "@/lib/artifacts/extension-artifact-reads";
import { ArtifactCursorRefusal } from "@/lib/artifacts/artifact-service";
import {
  PASSTHROUGH_UNEXPECTED_ERROR, passthroughFailureText,
  passthroughFixedFailureText,
} from "@/lib/passthrough-refusal";
import { logFixedLine } from "@/lib/failure-log";
import { runActionRefusalText, runActionRefusalCode } from "@/lib/run-action-refusal";

/** The names W7 adds to the passthrough allowlist, each scoped below. */
export const EXTENSION_SCOPED_TOOLS = new Set<string>([
  "extension_data",
  // The second generic layer (cinatra#3525): ONE passthrough tool that runs a
  // module the CALLING extension declares in its own manifest. It names no
  // extension either — the caller comes from the run, the name is resolved
  // against that caller's own declaration, and the ports it is handed are the
  // scoped primitives beside it.
  "extension_tool",
  "artifacts_list",
  "artifacts_get",
  "artifact_content_read",
  // THE OBJECT READ OF A FLOW STEP (cinatra#5107): the objects port's own read,
  // built for this run as `extension_tool` builds it for a module, so a flow
  // step reads exactly what a module of the run's package reads: one object of
  // the run's organisation whose run is this run or an ancestor of it.
  "objects_read",
  // A flow step's stated refusal (cinatra#5107): the run fails with the step's
  // one sentence, answered exactly as a module's named refusal is.
  "run_refuse",
  // WHICH ITEMS OF THE RUN'S RELEASED DECISION WERE USED (cinatra#4860): for a
  // publishing step of this run, named by the flow, each item its card drew and
  // whether an outward call used it. A read of the run's own record; it writes
  // and consumes nothing.
  "run_decision_items_used",
  // MANY RECORDS OF ONE DECLARED TYPE FROM A FLOW STEP (cinatra#5668): the
  // objects port's single save once per record, every record checked before
  // the first write, each written under the actor the route built for
  // `objects_save`.
  "objects_save_many",
  // ONE LIST BOUND TO ANOTHER BY A KEY (cinatra#5278): two objects of the run's
  // lineage, each read exactly as `objects_read` reads one, and the pure binding
  // of `flow-list-bind.ts`. Every name comes from the flow step; it writes nothing.
  // Written as a literal (it is LIST_BIND_TOOL) so the source readers of this set read it.
  "list_bind",
]);

/**
 * The route's input shaper for `objects_save_many`: a flow fills placeholders
 * only inside text values, so a list it builds at run time arrives as JSON
 * TEXT. It is parsed here, before the route's argument preparation, so the
 * parsed list meets that preparation's rules exactly as a list sent as one
 * does. Text that does not parse stays text and is refused as no list.
 */
export function shapeObjectsSaveManyInput(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.items !== "string") return raw;
  try {
    return { ...raw, items: JSON.parse(raw.items) as unknown };
  } catch {
    return raw;
  }
}

export type ExtensionScopedToolRun = {
  id: string;
  orgId: string;
  runBy: string | null;
  templateId: string;
  packageVersion: string | null;
  /** The run's template version pin (cinatra#4154); null when the run has none. */
  versionId?: string | null;
  /** The install the run executes as (cinatra#1392 Gap 2); null when the row has none. */
  dependentInstallId?: string | null;
  /** The calling step the route verified from the runtime's signed pair
   *  (cinatra#3745, #4154); null when the pair did not verify. The route
   *  refuses an `extension_tool` call without one before reaching here. */
  verifiedStepId?: string | null;
};

export type ExtensionScopedToolOutcome =
  | { ok: true; result: unknown }
  | { ok: false; status: number; error: string; code?: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Dispatch one extension-scoped tool under the run's own identity. Never
 * throws: every refusal is a stated status the calling node fails visibly on.
 *
 * cinatra#4471: NO THROW LEAVES THIS FUNCTION, AND NO THROWN TEXT IS THE ANSWER
 * UNLESS IT IS A STATED REFUSAL. The context resolution and the tool run are
 * both inside the one `try`. A stated refusal (the classes `statedRefusal`
 * reads) answers its own sentence. Every other throw (a module's own failure,
 * a host read inside a port, the context resolution) can name a path, a store
 * directory or an install id, so it answers the passthrough's fixed sentence
 * (#4223), and the server log records the stage, the tool, the run and a class
 * word, never its text. A throw that cannot even be classified (a proxy whose
 * trap throws, a refusal whose `message` or `reason` getter throws) answers
 * the same fixed sentence, with the class word `unreadable`. The catch reads
 * the tool and the run id for the log through `diagnosticFields`, which never
 * throws.
 */
export async function dispatchExtensionScopedTool(input: {
  tool: string;
  input: Record<string, unknown>;
  run: ExtensionScopedToolRun;
  actor?: ActorContext;
  /** The primitive actor the route built for `objects_save`; `objects_save_many` and a module's `objects.save` write under it. */
  saveActor?: ExtensionObjectsPortInput["saveActor"];
}): Promise<ExtensionScopedToolOutcome> {
  // ONE `extension_tool.dispatch` EVENT PER CALL (cinatra#4154), allowed and
  // refused alike. The dispatch reads `input.tool` and `input.run` exactly as
  // often and in the same order as it does without the event; the trail keeps
  // what those reads saw, and the event is built from that alone. The event is
  // handed to the audit sink before the answer returns; the answer never waits
  // for the write itself, and the writes still pending are bounded (below).
  // A flow step's stated refusal (`run_refuse`, cinatra#5145) writes the same
  // event a module's refusal with that sentence writes, the sentence left out.
  const trail: DispatchTrail = {
    runPackage: null,
    codePackage: null,
    codeInstallId: null,
    verifiedStepId: null,
    tool: undefined,
    branched: false,
    run: undefined,
    stepRead: false,
  };
  const outcome = await dispatchScopedTool(input, trail);
  try {
    if (trail.tool === "extension_tool" || trail.tool === "run_refuse") {
      await auditToolDispatch(trail, outcome);
    }
  } finally {
    // A slot no write took over (the event was not handed over) is freed here.
    releaseDispatchAuditSlot(trail);
  }
  return outcome;
}

/**
 * What the dispatch event records: the four fields, and what the dispatch's own reads saw: the last `tool` value
 * before it chose its branch (or, on a throw before that, the value the
 * failure log read), the run object of its first `run` read, and whether the
 * step was already read.
 */
type DispatchTrail = ExtensionToolAttribution & {
  tool: unknown;
  branched: boolean;
  run: unknown;
  stepRead: boolean;
  /** Refused because too many dispatch events were pending: no further write is handed over. */
  auditBacklog?: boolean;
  /** This call holds one of the DISPATCH_AUDIT_MAX_PENDING slots, not yet taken over by a write. */
  auditSlot?: boolean;
};

/**
 * THE DISPATCH EVENTS STILL BEING WRITTEN ARE BOUNDED: never more than
 * DISPATCH_AUDIT_MAX_PENDING slots are taken. An `extension_tool` call takes a
 * slot synchronously, before its origin is resolved or its module is loaded
 * (no await between the check and the take), and holds it until its event's
 * write settles. A call that finds every slot taken is refused (403, fixed
 * sentence), named in the server log by a fixed line instead of a write. A
 * call answered before it took a slot hands its event over only if it can take
 * one then; otherwise a fixed line names it. A write still pending after
 * DISPATCH_AUDIT_SETTLE_MS is named once by a fixed line and keeps its slot:
 * only its settling frees it.
 */
const DISPATCH_AUDIT_MAX_PENDING = 64;
const DISPATCH_AUDIT_SETTLE_MS = 10_000;
let pendingDispatchAudits = 0;
const AUDIT_BACKLOG_REFUSAL = "extension_tool: the audit trail is not keeping up, so the call was not run";

/** Take a slot now, synchronously, or answer false when every slot is taken. */
function takeDispatchAuditSlot(trail: DispatchTrail): boolean {
  if (trail.auditSlot === true) return true;
  if (pendingDispatchAudits >= DISPATCH_AUDIT_MAX_PENDING) return false;
  pendingDispatchAudits += 1;
  trail.auditSlot = true;
  return true;
}

/** Free the call's slot if no write took it over. */
function releaseDispatchAuditSlot(trail: DispatchTrail): void {
  if (trail.auditSlot !== true) return;
  trail.auditSlot = false;
  pendingDispatchAudits -= 1;
}

/** Hand one event to the sink; its write takes over the call's slot until it settles. Never throws. */
function handOffDispatchEvent(
  trail: DispatchTrail,
  write: (event: AuditEventInput) => Promise<void>,
  event: AuditEventInput,
): void {
  if (!takeDispatchAuditSlot(trail)) {
    logFixedLine(
      "[extension_tool] dispatch audit writes were pending at the bound; the event of this call was not handed over",
      { tool: "extension_tool" },
    );
    return;
  }
  trail.auditSlot = false;
  const late = setTimeout(() => {
    logFixedLine("[extension_tool] a dispatch audit write did not settle in time; it is still counted as pending", {
      tool: "extension_tool",
    });
  }, DISPATCH_AUDIT_SETTLE_MS);
  late.unref?.();
  const settled = () => {
    pendingDispatchAudits -= 1;
    clearTimeout(late);
  };
  try {
    void Promise.resolve(write(event)).then(settled, settled);
  } catch {
    settled();
  }
}

/** Keep a value the dispatch read of `input.tool`, and give it back. */
function seenTool(trail: DispatchTrail, value: unknown): unknown {
  trail.tool = value;
  return value;
}

/** Keep the first value the dispatch read of `input.run`, and give it back. */
function seenRun<T>(trail: DispatchTrail, value: T): T {
  if (trail.run === undefined) trail.run = value;
  return value;
}

/** One field of a run object, or undefined when it is not a string or its read throws. Never throws. */
function runField(run: unknown, key: "id" | "orgId" | "runBy" | "verifiedStepId"): string | undefined {
  try {
    if (typeof run !== "object" || run === null) return undefined;
    const value: unknown = (run as Record<string, unknown>)[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The origin refusal's fixed sentence, as `ExtensionToolOriginRefusal` writes it. */
const ORIGIN_SENTENCE = /^extension_tool: the calling step reaches no tool of this origin \(([a-z-]+)\)$/;
/** Every fixed code that sentence may name: the resolver's and the install binding's. */
const FIXED_ORIGIN_CODES: ReadonlySet<string> = new Set<string>([...ORIGIN_CODES, ...INSTALL_BINDING_CODES]);

/**
 * The fixed origin code a 403 answer names, read from the answer the
 * dispatch's classifier already gave, never from the thrown value: undefined
 * unless the answer is exactly the origin sentence of a code in the fixed list.
 */
function originCodeOfAnswer(outcome: ExtensionScopedToolOutcome): string | undefined {
  if (outcome.ok || outcome.status !== 403) return undefined;
  const m = ORIGIN_SENTENCE.exec(outcome.error);
  return m !== null && FIXED_ORIGIN_CODES.has(m[1]!) ? m[1] : undefined;
}

/**
 * Hand the call's dispatch event to the audit sink. Never throws and never
 * rejects. It resolves once the sink has been called, never waiting for the
 * write itself, whose outcome is dropped. The run's fields are read here only
 * after the answer is fixed, each on its own: a field that cannot be read is
 * left out, and the event is still handed over. A refusal records a fixed word
 * for its status and, for an origin refusal, the fixed code its answer names,
 * never other text; it is recorded every time, never folded into the
 * denied-event cooldown, because each refused call is its own event.
 */
async function auditToolDispatch(trail: DispatchTrail, outcome: ExtensionScopedToolOutcome): Promise<void> {
  try {
    if (trail.auditBacklog === true) {
      logFixedLine("[extension_tool] a call was refused while dispatch audit writes were pending; no event was handed over", {
        tool: "extension_tool",
      });
      return;
    }
    const run = trail.run;
    const orgId = runField(run, "orgId");
    const runBy = runField(run, "runBy");
    const runId = runField(run, "id");
    if (!trail.stepRead) trail.verifiedStepId = runField(run, "verifiedStepId") ?? null;
    const originCode = originCodeOfAnswer(outcome);
    const reason = outcome.ok
      ? null
      : outcome.status === 403
        ? "refused"
        : outcome.status === 404
          ? "not-found"
          : "failed";
    const event: AuditEventInput = {
      ...(orgId !== undefined ? { organizationId: orgId } : {}),
      ...(runBy !== undefined ? { actorPrincipalId: runBy } : {}),
      actorPrincipalType: "a2a" as const,
      authSource: "agent" as const,
      resourceType: "extension_tool",
      operation: "extension_tool.dispatch",
      ...(runId !== undefined ? { runId } : {}),
      ...(trail.codePackage ? { resourceId: trail.codePackage } : {}),
      decision: reason === null ? ("allowed" as const) : ("denied" as const),
      ...(reason === null ? {} : { deniedCooldown: "record_every" as const }),
      metadata: {
        ...attributionFields(trail),
        ...(reason === null ? {} : { reason }),
        ...(originCode !== undefined ? { originCode } : {}),
      },
    };
    const { logAuditEvent } = await import("@/lib/authz/audit");
    // Called now, before the answer returns; its promise is not awaited, only counted until it settles.
    handOffDispatchEvent(trail, logAuditEvent, event);
  } catch {
    /* an audit write never changes the answer */
  }
}

async function dispatchScopedTool(
  input: {
    tool: string;
    input: Record<string, unknown>;
    run: ExtensionScopedToolRun;
    actor?: ActorContext;
    saveActor?: ExtensionObjectsPortInput["saveActor"];
  },
  trail: DispatchTrail,
): Promise<ExtensionScopedToolOutcome> {
  try {
    const context = await resolveRunExtensionContext({
      templateId: seenRun(trail, input.run).templateId,
      packageVersion: input.run.packageVersion,
    });
    if (!context) {
      return {
        ok: false,
        status: 403,
        error:
          `${seenTool(trail, input.tool)}: the run resolves to no extension package at a pinned version, so there is ` +
          `no one declaration to admit this call under`,
      };
    }
    if (seenTool(trail, input.tool) === "extension_data") {
      trail.branched = true;
      return { ok: true, result: await runDataTool(context, input) };
    }
    if (seenTool(trail, input.tool) === "extension_tool") {
      trail.branched = true;
      return { ok: true, result: await runExtensionTool(context, input, trail) };
    }
    if (seenTool(trail, input.tool) === "objects_read") {
      trail.branched = true;
      return { ok: true, result: await runObjectsRead(context, input) };
    }
    if (seenTool(trail, input.tool) === LIST_BIND_TOOL) {
      trail.branched = true;
      return { ok: true, result: await runListBind(context, input) };
    }
    if (seenTool(trail, input.tool) === "run_refuse") {
      trail.branched = true;
      // The run package's own step refuses: its code is the run package's.
      trail.runPackage = context.packageName;
      trail.codePackage = context.packageName;
      throw runRefusal(context, input);
    }
    if (seenTool(trail, input.tool) === "run_decision_items_used") {
      trail.branched = true;
      return { ok: true, result: await runDecisionItemsUsed(input) };
    }
    if (seenTool(trail, input.tool) === "objects_save_many") {
      trail.branched = true;
      return await runObjectsSaveMany(context, input);
    }
    trail.branched = true;
    return { ok: true, result: await runArtifactRead(context, input) };
  } catch (e) {
    const where = { ...diagnosticFields(input), stage: "extension-scoped tool call" };
    // A throw before the dispatch chose its branch: the failure log's own read decides the event.
    if (!trail.branched) trail.tool = where.tool;
    const stated = statedRefusal(e);
    if (stated === UNREADABLE) {
      logFixedLine(
        `[agents-passthrough] ${where.stage} failed; the error could not be read, ` +
          `and its text is not logged`,
        { tool: where.tool, runId: where.runId, errorClass: "unreadable" },
      );
      return { ok: false, status: 500, error: PASSTHROUGH_UNEXPECTED_ERROR };
    }
    if (stated !== null) return stated;
    // cinatra#3745: a refused run tool call answers 403 with one fixed sentence
    // and the refusal's code, never with exception text (a read that throws is
    // no refusal: the fixed failure below answers it).
    const refusal = await runActionRefusalCode(e).catch(() => null);
    if (refusal) return { ok: false, status: 403, error: runActionRefusalText(refusal), code: refusal };
    return {
      ok: false,
      status: 500,
      error: passthroughFixedFailureText(e, where, PASSTHROUGH_UNEXPECTED_ERROR),
    };
  }
}

/**
 * The tool and the run id the failure log names, read so that no getter can
 * throw out of the catch: a value that is not a string, or a read that throws,
 * is the word "unreadable".
 */
function diagnosticFields(input: { tool: unknown; run: unknown }): { tool: string; runId: string } {
  let tool = "unreadable";
  let runId = "unreadable";
  try {
    const value: unknown = input.tool;
    if (typeof value === "string") tool = value;
  } catch {
    /* the word stays */
  }
  try {
    const value: unknown = (input.run as { id?: unknown }).id;
    if (typeof value === "string") runId = value;
  } catch {
    /* the word stays */
  }
  return { tool, runId };
}

/** A throw this module could not classify or read: answered as a failure. */
const UNREADABLE = Symbol("unreadable");

/**
 * The answer of a stated refusal: its own sentence with 403, or 404 for a
 * missing artifact. Null for any other throw. UNREADABLE when a class check or
 * a read of the refusal's `message` or `reason` throws, or the sentence is not
 * a string. Never a throw.
 */
function statedRefusal(e: unknown): ExtensionScopedToolOutcome | null | typeof UNREADABLE {
  try {
    if (
      e instanceof ExtensionDataRefusal ||
      e instanceof ExtensionToolRefusal ||
      e instanceof ExtensionToolModuleRefusal ||
      e instanceof ExtensionToolOriginRefusal ||
      e instanceof ArtifactAdmissionRefusal ||
      e instanceof ArtifactCursorRefusal
    ) {
      const message: unknown = e.message;
      if (typeof message !== "string") return UNREADABLE;
      return { ok: false, status: 403, error: message };
    }
    if (e instanceof ArtifactContentRefusal) {
      const reason: unknown = e.reason;
      const message: unknown = e.message;
      if (typeof message !== "string") return UNREADABLE;
      return { ok: false, status: reason === "not-found" ? 404 : 403, error: message };
    }
    return null;
  } catch {
    return UNREADABLE;
  }
}

async function runDataTool(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { input: Record<string, unknown>; run: ExtensionScopedToolRun },
  attribution?: ExtensionToolAttribution,
): Promise<unknown> {
  // WHOSE TABLES (cinatra#6254): the caller's own, or the declared tables of an
  // installed artifact extension its own pinned manifest depends on. Every
  // other package is refused here, before any statement exists.
  const { package: requestedPackage, ...request } = (
    isPlainObject(input.input) ? input.input : {}
  ) as ExtensionDataRequest & { package?: unknown };
  const target = await resolveExtensionDataTarget({
    caller: context,
    requestedPackage,
    orgId: input.run.orgId,
  });
  if (!isPlainObject(input.input) || typeof request.table !== "string") {
    throw new ExtensionDataRefusal(
      "invalid-request",
      "extension_data: `table` and `operation` are required",
    );
  }
  const pool = getPooledDb({
    name: "extension-data-tool",
    connectionString: () => getPostgresConnectionString(),
  });
  const client = await pool.connect();
  try {
    return await runExtensionDataOperation({
      client: client as never,
      schemaName: postgresSchema,
      packageName: target.packageName,
      tables: target.tables,
      ...(target.callerPackageName ? { callerPackageName: target.callerPackageName } : {}),
      orgId: input.run.orgId,
      runId: input.run.id,
      actorPrincipalId: input.run.runBy,
      request,
      ...(attribution ? { attribution } : {}),
    });
  } finally {
    client.release();
  }
}

/**
 * THE CALLING EXTENSION'S OWN MODULE, run under the same declaration that
 * admits everything else here (cinatra#3525).
 *
 * The ports handed to it are the scoped primitives beside this function, bound
 * to THIS run: the caller's own table operations, the two artifact reads over
 * the types it declares as dependencies, the review-gate filing, and the clock.
 * The run's identity rides in the envelope and in those bindings, never into
 * the module's input — `dispatchExtensionTool` refuses a call that tries to.
 * The fifth port, `objects` (cinatra#3089), reads the objects of this run's own
 * lineage and saves records of the types the caller's declared artifact
 * dependencies own, through the host's own objects save, the run bound here.
 */
async function runExtensionTool(
  runContext: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: {
    tool: string;
    input: Record<string, unknown>;
    run: ExtensionScopedToolRun;
    actor?: ActorContext;
    saveActor?: ExtensionObjectsPortInput["saveActor"];
  },
  trail: DispatchTrail,
): Promise<unknown> {
  // The call takes its audit slot before anything here awaits; every slot taken (a stalled audit sink): refused.
  if (!takeDispatchAuditSlot(trail)) {
    trail.auditBacklog = true;
    throw new ExtensionToolRefusal(AUDIT_BACKLOG_REFUSAL);
  }
  trail.runPackage = runContext.packageName;
  // WHOSE CODE RUNS (cinatra#4154): the run package's own, or, for a proven step
  // of an embedded child flow, the child's, from the exact child installation.
  // The ports below are then the child's declarations, bound to this same run.
  // `input.run` is read once here, as before; the resolver is the only other
  // reader of its step, so the step is read for the attribution after it. A
  // resolver throw is not touched here: it reaches the dispatch's classifier
  // as it is, and the event takes its origin code from that answer.
  const run = input.run;
  const origin = await resolveExtensionToolOrigin({
    run,
    context: runContext,
    request: isPlainObject(input.input) ? input.input : {},
  });
  trail.verifiedStepId = runField(run, "verifiedStepId") ?? null;
  trail.stepRead = true;
  const context = origin.kind === "parent" ? runContext : origin.context;
  trail.codePackage = context.packageName;
  trail.codeInstallId = origin.kind === "child" ? origin.codeInstallId : null;
  // Every audit event the ports write names whose code made the call (2.7).
  const attribution = attributionFields(trail);
  const ports: Omit<ExtensionToolPorts, "review"> = {
    data: {
      select: (request) =>
        runDataTool(context, { ...input, input: { ...request, operation: "select" } }, attribution),
      insertIfAbsent: (request) =>
        runDataTool(context, { ...input, input: { ...request, operation: "insertIfAbsent" } }, attribution),
      updateWhere: (request) =>
        runDataTool(context, { ...input, input: { ...request, operation: "updateWhere" } }, attribution),
    },
    artifacts: {
      list: (request) =>
        runArtifactRead(context, { ...input, tool: "artifacts_list", input: request }, attribution),
      contentRead: (request) =>
        runArtifactRead(context, { ...input, tool: "artifact_content_read", input: request }, attribution),
    },
    clock: { now: () => new Date() },
    objects: createExtensionObjectsPort({
      packageName: context.packageName,
      packageVersion: context.packageVersion,
      cinatra: context.cinatra,
      run: input.run,
      actor: input.actor,
      // cinatra#5694: a module's save writes under the actor the route built
      // for `objects_save`, its org role and the run's OBO ceiling included.
      ...(input.saveActor ? { saveActor: input.saveActor } : {}),
      attribution,
    }),
  };
  return dispatchExtensionTool({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    orgId: input.run.orgId,
    cinatra: context.cinatra,
    request: input.input,
    ports,
    ...(origin.kind === "child" ? { install: origin.install } : {}),
    // A development child loads from the source it proved, and only from it.
    ...(origin.kind === "development-child" ? { developmentSource: origin.source } : {}),
  });
}

/**
 * ONE OBJECT OF THE RUN'S LINEAGE, read for a flow step (cinatra#5107).
 *
 * The read is the objects port's own `read`, created exactly as
 * `runExtensionTool` creates it for a module of the run's package: the same
 * package, version and declaration, the same run and the same actor. So the
 * port's rules hold unchanged: the caller must be an agent package, the run
 * must carry an actor, and the object must be of the run's organisation and of
 * the run or an ancestor of it, under the port's size cap; a missing object and
 * one outside the lineage are refused in one sentence. Nothing is written and
 * nothing is listed.
 *
 * `objectType`, when named, is the type the caller expects: an object of any
 * other type is refused, and a type field this cannot read is refused rather
 * than dropped, as the artifact reads do.
 */
async function runObjectsRead(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: {
    input: Record<string, unknown>;
    run: ExtensionScopedToolRun;
    actor?: ActorContext;
    saveActor?: ExtensionObjectsPortInput["saveActor"];
  },
): Promise<unknown> {
  const raw = isPlainObject(input.input) ? input.input : {};
  // BY ITS IDENTITY (cinatra#6285): `{ type, identity }` in place of the id.
  // One record of a type the run's own declaration admits, of the run's
  // organisation and of any of its runs, read by the host's `objects_get`
  // under the actor the route built for the run. An id and an identity
  // together are refused: the call names one record one way.
  if (raw.identity !== undefined || raw.type !== undefined) {
    if (raw.objectId !== undefined || raw.objectType !== undefined) {
      throw new ExtensionToolRefusal(
        "objects_read: name the object either by `objectId` or by `type` and `identity`, not both",
      );
    }
    return readExtensionObjectByIdentity(
      {
        packageName: context.packageName,
        packageVersion: context.packageVersion,
        cinatra: context.cinatra,
        run: input.run,
        actor: input.actor,
        ...(input.saveActor ? { saveActor: input.saveActor } : {}),
      },
      { type: raw.type, identity: raw.identity },
    );
  }
  const expected: unknown = raw.objectType;
  if (expected !== undefined && (typeof expected !== "string" || expected.trim() === "")) {
    throw new ExtensionToolRefusal("objects_read: `objectType` must name an object type");
  }
  const port = createExtensionObjectsPort({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    cinatra: context.cinatra,
    run: input.run,
    actor: input.actor,
  });
  const read = (await port.read({ objectId: raw.objectId })) as {
    objectId: string;
    type: string;
    version: number;
    data: unknown;
  };
  if (expected !== undefined && read.type !== expected) {
    throw new ExtensionToolRefusal(
      `objects_read: ${read.objectId} is not an object of the type ${expected}`,
    );
  }
  return { objectId: read.objectId, type: read.type, version: read.version, data: read.data };
}

/**
 * MANY RECORDS OF ONE DECLARED TYPE, saved for a flow step (cinatra#5668), by
 * the objects port built exactly as `runObjectsRead` builds it, writing under
 * the actor the route built for `objects_save`. A refused record refuses the
 * call before anything is written (403, its sentence). A write that fails is
 * answered as the route answers a failed `objects_save` (500, that text), and
 * names the item and how many records before it were written.
 *
 * THE LIST FORM (cinatra#5278): an input with any list option is read by
 * `readSaveManyListInput` instead of carrying `items` (beside `items` it is
 * refused). Its list is read from one object of the run's lineage through the
 * objects port's own `read`, exactly as `list_bind` reads one, and the whole
 * list is mapped by the pure `mapListForSave` (field map, constants and, when
 * named, the bound-run marker, which the port alone turns into the run the
 * route bound) before the records take the same checks and writes as
 * ready-made ones. An input of ready-made records is read as before.
 */
async function runObjectsSaveMany(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { input: Record<string, unknown>; run: ExtensionScopedToolRun; actor?: ActorContext; saveActor?: ExtensionObjectsPortInput["saveActor"] },
): Promise<ExtensionScopedToolOutcome> {
  if (!input.saveActor) {
    throw new ExtensionToolRefusal("objects_save_many: the run carries no actor to save under");
  }
  const raw = isPlainObject(input.input) ? input.input : {};
  const records = isSaveManyListForm(raw) ? await saveManyListRecords(context, input, raw) : null;
  const saveMany = createExtensionObjectsSaveMany({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    cinatra: context.cinatra,
    run: input.run,
    actor: input.actor,
    saveActor: input.saveActor,
  });
  try {
    return { ok: true, result: await saveMany({ type: raw.type, items: records ?? raw.items }) };
  } catch (e) {
    if (!(e instanceof ExtensionObjectsSaveManyWriteFailure)) throw e;
    const where = { ...diagnosticFields({ tool: "objects_save_many", run: input.run }), stage: "tool call" };
    const text = passthroughFailureText(e.failure, where);
    return {
      ok: false,
      status: 500,
      error: `objects_save_many: item ${e.index} was not saved, the ${e.saved.length} before it were: ${text}`,
    };
  }
}

/** The records of a many-save input in the list form (see `runObjectsSaveMany`); every refusal comes before any write. */
async function saveManyListRecords(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { run: ExtensionScopedToolRun; actor?: ActorContext },
  raw: Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const reading = readSaveManyListInput(raw);
  if (!reading.ok) {
    throw new ExtensionToolRefusal(
      `objects_save_many: ${reading.errors.map((e) => `input.${e.field} ${e.message}`).join("; ")}`,
    );
  }
  const { spec } = reading;
  const port = createExtensionObjectsPort({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    cinatra: context.cinatra,
    run: input.run,
    actor: input.actor,
  });
  const read = (await port.read({ objectId: spec.list.objectId })) as { objectId: string; data: unknown };
  let value: unknown = read.data;
  for (const segment of spec.list.path) {
    value = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined;
  }
  if (!Array.isArray(value)) {
    throw new ExtensionToolRefusal(
      `objects_save_many: the object ${read.objectId} holds no list at ${spec.list.path.join(".")}`,
    );
  }
  const mapped = mapListForSave(value, {
    fields: spec.fields,
    // The run is never taken from the input: the objects port alone replaces this marker with the bound run.
    constants: spec.runField === null ? spec.constants : [...spec.constants, [spec.runField, { boundRun: true }] as const],
    requireNonBlank: spec.requireNonBlank,
    maxEntries: LIST_BIND_MAX_ENTRIES,
  });
  if (!mapped.ok) throw new ExtensionToolRefusal(`objects_save_many: ${mapped.reason}`);
  return mapped.records;
}

/**
 * ONE LIST BOUND TO ANOTHER BY A KEY, for a flow step (cinatra#5278).
 *
 * The step's input is read by the one grammar the compiler also reads
 * (`readListBindInput`). Both objects are read through the objects port's own
 * `read`, created exactly as `runObjectsRead` creates it, so the same run, actor,
 * organisation, lineage and size rules hold for each. The binding itself is the
 * pure `bindListByKey`; any refusal is the step's 403 sentence, and no partial
 * list is answered. The answer is `{ members }` and nothing else.
 */
async function runListBind(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { input: Record<string, unknown>; run: ExtensionScopedToolRun; actor?: ActorContext },
): Promise<unknown> {
  const reading = readListBindInput(input.input);
  if (!reading.ok) {
    throw new ExtensionToolRefusal(
      `${LIST_BIND_TOOL}: ${reading.errors.map((e) => `input.${e.field} ${e.message}`).join("; ")}`,
    );
  }
  const { spec } = reading;
  const port = createExtensionObjectsPort({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    cinatra: context.cinatra,
    run: input.run,
    actor: input.actor,
  });
  const listOf = async (side: "member" | "authority", ref: ListBindReference): Promise<unknown> => {
    const read = (await port.read({ objectId: ref.objectId })) as { objectId: string; data: unknown };
    let value: unknown = read.data;
    for (const segment of ref.path) {
      value = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined;
    }
    if (!Array.isArray(value)) {
      throw new ExtensionToolRefusal(
        `${LIST_BIND_TOOL}: the ${side} object ${read.objectId} holds no list at ${ref.path.join(".")}`,
      );
    }
    return value;
  };
  const memberList = await listOf("member", spec.member);
  const authorityList = await listOf("authority", spec.authority);
  const bound = bindListByKey(memberList, authorityList, {
    memberKey: spec.memberKey,
    authorityKey: spec.authorityKey,
    fields: spec.fields,
    requireNonBlank: spec.requireNonBlank,
    mustContain: spec.mustContain,
    maxEntries: LIST_BIND_MAX_ENTRIES,
  });
  if (!bound.ok) throw new ExtensionToolRefusal(`${LIST_BIND_TOOL}: ${bound.reason}`);
  return { members: bound.members };
}

/**
 * THE RUN FAILS WITH THE STEP'S SENTENCE (cinatra#5107). The tool reads nothing
 * and writes nothing: it is the refusal a module declared as `run_refuse` gives
 * for the same sentence, thrown to the dispatch's classifier like every refusal.
 * So the answer (403 and the sentence, or the fixed failure for a sentence
 * outside the bounds) and the run that fails on it are those of a module's own.
 */
function runRefusal(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { input: Record<string, unknown> },
): Error {
  const sentence: unknown = isPlainObject(input.input) ? input.input.sentence : undefined;
  return statedStepRefusal(sentence, {
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    toolName: "run_refuse",
  });
}

/**
 * WHICH ITEMS OF THE RUN'S RELEASED DECISION WERE USED (cinatra#4860), for a flow
 * step after a publishing step. The run and its organisation are the bound run's
 * (the route bound `agent_run_id` to the executing run); the only request field
 * is `stepId`, the publishing step's node id, which the flow's author writes as
 * a fixed argument. The decision is the newest released one of that step in the
 * run's current attempt, found by the store, never named by the caller. The
 * answer carries the ids the run's own card drew and booleans, nothing else.
 * A step with no released decision in this run is refused in one sentence.
 */
async function runDecisionItemsUsed(input: { input: Record<string, unknown>; run: ExtensionScopedToolRun }): Promise<unknown> {
  const raw = isPlainObject(input.input) ? input.input : {};
  const { readRunDecisionItemsUsed, RunStepToolPolicyRefusal } = await import("@cinatra-ai/agents/store");
  try {
    return await readRunDecisionItemsUsed({ orgId: input.run.orgId, runId: input.run.id, stepId: raw.stepId });
  } catch (e) {
    if (e instanceof RunStepToolPolicyRefusal && e.code === "run_decision_step_invalid") {
      throw new ExtensionToolRefusal("run_decision_items_used: `stepId` must name a publishing step of this flow");
    }
    if (e instanceof RunStepToolPolicyRefusal && e.code === "run_decision_not_released") {
      throw new ExtensionToolRefusal(
        "run_decision_items_used: this run has no released decision of that step in its current attempt",
      );
    }
    throw e;
  }
}

async function runArtifactRead(
  context: Awaited<ReturnType<typeof resolveRunExtensionContext>> & object,
  input: { tool: string; input: Record<string, unknown>; run: ExtensionScopedToolRun; actor?: ActorContext },
  attribution?: ExtensionToolAttribution,
): Promise<unknown> {
  const admission = resolveArtifactDependencyAdmission({
    packageName: context.packageName,
    packageVersion: context.packageVersion,
    cinatra: context.cinatra,
    orgId: input.run.orgId,
  });
  const ctx = {
    admission,
    orgId: input.run.orgId,
    runId: input.run.id,
    ...(input.actor ? { actor: input.actor } : {}),
    actorPrincipalId: input.run.runBy,
    ...(attribution ? { attribution } : {}),
  };
  const raw = input.input;
  // THE TEMPLATES THE ADMITTED ARTIFACT PACKAGES SHIP (cinatra#6285), read-only.
  // A value this cannot read is refused, never dropped: a dropped flag would
  // answer a listing of stored artifacts as if it were the templates.
  if (input.tool === "artifacts_list" && raw.templates !== undefined) {
    if (raw.templates !== true) {
      throw new ArtifactContentRefusal(
        "invalid-request",
        "artifacts_list: `templates` must be true",
      );
    }
    return extensionArtifactTemplatesList(ctx);
  }
  if (input.tool === "artifacts_list") {
    const listRequest = {
      ...(Array.isArray(raw.types) ? { types: raw.types as string[] } : {}),
      ...(typeof raw.cursor === "string" ? { cursor: raw.cursor } : {}),
      ...(typeof raw.limit === "number" ? { limit: raw.limit } : {}),
    };
    if (raw.pages === undefined) return extensionArtifactsList(ctx, listRequest);
    // A bounded walk (cinatra#5107). A page count this cannot read is refused,
    // never dropped: a dropped count would answer one page as if it were all.
    const pages = raw.pages;
    if (
      typeof pages !== "number" ||
      !Number.isInteger(pages) ||
      pages < 1 ||
      pages > EXTENSION_ARTIFACT_LIST_MAX_PAGES
    ) {
      throw new ArtifactContentRefusal(
        "invalid-request",
        `artifacts_list: \`pages\` must be a whole number from 1 to ${EXTENSION_ARTIFACT_LIST_MAX_PAGES}`,
      );
    }
    return extensionArtifactsWalk(ctx, { ...listRequest, pages });
  }
  if (input.tool === "artifact_content_read" && raw.references !== undefined) {
    return extensionArtifactContentsRead(ctx, batchContentRequest(raw));
  }
  const artifactId = typeof raw.artifactId === "string" ? raw.artifactId : "";
  if (!artifactId) {
    throw new ArtifactContentRefusal("invalid-request", `${input.tool}: \`artifactId\` is required`);
  }
  // The type the caller expects (see extensionArtifactGet). A field this cannot
  // read is refused, never dropped: a dropped type would read any admitted type.
  if (
    raw.objectType !== undefined &&
    (typeof raw.objectType !== "string" || raw.objectType.trim() === "")
  ) {
    throw new ArtifactContentRefusal(
      "invalid-request",
      `${input.tool}: \`objectType\` must name an object type`,
    );
  }
  const objectType = typeof raw.objectType === "string" ? { objectType: raw.objectType } : {};
  if (input.tool === "artifacts_get") {
    return { artifact: await extensionArtifactGet(ctx, { artifactId, ...objectType }) };
  }
  return extensionArtifactContentRead(ctx, {
    artifactId,
    ...(typeof raw.representationRevisionId === "string"
      ? { representationRevisionId: raw.representationRevisionId }
      : {}),
    ...(typeof raw.maxBytes === "number" ? { maxBytes: raw.maxBytes } : {}),
    ...objectType,
  });
}

/**
 * The longest `references` text a batch parses: the hundred references the batch
 * takes, at 512 characters each. One `{ "artifactId": …, "representationRevisionId": … }`
 * of two ids is about a hundred characters, so this is generous for any real
 * list and still bounds what one call makes the host parse.
 */
const BATCH_REFERENCES_TEXT_MAX_CHARS = 100 * 512;

/**
 * The batch form of the content read (cinatra#5107), read off the request. A
 * field this cannot read is refused, never dropped: a dropped type would read
 * any admitted type, and a dropped reference would shrink the answer silently.
 * The batch NAMES its type, and takes `references` in place of `artifactId`,
 * as a list or as the JSON text of one.
 */
function batchContentRequest(raw: Record<string, unknown>): Parameters<
  typeof extensionArtifactContentsRead
>[1] {
  const refuse = (detail: string) =>
    new ArtifactContentRefusal("invalid-request", `artifact_content_read: ${detail}`);
  if (raw.artifactId !== undefined) {
    throw refuse("name either `artifactId` or `references`, not both");
  }
  if (typeof raw.objectType !== "string" || raw.objectType.trim() === "") {
    throw refuse("`objectType` must name the object type every reference is read as");
  }
  const notAList = "`references` must be a list of `{ artifactId, representationRevisionId? }`";
  // A flow fills placeholders only inside text values, so a list it builds at
  // run time arrives as JSON TEXT; it is parsed strictly and then held to
  // exactly the rules of the list form. The length is bounded before parsing.
  let list: unknown = raw.references;
  if (typeof list === "string") {
    if (list.length > BATCH_REFERENCES_TEXT_MAX_CHARS) {
      throw refuse(
        `\`references\` as text may be at most ${BATCH_REFERENCES_TEXT_MAX_CHARS} characters, ` +
          `got ${list.length}`,
      );
    }
    try {
      list = JSON.parse(list);
    } catch {
      throw refuse(notAList);
    }
  }
  if (!Array.isArray(list)) throw refuse(notAList);
  const references = list.map((entry: unknown, index: number) => {
    if (!isPlainObject(entry) || typeof entry.artifactId !== "string" || entry.artifactId === "") {
      throw refuse(`reference ${index} names no \`artifactId\``);
    }
    const revision = entry.representationRevisionId;
    if (revision !== undefined && revision !== null && typeof revision !== "string") {
      throw refuse(`reference ${index} has a \`representationRevisionId\` that is not text`);
    }
    return {
      artifactId: entry.artifactId,
      ...(typeof revision === "string" && revision !== "" ? { representationRevisionId: revision } : {}),
    };
  });
  return {
    references,
    objectType: raw.objectType,
    ...(typeof raw.maxBytes === "number" ? { maxBytes: raw.maxBytes } : {}),
  };
}

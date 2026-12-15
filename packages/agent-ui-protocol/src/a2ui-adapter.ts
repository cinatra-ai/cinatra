import "server-only";
import { Redis } from "ioredis";
import { xaddRunEvent } from "@cinatra-ai/a2a";
import type { AgentUIAdapter } from "./adapter";
import {
  A2UI_FRAME_MAX_BYTES,
  a2uiGateSurfaceId,
  a2uiSerialisedBytes,
  type A2UiMessage,
} from "./a2ui-messages";
import type { MidRunTranslator } from "./a2ui-translator";
import {
  A2UI_MESSAGE_VERSION,
  translateChoiceStepToA2Ui,
  translateFormStepToA2Ui,
  type ChoiceStepPause,
  type FormStepReader,
  type StepSurfacePath,
  type StepSurfacePause,
  type StepSurfaceRuling,
} from "./a2ui-choice-translator";
import {
  translateHintToA2UiMessages,
  translateSetupGroupToA2UiMessages,
  translateRecipientsOutputToA2Ui,
  translateDraftsOutputToA2Ui,
  translateSendOutputToA2Ui,
} from "./a2ui-translator";

// ---------------------------------------------------------------------------
// grouped-setup-form HITL emission constants.
// Strict-equality match only: no prefix / substring / regex.
// ---------------------------------------------------------------------------

const GROUPED_SETUP_FORM_RENDERER_ID = "@cinatra-ai/agent-builder:grouped-setup-form";
/** The host's generic schema form renderer (agent-builder-ids.ts SCHEMA_FIELD_FALLBACK_RENDERER_ID). */
const SCHEMA_FIELD_FALLBACK_RENDERER_ID = "@cinatra-ai/agent-builder:schema-field-fallback";

// ---------------------------------------------------------------------------
// Mid-run xRenderer translator KINDS (cinatra#151 Stage 5).
// This package owns the neutral translator primitives, keyed by kind name —
// it names NO agent. WHICH xRenderer ID dispatches to which kind is
// extension-owned data (each agent's `cinatra.fieldRenderers` declaration
// carries an `a2uiTranslator` kind); the CALLER builds an id -> translator
// resolver from those bindings and INJECTS it into the A2UiAdapter
// constructor (packages/agents/src/field-renderer-bindings.server.ts).
// Each translator produces 3 A2UI messages
// (createSurface + updateComponents + updateDataModel).
// ---------------------------------------------------------------------------

export const A2UI_MID_RUN_TRANSLATOR_KINDS: Readonly<Record<string, MidRunTranslator>> = {
  "recipients-output": translateRecipientsOutputToA2Ui,
  "drafts-output": translateDraftsOutputToA2Ui,
  "send-output": translateSendOutputToA2Ui,
};

/** Resolver the host injects: full xRenderer ID -> mid-run translator. */
export type MidRunTranslatorResolver = (
  xRenderer: string,
) => MidRunTranslator | undefined;

// ---------------------------------------------------------------------------
// Redis publisher — lazy-init singleton (same pattern as ag-ui-adapter.ts)
// sharedA2UiPublisher avoids naming conflict if both adapters are imported
// in the same server process.
// ---------------------------------------------------------------------------

function resolveRedisUrl(): string {
  return process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
}

let sharedA2UiPublisher: Redis | null = null;

function getA2UiPublisher(): Redis {
  if (!sharedA2UiPublisher) {
    sharedA2UiPublisher = new Redis(resolveRedisUrl(), {
      lazyConnect: false,
      maxRetriesPerRequest: 3,
    });
  }
  return sharedA2UiPublisher;
}

/** The run log entry of a frame: the frame with its channel. */
function a2uiLogEntry(message: A2UiMessage): Record<string, unknown> {
  return {
    ...(message as unknown as Record<string, unknown>),
    channel: "a2ui",   // always last — cannot be overwritten by message fields
  };
}

/** True when the run log entry of `message` is above A2UI_FRAME_MAX_BYTES (cinatra#5680). */
function isA2UiFrameAboveBound(message: A2UiMessage): boolean {
  return a2uiSerialisedBytes(JSON.stringify(a2uiLogEntry(message)), A2UI_FRAME_MAX_BYTES) > A2UI_FRAME_MAX_BYTES;
}

/**
 * Publish a single A2UI v0.9 message to the Redis channel for `runId`.
 *
 * Dual-write: durably appends to the unified Redis Streams event log
 * (channel: "a2ui") AND publishes to the A2UI pub/sub channel for
 * live delivery.
 *
 * XADD is best-effort (non-fatal). Redis pub/sub still runs regardless.
 * A frame above the byte bound is refused (rejects) and nothing is written.
 */
export async function publishA2UiEvent(
  runId: string,
  message: A2UiMessage,
): Promise<void> {
  // cinatra#5680: a frame whose run log entry is above the byte bound is
  // refused before anything is written, on the log and on the live channel.
  if (isA2UiFrameAboveBound(message)) {
    throw new Error(`[a2ui-adapter] refused an A2UI frame above ${A2UI_FRAME_MAX_BYTES} bytes for run ${runId}`);
  }
  await xaddRunEvent(runId, a2uiLogEntry(message)).catch((err) => {
    console.error("[a2ui-adapter] XADD failed for run %s: %o", runId, err);
  });

  const publisher = getA2UiPublisher();
  await publisher.publish(`cinatra:a2ui:run:${runId}`, JSON.stringify(message));
}

/**
 * Release the shared publisher connection.
 * Tests call this in afterAll() to avoid leaking handles past test end.
 */
export async function __disconnectSharedA2UiPublisher(): Promise<void> {
  if (sharedA2UiPublisher) {
    const pub = sharedA2UiPublisher;
    sharedA2UiPublisher = null;
    await pub.quit().catch(() => { /* swallow — best-effort teardown */ });
  }
}

// ---------------------------------------------------------------------------
// A2UiAdapter — implements AgentUIAdapter for A2UI v0.9 protocol.
//
// Only onRunStarted, onRunFinished, and onStateSnapshot do real work.
// All other lifecycle methods are no-ops — A2UI is declarative, not
// execution-trace streaming. HITL (onInterrupt/onResume) stays in AG-UI.
//
// CRITICAL: every `void this.publish(...)` call MUST have `.catch(() => {})`
// to prevent unhandled promise rejections when Redis is unavailable.
// ---------------------------------------------------------------------------

/** The ruling an adapter has when its caller gives none: no surface for any pause. */
function refuseEveryStepSurface(): boolean {
  return false;
}

/**
 * Not a gate's surface: the run's own surface (created when the run starts,
 * deleted when it ends, and the run's state snapshot drawn on it). No pause
 * stands behind it, so no ruling is asked; it never carries a step's surface.
 */
const RUN_FRAME: unique symbol = Symbol("the run's own surface");

/** What the one publishing function is told: the ruling's answer for this pause, or the run's own frame. */
type SurfaceAnswer = boolean | typeof RUN_FRAME;

export class A2UiAdapter implements AgentUIAdapter {
  constructor(
    private readonly runId: string,
    private readonly threadId: string,
    private readonly publish: (message: A2UiMessage) => Promise<void>,
    /**
     * Injected mid-run translator resolution (cinatra#151 Stage 5): maps a
     * gate's full xRenderer ID to a translator KIND via the manifest-declared
     * bindings. Absent (tests/legacy constructions) => no mid-run translator
     * dispatch, identical to an ID that had no MID_RUN_TRANSLATORS entry.
     */
    private readonly resolveMidRunTranslator?: MidRunTranslatorResolver,
    /**
     * Injected reading of a paused step's form (cinatra#5649): the host
     * decides whether the step's generic schema form asks exactly fields the
     * catalogue draws, and which. Absent => no form surface is published.
     */
    private readonly readFormStep?: FormStepReader,
    /**
     * Core's ruling on which pause may carry a surface (cinatra#5941). The
     * protocol package receives it and does not know the lifecycle. Every
     * surface published for a pause goes through `emit` with the ruling's
     * answer for that pause and path, asked with the facts the run hands
     * `onInterrupt`; a pause with no facts is refused. Without a ruling the
     * adapter refuses every pause (the run passes core's ruling; the border
     * check holds that every construction in production does).
     */
    private readonly mayCarryStepSurface: StepSurfaceRuling = refuseEveryStepSurface,
  ) {}

  /** The ruling's answer for this pause on this path: no facts, no surface. */
  private ask(pause: StepSurfacePause | undefined, path: StepSurfacePath): boolean {
    return pause !== undefined && this.mayCarryStepSurface(pause, path) === true;
  }

  /**
   * THE ONE PUBLISHING FUNCTION (cinatra#5941): the only place in this file
   * that calls the publish callback. It publishes a pause's surface only when
   * the ruling said yes for it, and the run's own frames. The frames are built
   * only then; a translator that throws is logged, as the send's own failure
   * is, and the pause goes on. `ordered` awaits each frame before the next
   * (createSurface first); otherwise the frames are sent fire-and-forget.
   * Every send is caught: Redis may be unavailable.
   */
  private emit(answer: SurfaceAnswer, frames: () => readonly A2UiMessage[], ordered: boolean, what: string): void {
    if (answer !== true && answer !== RUN_FRAME) return;
    let messages: readonly A2UiMessage[];
    try {
      messages = frames();
    } catch (err) {
      console.error(`[a2ui-adapter] ${what} translation failed`, err instanceof Error ? err.message : String(err));
      return;
    }
    if (!ordered) {
      for (const msg of messages) void this.publish(msg).catch(() => {});
      return;
    }
    void (async () => {
      for (const msg of messages) await this.publish(msg);
    })().catch((err) => {
      console.error(`[a2ui-adapter] ${what} publish failed`, err instanceof Error ? err.message : String(err));
    });
  }

  onRunStarted(): void {
    this.emit(
      RUN_FRAME,
      () => [
        {
          version: A2UI_MESSAGE_VERSION,
          createSurface: {
            surfaceId: this.runId,
            // catalogId is required by the A2UI spec of this envelope version.
            catalogId: "cinatra-default",
            sendDataModel: true,
          },
        },
      ],
      false,
      "run surface",
    );
  }

  onRunFinished(_status: "completed" | "failed" | "stopped", _error?: string): void {
    this.emit(RUN_FRAME, () => [{ version: A2UI_MESSAGE_VERSION, deleteSurface: { surfaceId: this.runId } }], false, "run surface");
  }

  onStateSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== "object") return;
    this.emit(RUN_FRAME, () => translateHintToA2UiMessages(this.runId, snapshot), false, "run state");
  }

  // No-op methods — A2UI is declarative; no equivalent for streaming text or tool events.
  // Prefix unused params with _ per TypeScript strict-mode convention.
  onTextDelta(_messageId: string, _delta: string): void {}
  onToolCallStart(_toolCallId: string, _toolName: string, _args: unknown): void {}
  onToolCallEnd(_toolCallId: string, _toolName: string, _result: unknown): void {}
  onInterrupt(
    schema: Record<string, unknown>,
    xRenderer: string,
    values: Record<string, unknown>,
    reviewTaskId: string,
    _fieldName?: string,
    choice?: ChoiceStepPause,
    /** The run's facts of this pause (cinatra#5941); none: no surface at all. */
    pause?: StepSurfacePause,
  ): void {
    // Every path below hands its frames to `emit` with the ruling's answer for
    // this pause on that path (cinatra#5941).
    // The translator emits `createSurface` on every invocation. If this adapter
    // is asked to emit for the same (runId, reviewTaskId) pair twice (resume
    // paths, retries), downstream A2UI consumers MUST dedupe by surfaceId — see
    // the idempotency contract in translateSetupGroupToA2UiMessages docstring.
    // The adapter itself does not dedupe: fire-and-forget is intentional.
    const surfaceId = a2uiGateSurfaceId(this.runId, reviewTaskId);

    // cinatra#5666: a step that declares a choice gets the choice surface over
    // the rows carried with the choice, published in order. For a declaration
    // the compiler accepted, every rows value gives one of the picker, empty or
    // error surfaces (translateChoiceStepToA2Ui); a step without a choice goes
    // on below. A surface with a frame above the byte bound (cinatra#5680) is
    // refused whole, and the step shows its error surface (a failed read).
    if (choice) {
      this.emit(
        this.ask(pause, "choice"),
        () => {
          const surface = translateChoiceStepToA2Ui(surfaceId, choice);
          return surface.some(isA2UiFrameAboveBound)
            ? translateChoiceStepToA2Ui(surfaceId, { declaration: choice.declaration, rows: null })
            : surface;
        },
        true,
        "choice surface",
      );
      return;
    }

    // ---------------------------------------------------------------------------
    // Presentation-first dispatch.
    // When the gate embedded a PresentationHint in values.presentation (see
    // packages/langgraph-agents/graphs/orchestrator_v1.py hitl_gate), use the
    // generic translateHintToA2UiMessages and skip the per-xRenderer
    // injected mid-run translator entirely. Fallback to the injected resolver when
    // presentation is absent or malformed (defensive: null/non-object/array/
    // object-without-type all fall through).
    //
    // translateHintToA2UiMessages emits 2 messages (updateComponents +
    // updateDataModel). We prepend createSurface here so downstream consumers
    // see the same 3-message shape that mid-run translators produce.
    // Missing createSurface would trigger "updateDataModel without matching
    // createSurface" in the A2UI harness.
    //
    // ORDERING GUARANTEE: three back-to-back `void this.publish(...).catch(() => {})`
    // calls do NOT guarantee arrival order at the transport boundary — `publish`
    // returns a Promise and may be internally buffered by the Redis client. To
    // guarantee consumers see createSurface FIRST, we await it inside an async
    // IIFE before publishing the translator messages. The IIFE itself is
    // fire-and-forget (the outer onInterrupt signature remains synchronous).
    //
    // TYPE GUARD: the check rejects null, non-objects, arrays
    // (typeof [] === "object"), and objects missing a string `type`
    // discriminator. This is tighter than a naive `typeof === "object"` check;
    // arrays and shape-less objects fall through to the injected resolver instead
    // of entering the generic dispatcher with invalid input.
    // ---------------------------------------------------------------------------
    const presentation = (values as { presentation?: unknown }).presentation;
    if (
      presentation !== null &&
      typeof presentation === "object" &&
      !Array.isArray(presentation) &&
      typeof (presentation as { type?: unknown }).type === "string"
    ) {
      // Ordered: createSurface first, then the two translator messages; the
      // send stays fire-and-forget at the onInterrupt boundary.
      this.emit(
        this.ask(pause, "presentation"),
        () => [
          { version: A2UI_MESSAGE_VERSION, createSurface: { surfaceId, catalogId: "cinatra-default", sendDataModel: true } },
          ...translateHintToA2UiMessages(surfaceId, presentation),
        ],
        true,
        "presentation-hint",
      );
      return;
    }

    // Mid-run xRenderers dispatch through the INJECTED resolver (built from
    // the manifest-declared bindings by the host caller).
    const midRunTranslator = this.resolveMidRunTranslator?.(xRenderer);
    if (midRunTranslator) {
      this.emit(this.ask(pause, "midRunTranslator"), () => midRunTranslator(surfaceId, schema, values, reviewTaskId), false, "mid-run translator");
      return;
    }

    // cinatra#5649: a step the host's generic schema form draws gets a form
    // surface when the host's reader gives its form (a plain input step of the
    // run whose generic form asks exactly fields the catalogue draws). Fields
    // the builder does not draw whole publish nothing, and so does a surface
    // with a frame above the byte bound: the step stays on the generic schema
    // form, as before.
    const formStep =
      xRenderer === SCHEMA_FIELD_FALLBACK_RENDERER_ID ? (this.readFormStep?.({ schema, values, reviewTaskId }) ?? null) : null;
    if (formStep !== null) {
      const form = translateFormStepToA2Ui(surfaceId, formStep);
      if (form === null || form.some(isA2UiFrameAboveBound)) return;
      this.emit(this.ask(pause, "form"), () => form, true, "form surface");
      return;
    }

    // Setup-phase renderer — intentionally separate from mid-run dispatch.
    // grouped-setup-form fires before the LangGraph run starts (TS execution layer),
    // while mid-run translator bindings handle mid-run gates from LangGraph interrupts.
    // Keeping them separate preserves the setup/mid-run distinction at the dispatch site.
    if (xRenderer !== GROUPED_SETUP_FORM_RENDERER_ID) return;

    // The grouped collection of the agent's own inputs: the agent asking for
    // its inputs, as the per-field question is (cinatra#5941).
    this.emit(
      this.ask(pause, "groupedInputs"),
      () => translateSetupGroupToA2UiMessages(surfaceId, schema, values, reviewTaskId),
      false,
      "grouped inputs",
    );
  }
  onResume(): void {}
}

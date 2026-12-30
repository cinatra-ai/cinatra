import "server-only";
import { Redis } from "ioredis";
import { xaddRunEvent } from "@cinatra-ai/a2a";
import type { AgentUIAdapter } from "./adapter";
import {
  A2UI_ENVELOPE_VERSION,
  A2UI_FRAME_MAX_BYTES,
  a2uiGateSurfaceId,
  a2uiSerialisedBytes,
  A2UI_SURFACE_BOUNDS,
  type A2UiMessage,
} from "./a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID, type MidRunTranslator } from "./a2ui-translator";
import { readGateDrawingHint } from "./events";
import {
  translateChoiceStepToA2Ui,
  translateFormStepToA2Ui,
  type ChoiceStepPause,
  type FormStepReader,
} from "./a2ui-choice-translator";
import {
  translateHintToA2UiMessages,
  translateSetupGroupToA2UiMessages,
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
//
// THE TABLE IS EMPTY (cinatra#5849): core holds no component tree written for
// one family's step. A step that asks a person is drawn from its own schema, its
// declared choice or the presentation it emits. A binding may still carry an
// `a2uiTranslator`; a name with no entry here publishes nothing.
// ---------------------------------------------------------------------------

export const A2UI_MID_RUN_TRANSLATOR_KINDS: Readonly<Record<string, MidRunTranslator>> = {};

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

/** True when the number of rows, a row id, or a text of a row or of the step is past what the surface reader shows. */
function isAboveReaderBounds({ declaration, rows }: ChoiceStepPause): boolean {
  if (!Array.isArray(rows)) return false;
  const { items, idLength, textLength } = A2UI_SURFACE_BOUNDS;
  const longer = (value: unknown, most: number) => typeof value === "string" && value.length > most;
  if (rows.length > items || longer(declaration.question, textLength) || longer(declaration.submitLabel, textLength)) return true;
  return rows.some((row) => {
    const { id, title, detail } = (row ?? {}) as Record<string, unknown>;
    return longer(id, idLength) || longer(title, textLength) || longer(detail, textLength);
  });
}

/**
 * The choice surface of a paused step. A list or a step text past the surface reader's bounds, or whose surface has a frame above the
 * byte bound, gives the surface of a failed read, and `tooLarge` says so. The screen and the check of a pick both call
 * this (cinatra#7457).
 */
export function buildA2UiChoiceSurface(surfaceId: string, choice: ChoiceStepPause): { surface: A2UiMessage[]; tooLarge: boolean } {
  const surface = translateChoiceStepToA2Ui(surfaceId, choice);
  return isAboveReaderBounds(choice) || surface.some(isA2UiFrameAboveBound)
    ? { surface: translateChoiceStepToA2Ui(surfaceId, { declaration: choice.declaration, rows: null }), tooLarge: true }
    : { surface, tooLarge: false };
}

/**
 * Publish a single A2UI message to the Redis channel for `runId`.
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
// A2UiAdapter — implements AgentUIAdapter for the A2UI protocol (a2ui-messages.ts).
//
// onRunStarted, onRunFinished, onStateSnapshot, onInterrupt and onResume do
// real work; the text and tool methods are no-ops — A2UI is declarative, not
// execution-trace streaming. A surface is created once per stream; a step's
// surface is deleted when the step resumes, the run's when it finishes.
//
// CRITICAL: every `void this.publish(...)` call MUST have `.catch(() => {})`
// to prevent unhandled promise rejections when Redis is unavailable.
// ---------------------------------------------------------------------------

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
  ) {}

  /**
   * The surfaces this stream created and has not deleted. Spec 1.0
   * (createSurface): "It is an error to try to create a surface with an
   * existing ID without first deleting it"; its processor refuses it.
   */
  private readonly createdSurfaces = new Set<string>();

  /**
   * The messages of `messages` this stream may publish, in order, booking the
   * surfaces they create and delete: a `createSurface` for a surface the
   * stream already created is left out (its updates still go out, as updates
   * of the existing surface), and a `deleteSurface` frees its id. Called
   * synchronously before the publish, so a resume or retry that comes in
   * while an earlier publish is still on its way already sees the surface.
   */
  private surfaceLifecycle(messages: readonly A2UiMessage[]): A2UiMessage[] {
    const kept: A2UiMessage[] = [];
    for (const msg of messages) {
      if ("createSurface" in msg) {
        if (this.createdSurfaces.has(msg.createSurface.surfaceId)) continue;
        this.createdSurfaces.add(msg.createSurface.surfaceId);
      } else if ("deleteSurface" in msg) {
        this.createdSurfaces.delete(msg.deleteSurface.surfaceId);
      }
      kept.push(msg);
    }
    return kept;
  }

  /**
   * Builds the messages, passes them through surfaceLifecycle and publishes
   * them in order (each after the one before), fire-and-forget. A build that
   * throws is logged and publishes nothing.
   */
  private publishInOrder(build: () => readonly A2UiMessage[], what: string): void {
    let messages: A2UiMessage[];
    try {
      messages = this.surfaceLifecycle(build());
    } catch (err) {
      console.error(`[a2ui-adapter] ${what} publish failed`, err instanceof Error ? err.message : String(err));
      return;
    }
    if (messages.length === 0) return;
    void (async () => {
      for (const msg of messages) {
        await this.publish(msg);
      }
    })().catch((err) => {
      console.error(`[a2ui-adapter] ${what} publish failed`, err instanceof Error ? err.message : String(err));
    });
  }

  onRunStarted(): void {
    for (const msg of this.surfaceLifecycle([{
      version: A2UI_ENVELOPE_VERSION,
      createSurface: {
        surfaceId: this.runId,
        catalogId: A2UI_DEFAULT_CATALOG_ID,
        sendDataModel: true,
      },
    }])) {
      void this.publish(msg).catch(() => {});
    }
  }

  onRunFinished(_status: "completed" | "failed" | "stopped", _error?: string): void {
    for (const msg of this.surfaceLifecycle([{
      version: A2UI_ENVELOPE_VERSION,
      deleteSurface: { surfaceId: this.runId },
    }])) {
      void this.publish(msg).catch(() => {});
    }
  }

  onStateSnapshot(snapshot: unknown): void {
    if (!snapshot || typeof snapshot !== "object") return;
    const messages = translateHintToA2UiMessages(this.runId, snapshot);
    for (const msg of messages) {
      void this.publish(msg).catch(() => {});
    }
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
  ): void {
    // The translators emit `createSurface` on every invocation. When this
    // adapter is asked to emit for the same (runId, reviewTaskId) pair again
    // (resume paths, retries), surfaceLifecycle leaves out the second
    // `createSurface` (spec 1.0 refuses it) and the updates go to the surface
    // the stream already created. onResume deletes the step's surface.
    const surfaceId = a2uiGateSurfaceId(this.runId, reviewTaskId);

    // cinatra#5666: a step that declares a choice gets the choice surface over
    // the rows carried with the choice, published in order. For a declaration
    // the compiler accepted, every rows value gives one of the picker, empty or
    // error surfaces (translateChoiceStepToA2Ui); a step without a choice goes
    // on below. A surface with a frame above the byte bound (cinatra#5680) is
    // refused whole, and the step shows its error surface (a failed read).
    if (choice) {
      this.publishInOrder(() => buildA2UiChoiceSurface(surfaceId, choice).surface, "choice surface");
      return;
    }

    // ---------------------------------------------------------------------------
    // Presentation-first dispatch.
    // When the pause carries a drawing hint, use the generic
    // translateHintToA2UiMessages and skip the per-xRenderer injected mid-run
    // translator entirely. The hint is read from the pause's own road, its
    // schema under GATE_DRAWING_HINT (cinatra#5951), never from `values`: those
    // carry the run's inputs and a step's data, keys an agent's author named.
    // Fallback to the injected resolver when the hint is absent or malformed
    // (defensive: null/non-object/array/object-without-type all fall through).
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
    const presentation = readGateDrawingHint(schema);
    if (presentation !== null) {
      // createSurface first, then the two translator messages, each awaited
      // before the next (publishInOrder); fire-and-forget at the onInterrupt
      // boundary.
      this.publishInOrder(() => [
        {
          version: A2UI_ENVELOPE_VERSION,
          createSurface: {
            surfaceId,
            catalogId: A2UI_DEFAULT_CATALOG_ID,
            sendDataModel: true,
          },
        },
        ...translateHintToA2UiMessages(surfaceId, presentation),
      ], "presentation-hint");
      return;
    }

    // Mid-run xRenderers dispatch through the INJECTED resolver (built from
    // the manifest-declared bindings by the host caller).
    const midRunTranslator = this.resolveMidRunTranslator?.(xRenderer);
    if (midRunTranslator) {
      const messages = midRunTranslator(surfaceId, schema, values, reviewTaskId);
      for (const msg of this.surfaceLifecycle(messages)) {
        void this.publish(msg).catch(() => {});
      }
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
      this.publishInOrder(() => form, "form surface");
      return;
    }

    // Setup-phase renderer — intentionally separate from mid-run dispatch.
    // grouped-setup-form fires before the LangGraph run starts (TS execution layer),
    // while mid-run translator bindings handle mid-run gates from LangGraph interrupts.
    // Keeping them separate preserves the setup/mid-run distinction at the dispatch site.
    if (xRenderer !== GROUPED_SETUP_FORM_RENDERER_ID) return;

    const messages = translateSetupGroupToA2UiMessages(
      surfaceId,
      schema,
      values,
      reviewTaskId,
    );
    for (const msg of this.surfaceLifecycle(messages)) {
      void this.publish(msg).catch(() => {});
    }
  }

  /**
   * The paused step was resumed: its surfaces are done. Spec 1.0
   * (deleteSurface) removes a surface the stream created; every surface of a
   * step this stream created and has not deleted (all but the run's own
   * surface) gets one. A resume with no such surface publishes nothing.
   */
  onResume(): void {
    const steps = [...this.createdSurfaces].filter((id) => id !== this.runId);
    this.publishInOrder(
      () => steps.map((surfaceId) => ({ version: A2UI_ENVELOPE_VERSION, deleteSurface: { surfaceId } })),
      "step surface delete",
    );
  }
}

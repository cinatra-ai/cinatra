// @vitest-environment jsdom
// A STEP THAT NAMES A CUSTOM COMPONENT IS DRAWN IN THE CHAT RUN CARD
// (cinatra#5649): the general A2UI renderer draws the component's surface the
// step compiled to, and the step answers with the payload the generic schema
// form sends for the same value. The product declares no custom component, so
// the renderer is handed a made-up catalogue and a made-up drawing through its
// own parameters. Made-up steps only.
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateComponentStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/surface-reader";

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload, formGateAnswerProblem } from "../hitl-gate-submit";

const madeUp = vi.hoisted(() => ({ catalogue: null as unknown, drawers: null as unknown }));

vi.mock("../a2ui-surface-renderer", async (orig) => {
  const actual = await orig<typeof import("../a2ui-surface-renderer")>();
  const { z } = await import("zod");
  const reader = await import("@cinatra-ai/agent-ui-protocol/surface-reader");
  madeUp.catalogue = Object.freeze({
    ...reader.A2UI_SURFACE_CATALOGUE,
    custom: Object.freeze({
      ZorbelPick: {
        properties: z.strictObject({
          heading: z.string().max(80),
          plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
        }),
        value: z.string().max(40),
        empty: "",
      },
    }),
  });
  // The made-up drawing: the heading, and one button per row it was given.
  const ZorbelPick = ({ props, value, onValueChange, disabled, elementId }: import("../a2ui-surface-renderer").A2UiCustomDrawingProps) => (
    <div id={elementId} role="group" aria-label={String(props.heading)}>
      {(props.plinths as { id: string; title: string }[]).map((row) => (
        <button key={row.id} type="button" disabled={disabled} aria-pressed={value === row.id} onClick={() => onValueChange(row.id)}>
          {row.title}
        </button>
      ))}
    </div>
  );
  madeUp.drawers = Object.freeze({ ZorbelPick });
  return {
    ...actual,
    A2UiSurfaceRenderer: (props: import("../a2ui-surface-renderer").A2UiSurfaceRendererProps) => (
      <actual.A2UiSurfaceRenderer
        {...props}
        catalogue={madeUp.catalogue as import("@cinatra-ai/agent-ui-protocol/surface-reader").A2UiSurfaceCatalogue}
        customDrawers={madeUp.drawers as Readonly<Record<string, import("../a2ui-surface-renderer").A2UiCustomDrawing>>}
      />
    ),
  };
});
vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => <div>{placeholder}</div>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

const gateSend = vi.hoisted(() => ({ approveReviewTask: vi.fn(async (..._args: unknown[]) => ({ ok: true })) }));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: (...args: unknown[]) => gateSend.approveReviewTask(...args),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-5649" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
  getRuntimeFieldRendererBindingsAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

const stream = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => stream.current,
}));

const RUN = "run-5649";
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth", maxLength: 40 } }, required: ["plinth"] };
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };

async function framesFor(reviewTaskId: string): Promise<unknown[]> {
  await import("../a2ui-surface-renderer");
  const messages = translateComponentStepToA2Ui(`${RUN}:hitl:${reviewTaskId}`, DECLARATION, ONE_TEXT, madeUp.catalogue as never);
  expect(messages).not.toBeNull();
  return messages!.map((m) => readA2UiFrame(m, RUN));
}

function gateStream(args: { reviewTaskId: string; frames: unknown }) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: {
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: ONE_TEXT,
      values: { stepNumber: 2 },
      reviewTaskId: args.reviewTaskId,
    },
    a2uiSurfaces: { [`${RUN}:hitl:${args.reviewTaskId}`]: args.frames },
  };
}

const surfaceRegion = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");

async function mountPanel() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  render(<AgenticRunPanel runId={RUN} initialStatus="pending_approval" initialError={null} initialMessages={[]} agUiEnabled={true} />);
}

beforeEach(() => {
  ensureDefaultFieldRenderersRegistered();
  stream.current = null;
});

afterEach(() => {
  cleanup();
  stream.current = null;
  vi.clearAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the chat run card draws the surface of a step that names a custom component", () => {
  it("mounts the component's surface and answers with the schema form's payload for the picked value, which the server's check accepts", async () => {
    // red-first-expect: expected null to be truthy
    stream.current = gateStream({ reviewTaskId: "wayflow-component-1", frames: await framesFor("wayflow-component-1") });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelector('[data-a2ui-surface="drawn"]') ?? null).toBeTruthy());
    expect(screen.getByRole("group", { name: "Pick a plinth" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Slate plinth" }));
    const send = Array.from(surfaceRegion()!.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Continue")!;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("wayflow-component-1");
    expect(payload).toEqual(buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: { plinth: "p-2" }, now: payload.approvedAt as string }));
    expect(formGateAnswerProblem(ONE_TEXT, payload)).toBeNull();
  });
});

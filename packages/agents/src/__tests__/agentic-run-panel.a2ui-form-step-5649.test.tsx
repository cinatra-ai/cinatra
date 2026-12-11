// @vitest-environment jsdom
// A PLAIN INPUT STEP'S FORM SURFACE IS DRAWN IN THE CHAT RUN CARD (cinatra#5649):
// the general A2UI renderer draws the form the step's schema compiled to, holds
// its Continue until the required values are given, and the step answers with
// the payload the generic schema form sends for the same input. A step whose
// schema takes no form surface keeps the generic form. Made-up steps only.
//
// red-first-expect: expected undefined to be truthy
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";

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
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", description: "The name on the plinth." },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
  },
  required: ["zorbel"],
};

// Loaded inside the tests so that this file still loads where the compiler
// does not exist yet; each test then fails by its assertion.
async function framesFor(reviewTaskId: string, schema: unknown): Promise<unknown[] | null> {
  const modulePath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const t = (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Translator>;
  const messages = t.translateFormStepToA2Ui?.(`${RUN}:hitl:${reviewTaskId}`, schema) ?? null;
  return messages === null ? null : messages.map((m) => readA2UiFrame(m, RUN));
}

function gateStream(args: { reviewTaskId: string; schema: unknown; frames: unknown }) {
  return {
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    streamedText: "",
    dataPartFrames: [],
    interruptContext: {
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: args.schema,
      values: { stepNumber: 2 },
      reviewTaskId: args.reviewTaskId,
    },
    a2uiSurfaces: args.frames === null ? {} : { [`${RUN}:hitl:${args.reviewTaskId}`]: args.frames },
  };
}

const surfaceRegion = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const surfaceButton = (): HTMLButtonElement => {
  const button = Array.from(surfaceRegion()?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent === "Continue");
  if (!button) throw new Error("no Continue on the surface");
  return button;
};
const inputLabelled = (label: string): HTMLInputElement => {
  const node = Array.from(surfaceRegion()!.querySelectorAll("label")).find((l) => (l.textContent ?? "").startsWith(label))!;
  return document.getElementById(node.htmlFor) as HTMLInputElement;
};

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

describe("the chat run card draws a plain input step's form surface", () => {
  it("draws each field with its label and helper, holds Continue until the required value is given, and answers as the schema form", async () => {
    stream.current = gateStream({ reviewTaskId: "wayflow-form-1", schema: SCHEMA, frames: await framesFor("wayflow-form-1", SCHEMA) });
    await mountPanel();
    await waitFor(() => expect(surfaceRegion()?.querySelector('[data-a2ui-surface="drawn"]')).toBeTruthy());
    const region = surfaceRegion()!;
    expect(region.textContent).toContain("Zorbel name");
    expect(region.textContent).toContain("The name on the plinth.");
    expect(region.textContent).toContain("Quill count");
    expect(region.querySelectorAll('[role="checkbox"]').length).toBe(1);
    expect(surfaceButton().disabled).toBe(true);
    fireEvent.change(inputLabelled("Zorbel name"), { target: { value: "plinth" } });
    fireEvent.change(inputLabelled("Quill count"), { target: { value: "12" } });
    await waitFor(() => expect(region.textContent).toContain("Enter a number from 1 to 9."));
    expect(surfaceButton().disabled).toBe(true);
    fireEvent.change(inputLabelled("Quill count"), { target: { value: "3" } });
    await waitFor(() => expect(surfaceButton().disabled).toBe(false));
    fireEvent.click(surfaceButton());
    await waitFor(() => expect(gateSend.approveReviewTask).toHaveBeenCalledTimes(1));
    const [reviewTaskId, payload] = gateSend.approveReviewTask.mock.calls[0]! as [string, Record<string, unknown>];
    expect(reviewTaskId).toBe("wayflow-form-1");
    const schemaForm = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", count: 3, keep: false }, now: payload.approvedAt as string });
    expect(payload).toEqual(schemaForm);
  });

  it("a step whose schema takes no form surface keeps the generic schema form", async () => {
    const schema = { type: "object", properties: { when: { type: "string", format: "date", title: "Plinth day" } }, required: ["when"] };
    stream.current = gateStream({ reviewTaskId: "wayflow-form-2", schema, frames: await framesFor("wayflow-form-2", schema) });
    await mountPanel();
    await waitFor(() => expect(document.body.textContent).toContain("Plinth day"));
    expect(surfaceRegion()).toBeNull();
  });
});

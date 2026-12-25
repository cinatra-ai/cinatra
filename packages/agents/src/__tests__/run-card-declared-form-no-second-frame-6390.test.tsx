// @vitest-environment jsdom
// THE RUN CARD DRAWS A STEP'S DECLARED FIELDS WITHOUT A SECOND OUTER BOX
// (cinatra#6390). The lifecycle cards spec, §V.1: the chat thread and the site
// widget draw the card in its own frame (surface and hairline around the
// fields); the run card and the review page's gate region "place those same
// fields in their own detail region without a second outer box". So on a page
// host nothing between the host and the fields draws a box, and the chat card
// keeps its frame exactly as it was. Made-up steps only.
import React from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type { LifecycleCardHost } from "@cinatra-ai/agent-ui-protocol/renderable-views";

const screenStateMock = vi.fn();
vi.mock("../agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: (input: { runId: string }) => screenStateMock(input),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
}));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { AgentHitlScreenCard, GateSurfaceMount } from "../agent-hitl-screen-card";
import { Input } from "@/components/ui/input";

const RUN_ID = "run-6390-frame";
const CARD = '[data-conformance-id="agent-hitl-screen-card"]';
const FIELDS_REGION = '[data-conformance-id="hitl-screen-fields"]';

/** The classes that draw a box: a hairline, a panel surface, a card radius, a muted ground. */
const FRAME_CLASSES = ["soft-panel", "rounded-panel", "rounded-card", "border", "bg-surface-muted"];

const ASKING = {
  state: "asking" as const,
  runId: RUN_ID,
  screenRef: "hitl-screen-ref-6390",
  gate: {
    reviewTaskId: "task-6390",
    xRenderer: "cinatra.schema-field:output",
    inputSchema: { type: "object", properties: { listName: { type: "string" } } },
    currentValues: {},
    fieldName: undefined,
  },
};

const classesOf = (el: Element) => el.className.split(/\s+/).filter(Boolean);
const frameClassesOf = (el: Element) => classesOf(el).filter((c) => FRAME_CLASSES.includes(c));

/** Every element from `from` up to (and including) `to`, so a box anywhere between them is seen. */
function chain(from: HTMLElement, to: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  let node: HTMLElement | null = from;
  while (node) {
    out.push(node);
    if (node === to) return out;
    node = node.parentElement;
  }
  throw new Error("the fields region is not inside the card");
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  fieldRendererRegistry.clear();
  fieldRendererRegistry.register({
    id: "@cinatra-ai/test:made-up-field-6390",
    priority: 90,
    condition: (_f, _s, ctx) => ctx.xRenderer === ASKING.gate.xRenderer,
    renderer: () => (
      <div className="flex flex-col gap-2">
        <label htmlFor="field-list-name">List name</label>
        <Input id="field-list-name" />
      </div>
    ),
    credentialSafe: true,
  });
  screenStateMock.mockImplementation(async () => ASKING);
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(ASKING), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(() => {
  fieldRendererRegistry.clear();
  globalThis.fetch = originalFetch;
  cleanup();
  vi.clearAllMocks();
});

async function mountCardOn(host: LifecycleCardHost): Promise<{ card: HTMLElement; region: HTMLElement }> {
  // The site widget reads with its own bearer and frame, as it does in the product.
  const auth =
    host === "site_widget"
      ? { headers: () => ({ Authorization: "Bearer made-up" }), credentials: "omit" as const }
      : undefined;
  const frame = host === "site_widget" ? { assistant: "a", instanceId: "i" } : undefined;
  const mounted = render(
    <LifecycleCardSurfaceProvider host={host} auth={auth} frame={frame}>
      <AgentHitlScreenCard runId={RUN_ID} wireRef="task-6390" />
    </LifecycleCardSurfaceProvider>,
  );
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
  return waitFor(() => {
    const card = mounted.container.querySelector<HTMLElement>(CARD);
    const region = card?.querySelector<HTMLElement>(FIELDS_REGION);
    if (!card || !region) throw new Error(`no card with fields on ${host}`);
    return { card, region };
  });
}

describe("§V.1 — the run card's declared fields sit in its detail region with no second outer box", () => {
  it.each(["run_card", "page_gate_region"] as LifecycleCardHost[])(
    "%s: nothing from the card root down to the fields draws a box",
    async (host) => {
      const { card, region } = await mountCardOn(host);
      for (const el of chain(region, card)) {
        expect(frameClassesOf(el), `a box on ${el.getAttribute("data-conformance-id") ?? el.tagName}`).toEqual([]);
      }
    },
  );

  it("the step's surface, drawn in the run card's field region, draws no box around the fields", () => {
    const frames = translateChoiceGateToA2Ui({
      surfaceId: `${RUN_ID}:hitl:step-6390`,
      question: "Which list?",
      rows: [
        { id: "row-a", title: "Made-up list one" },
        { id: "row-b", title: "Made-up list two" },
      ],
      selection: "one",
      minSelected: 1,
      emptyText: "Nothing to pick yet.",
      read: "ok",
      submitAction: { name: "submit", label: "Continue" },
    }).map((m) => readA2UiFrame(m, RUN_ID));
    const view = render(
      <GateSurfaceMount
        surface={{ kind: "choice", frames }}
        gate={{ reviewTaskId: "step-6390", xRenderer: "made-up:list-picker", fieldName: null }}
        submitting={false}
        onSend={vi.fn()}
      />,
    );
    const region = view.container.querySelector<HTMLElement>(FIELDS_REGION);
    expect(region).not.toBeNull();
    expect(frameClassesOf(region!)).toEqual([]);
  });
});

describe("§V.1 — the chat thread and the site widget keep the card's own frame", () => {
  it.each(["chat_thread", "site_widget"] as LifecycleCardHost[])(
    "%s: the card root carries the hairline and the card radius",
    async (host) => {
      const { card, region } = await mountCardOn(host);
      expect(classesOf(card)).toEqual(expect.arrayContaining(["border", "border-line", "rounded-card"]));
      expect(frameClassesOf(region)).toEqual([]);
    },
  );
});

// @vitest-environment jsdom
// All hosts use shared fields. The host determines who draws Continue.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import type { LifecycleCardHost } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import * as protocol from "@cinatra-ai/agent-ui-protocol";

// The pause's own road for a drawing hint (cinatra#5951); read off the module so
// the file loads where the export does not exist yet.
const GATE_DRAWING_HINT = (protocol as Record<string, unknown>).GATE_DRAWING_HINT as string;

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

import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { AgentHitlScreenCard, hitlGateKey } from "../agent-hitl-screen-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { approveReviewTask } from "../hitl-actions";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const GLOBAL_STYLESHEET = join(REPO_ROOT, "src", "app", "globals.css");

const RUN_ID = "run-2930";
const FIELDS_REGION = '[data-conformance-id="hitl-screen-fields"]';
const CONTINUE = '[data-action="submit-hitl-screen"]';

/** A MID-RUN gate — the shape that draws the card's own Continue. */
const ASKING = {
  state: "asking" as const,
  runId: RUN_ID,
  screenRef: "hitl-screen-ref-2930",
  gate: {
    reviewTaskId: "task-2930",
    xRenderer: "@cinatra-test/output-agent:review",
    inputSchema: { type: "object", properties: { idea: { type: "string" } } },
    currentValues: {},
    fieldName: undefined,
  },
};

/**
 * The mid-run gate's DECLARATION (cinatra#5444): its binding declares an A2UI
 * mid-run translator, which is what makes it an output step. The id carries no
 * `:output` suffix on purpose; the suffix no longer decides. Registered after
 * every registry clear, beside the entry that draws the gate.
 */
function declareAskingOutputStep(): void {
  fieldRendererRegistry.register({
    id: ASKING.gate.xRenderer,
    priority: 0,
    condition: () => false,
    renderer: () => null,
    a2uiTranslator: "drafts-output",
  });
}

/** A SETUP-LOOP gate on the shipped fallback — the exact pairing the graded
 *  pictures caught: the `idea` field, drawn by the component this slice does not
 *  own, inside the card's fields region. */
const SHIPPED_GATE = {
  state: "asking" as const,
  runId: RUN_ID,
  screenRef: null,
  gate: {
    reviewTaskId: "setup-run-2930",
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    inputSchema: { type: "string", title: "Idea" },
    currentValues: {},
    fieldName: "idea",
  },
};

/** The two hosts a chat box sits under, and the two with none. */
const SUBORDINATE_HOSTS: LifecycleCardHost[] = ["chat_thread", "site_widget"];
const PRIMARY_HOSTS: LifecycleCardHost[] = ["run_card", "page_gate_region"];

/**
 * A renderer shaped like the one the graded pictures caught — a labelled text
 * field that draws its own box. It is registered as `credentialSafe` so the
 * widget arm measures the TREATMENT rather than the containment rule, which is
 * pinned in the card's own suite.
 */
function registerFieldFixture(): void {
  fieldRendererRegistry.clear();
  declareAskingOutputStep();
  fieldRendererRegistry.register({
    id: "@cinatra-ai/test:boxed-field",
    priority: 90,
    condition: (_f, _s, ctx) => ctx.xRenderer === ASKING.gate.xRenderer,
    renderer: () => (
      <div className="flex flex-col gap-2">
        <label htmlFor="field-idea">Idea (optional)</label>
        <Textarea
          id="field-idea"
          className="rounded-control border border-line bg-surface-strong"
        />
      </div>
    ),
    credentialSafe: true,
  });
}

const WIDGET_AUTH = {
  headers: () => ({ Authorization: "Bearer cwu_site" }),
  credentials: "omit" as const,
};

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  registerFieldFixture();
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

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

function mountOn(host: LifecycleCardHost) {
  const auth = host === "site_widget" ? WIDGET_AUTH : undefined;
  const frame = host === "site_widget" ? { assistant: "a", instanceId: "i" } : undefined;
  return render(
    <LifecycleCardSurfaceProvider host={host} auth={auth} frame={frame}>
      <AgentHitlScreenCard runId={RUN_ID} wireRef="task-2930" />
    </LifecycleCardSurfaceProvider>,
  );
}

async function fieldsRegionOn(host: LifecycleCardHost): Promise<HTMLElement> {
  const mounted = mountOn(host);
  await settle();
  return waitFor(() => {
    const found = mounted.container.querySelector<HTMLElement>(FIELDS_REGION);
    if (!found) throw new Error(`no fields region on ${host}`);
    return found;
  });
}

const classesOf = (el: Element) => el.className.split(/\s+/).filter(Boolean);

// ---------------------------------------------------------------------------
// 1. A CONVERSATION HOST — the field is subordinate to the chat box
// ---------------------------------------------------------------------------

describe("§I — inside a conversation the card's fields are subordinate", () => {
  it.each(SUBORDINATE_HOSTS)("%s: the region says which side of the rule it is on", async (host) => {
    const region = await fieldsRegionOn(host);
    expect(region.getAttribute("data-field-presentation")).toBe("subordinate");
  });

  it.each(SUBORDINATE_HOSTS)("%s: no box of its own and no fill", async (host) => {
    const region = await fieldsRegionOn(host);
    const classes = classesOf(region);
    expect(classes, "the region's own box").not.toContain("soft-panel");
    expect(classes, "the region's own radius").not.toContain("rounded-panel");
    expect(classes, "the region's own fill").not.toContain("bg-surface-muted");
    expect(classes, "the region's own inset").not.toContain("p-4");
    expect(classes, "the §I subordinate scope").toContain("lifecycle-fields-subordinate");
  });

  it.each(SUBORDINATE_HOSTS)("%s: the card adds no send affordance to the region", async (host) => {
    const region = await fieldsRegionOn(host);
    expect(region.querySelector("button"), "a send affordance the CARD drew").toBeNull();
    expect(region.querySelector(CONTINUE), "the Continue is not in the region").toBeNull();
  });

  it.each(SUBORDINATE_HOSTS)("%s: the card's own Continue still stands, outside it", async (host) => {
    const mounted = mountOn(host);
    await settle();
    const card = await waitFor(() => {
      const found = mounted.container.querySelector<HTMLElement>(
        '[data-lifecycle-card="agent_hitl_screen"]',
      );
      if (!found) throw new Error(`no card on ${host}`);
      return found;
    });
    expect(card.querySelectorAll(CONTINUE), "the card's control").toHaveLength(1);
    expect(card.querySelectorAll(FIELDS_REGION), "one fields region").toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. A PAGE HOST — there is no chat box, so the field IS the primary input
// ---------------------------------------------------------------------------

describe("§I — with no chat box to be subordinate to, the field takes the primary treatment", () => {
  it.each(PRIMARY_HOSTS)("%s: the region says primary and draws no second outer box (§V.1)", async (host) => {
    const region = await fieldsRegionOn(host);
    expect(region.getAttribute("data-field-presentation")).toBe("primary");
    const classes = classesOf(region);
    expect(classes, "no box of its own").not.toContain("soft-panel");
    expect(classes, "no radius of its own").not.toContain("rounded-panel");
    expect(classes, "no ground of its own").not.toContain("bg-surface-muted");
    expect(classes, "no inset of its own").not.toContain("p-4");
    expect(classes, "the subordinate scope must NOT reach a page host").not.toContain(
      "lifecycle-fields-subordinate",
    );
  });
});

describe("§V.1 — conversation fields keep shared component styles", () => {
  const scope = ".lifecycle-fields-subordinate";
  const send = `${scope}[data-send-affordance="card"]`;
  const css = readFileSync(GLOBAL_STYLESHEET, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = css
    .split("}")
    .filter((block) => block.includes(scope))
    .flatMap((block) => {
      const [selectors, body] = block.split("{");
      const declarations = body!.split(";").map((s) => s.trim()).filter(Boolean).sort();
      return selectors!.split(",").map((s) => ({
        selector: s.trim().replace(/\s+/g, " "),
        declarations,
      }));
    });

  it("adds no box, fill or inset to the region", () => {
    expect(rules).toContainEqual({
      selector: scope,
      declarations: [
        "background: transparent",
        "border-radius: 0",
        "border: 0",
        "box-shadow: none",
        "padding: 0",
      ],
    });
  });

  it("hides only submit controls when the card owns Continue", () => {
    for (const tag of ["button", "input"]) {
      expect(rules).toContainEqual({
        selector: `${send} ${tag}[type="submit"]`,
        declarations: ["display: none !important"],
      });
    }
  });

  // red-first-expect: only the conversation region and submit rules remain
  it("adds no rules for fields, labels, focus rings or disabled states", () => {
    expect(rules.map((rule) => rule.selector), "only the conversation region and submit rules remain").toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 4. THE SHIPPED RENDERER, MOUNTED
// ---------------------------------------------------------------------------
//
// The arms above measure the card's own chrome through a fixture. This one
// mounts the SHIPPED fallback — the component the graded pictures caught, the
// same entry `register-default-renderers.ts` registers for
// `schema-field-fallback` — so the scope is proven against a renderer this
// slice does not own.

describe("§I — the shipped fallback renderer, drawn inside the region", () => {
  function registerShippedFallback(): void {
    fieldRendererRegistry.clear();
    declareAskingOutputStep();
    fieldRendererRegistry.register({
      id: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      priority: 1,
      condition: (_f, _s, ctx) => ctx.xRenderer === SHIPPED_GATE.gate.xRenderer,
      renderer: SchemaOnlyFloorRenderer,
      credentialSafe: true,
      // The SHIPPED entry's own declaration (cinatra#3532): the floor draws its
      // own Continue, so a page host leaves the send to it — which is what the
      // run_card case below is about. Mirrored here because this stand-in has
      // to register what `ensureDefaultFieldRenderersRegistered` registers.
      drawsOwnSubmit: true,
    });
  }

  it("draws the field inside the conversation region", async () => {
    registerShippedFallback();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const region = await fieldsRegionOn("chat_thread");
    expect(region.className).toContain("lifecycle-fields-subordinate");
    const field = region.querySelector("textarea, input, [data-slot='input-group']");
    expect(field, "the shipped renderer's own field").not.toBeNull();
    expect(
      field!.closest(".lifecycle-fields-subordinate"),
      "the field is inside the scope",
    ).toBe(region);
  });

  it("draws no send inside the conversation region", async () => {
    registerShippedFallback();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const region = await fieldsRegionOn("chat_thread");
    expect(region.querySelector("button"), "any send inside the field").toBeNull();
    expect(region.getAttribute("data-send-affordance")).toBe("card");
  });

  it("puts the card's OWN Continue in its place, outside the region", async () => {
    registerShippedFallback();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const mounted = mountOn("chat_thread");
    await settle();
    const card = await waitFor(() => {
      const found = mounted.container.querySelector<HTMLElement>(
        '[data-lifecycle-card="agent_hitl_screen"]',
      );
      if (!found) throw new Error("no card");
      return found;
    });
    // The send MOVES rather than disappearing — taking it away without putting
    // the card's control in its place is the regression `agentic-run-panel.tsx`
    // records from the last time a surface hid it.
    expect(card.querySelectorAll(CONTINUE), "the card's own control").toHaveLength(1);
    const region = card.querySelector<HTMLElement>(FIELDS_REGION)!;
    expect(region.querySelectorAll(CONTINUE), "and NOT inside the field").toHaveLength(0);
  });

  it("run_card keeps the renderer's own Continue, and the card draws none", async () => {
    registerShippedFallback();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const mounted = mountOn("run_card");
    await settle();
    const card = await waitFor(() => {
      const found = mounted.container.querySelector<HTMLElement>(
        '[data-lifecycle-card="agent_hitl_screen"]',
      );
      if (!found) throw new Error("no card");
      return found;
    });
    const region = card.querySelector<HTMLElement>(FIELDS_REGION)!;
    // WHERE THERE IS NO CHAT BOX the field is the primary input and its own
    // control is the only way forward. Nothing here moves.
    const buttons = [...region.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent), "the renderer's own control").toContain("Continue");
    expect(region.getAttribute("data-send-affordance"), "not declared on a page host").toBeNull();
    expect(card.querySelectorAll(CONTINUE), "the card adds none").toHaveLength(0);
  });

  it("the card's Continue submits EXACTLY what the renderer's button submitted", async () => {
    registerShippedFallback();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const mounted = mountOn("chat_thread");
    await settle();
    const card = await waitFor(() => {
      const found = mounted.container.querySelector<HTMLElement>(
        '[data-lifecycle-card="agent_hitl_screen"]',
      );
      if (!found) throw new Error("no card");
      return found;
    });
    const field = card.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `${FIELDS_REGION} textarea, ${FIELDS_REGION} input`,
    )!;
    expect(field, "the shipped renderer's own field").not.toBeNull();
    await act(async () => {
      fireEvent.change(field, { target: { value: "How small teams keep research organised" } });
    });
    const continueButton = card.querySelector<HTMLButtonElement>(CONTINUE)!;
    await act(async () => {
      fireEvent.click(continueButton);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    // THE SAME CORE, THE SAME ARGUMENTS. A setup-loop answer is the value
    // wrapped under the gate's OWN field name and handed to the shipped
    // review-task approval — which is exactly what the renderer's own button
    // produced before this control existed. There is no second submit path.
    expect(approveReviewTask).toHaveBeenCalledTimes(1);
    expect(approveReviewTask).toHaveBeenCalledWith(
      "setup-run-2930",
      { idea: "How small teams keep research organised" },
      "idea",
    );
  });
});

// ---------------------------------------------------------------------------
// 5. THE MID-RUN GATE IS UNCHANGED — measured against a renderer that HAS a
//    control of its own, so the arm can actually fail if one is suppressed.
// ---------------------------------------------------------------------------

describe("§I — the mid-run gate keeps the shape it already had, on every host", () => {
  /** A mid-run renderer that draws its own control and reports the props it was
   *  given, so "unchanged" is a measurement rather than a fixture that could not
   *  have noticed. */
  function registerMidRunWithItsOwnControl(): void {
    fieldRendererRegistry.clear();
    declareAskingOutputStep();
    fieldRendererRegistry.register({
      id: "@cinatra-ai/test:mid-run-with-control",
      priority: 90,
      condition: (_f, _s, ctx) => ctx.xRenderer === ASKING.gate.xRenderer,
      renderer: ({ hideSubmit }: { hideSubmit?: boolean }) => (
        <div data-testid="mid-run-body" data-hide-submit={String(hideSubmit === true)}>
          {hideSubmit === true ? null : (
            <Button type="button" data-testid="renderer-own-control">
              Continue
            </Button>
          )}
        </div>
      ),
      credentialSafe: true,
    });
  }

  it.each([...SUBORDINATE_HOSTS, ...PRIMARY_HOSTS])(
    "%s: the renderer keeps its own control and the card keeps its own Continue",
    async (host) => {
      registerMidRunWithItsOwnControl();
      const mounted = mountOn(host);
      await settle();
      const card = await waitFor(() => {
        const found = mounted.container.querySelector<HTMLElement>(
          '[data-lifecycle-card="agent_hitl_screen"]',
        );
        if (!found) throw new Error(`no card on ${host}`);
        return found;
      });
      const region = card.querySelector<HTMLElement>(FIELDS_REGION)!;
      // NOT SUPPRESSED. The takeover is the SETUP gate's; a mid-run screen is
      // not this fix's to change, and the prop it receives says so.
      expect(
        region.querySelector('[data-testid="mid-run-body"]')?.getAttribute("data-hide-submit"),
        "the mid-run renderer is not told to hide its submit",
      ).toBe("false");
      expect(
        region.querySelector('[data-testid="renderer-own-control"]'),
        "the mid-run renderer's own control",
      ).not.toBeNull();
      expect(region.getAttribute("data-send-affordance"), "no takeover declared").toBeNull();
      expect(card.querySelectorAll(CONTINUE), "the card's own Continue, as before").toHaveLength(1);
    },
  );
});

// ---------------------------------------------------------------------------
// 5b. THE SETUP TAKEOVER, IN THE SHAPES IT HAS TO SURVIVE
// ---------------------------------------------------------------------------

describe("§I — the setup takeover only happens where the card can answer", () => {
  /** A renderer that emits on every keystroke and registers NO flush — the
   *  other half of the shared props contract, and the one whose send would be
   *  taken away with nothing put in its place if the card cleared what was
   *  already handed to it before asking again. */
  function registerKeystrokeRenderer(): void {
    fieldRendererRegistry.clear();
    declareAskingOutputStep();
    fieldRendererRegistry.register({
      id: "@cinatra-ai/test:keystroke",
      priority: 90,
      condition: (_f, _s, ctx) => ctx.xRenderer === SHIPPED_GATE.gate.xRenderer,
      renderer: ({ onChange }: { onChange: (next: unknown) => void }) => (
        <Input
          data-testid="keystroke-field"
          onChange={(e) => onChange((e.target as HTMLInputElement).value)}
        />
      ),
      credentialSafe: true,
    });
  }

  it("a renderer that emits on change and registers no flush is still answerable", async () => {
    registerKeystrokeRenderer();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const mounted = mountOn("chat_thread");
    await settle();
    const card = mounted.container.querySelector<HTMLElement>(
      '[data-lifecycle-card="agent_hitl_screen"]',
    )!;
    await act(async () => {
      fireEvent.change(card.querySelector('[data-testid="keystroke-field"]')!, {
        target: { value: "typed, never flushed" },
      });
    });
    await act(async () => {
      fireEvent.click(card.querySelector<HTMLButtonElement>(CONTINUE)!);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(approveReviewTask).toHaveBeenCalledWith(
      "setup-run-2930",
      { idea: "typed, never flushed" },
      "idea",
    );
  });

  it("two presses in one tick submit ONCE", async () => {
    registerKeystrokeRenderer();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const mounted = mountOn("chat_thread");
    await settle();
    const card = mounted.container.querySelector<HTMLElement>(
      '[data-lifecycle-card="agent_hitl_screen"]',
    )!;
    await act(async () => {
      fireEvent.change(card.querySelector('[data-testid="keystroke-field"]')!, {
        target: { value: "answered once" },
      });
    });
    const button = card.querySelector<HTMLButtonElement>(CONTINUE)!;
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(approveReviewTask).toHaveBeenCalledTimes(1);
  });

  it("the gate identity cannot collide, so one question's answer cannot cross into another", () => {
    // The key decides whether a staged answer or a registered flush still
    // belongs to the gate on screen. A separator-joined key is not injective:
    // these two gates are different questions and used to share one key.
    const gateOf = (reviewTaskId, xRenderer, fieldName) =>
      hitlGateKey({
        reviewTaskId,
        xRenderer,
        fieldName,
        inputSchema: {},
        currentValues: {},
      } as never);
    expect(gateOf("r", "x::y", "z")).not.toBe(gateOf("r::x", "y", "z"));
    // …and a gate that names NO field is not the gate that names an empty one.
    expect(gateOf("r", "x", undefined)).not.toBe(gateOf("r", "x", ""));
  });

  it("a gate that resolves to NO renderer gets no takeover: no declaration, no card Continue", async () => {
    // Nothing to hand the card an answer through, so nothing is taken away and
    // no control is drawn that could not deliver one.
    fieldRendererRegistry.clear();
    declareAskingOutputStep();
    screenStateMock.mockImplementation(async () => SHIPPED_GATE);
    const region = await fieldsRegionOn("chat_thread");
    expect(region.getAttribute("data-send-affordance"), "no takeover").toBeNull();
    const card = region.closest('[data-lifecycle-card="agent_hitl_screen"]')!;
    expect(card.querySelectorAll(CONTINUE), "no Continue the card cannot answer with").toHaveLength(
      0,
    );
  });

  it("a PRESENTATION-HINT gate keeps its own path, untouched", async () => {
    // The hint short-circuits to the card's own dispatch renderer, which is
    // handed neither `onChange` nor a flush — so the card has no way to answer
    // and does not pretend to. A renderer IS registered and would otherwise
    // resolve, so this can only pass through the short-circuit.
    // A step during the run whose own message carries the hint, as the host
    // hands it on (cinatra#5951): the message in the values, the hint on its
    // own road in the schema. A setup question has no hint (below).
    registerKeystrokeRenderer();
    const hint = { type: "text", text: "Look at this" };
    screenStateMock.mockImplementation(async () => ({
      ...SHIPPED_GATE,
      gate: {
        ...SHIPPED_GATE.gate,
        reviewTaskId: "wayflow-task-2930",
        fieldName: undefined,
        inputSchema: { ...SHIPPED_GATE.gate.inputSchema, [GATE_DRAWING_HINT]: hint },
        currentValues: { presentation: hint },
      },
    }));
    const region = await fieldsRegionOn("chat_thread");
    expect(
      region.querySelector('[data-testid="keystroke-field"]'),
      "the hint took the dispatch path, not the registry one",
    ).toBeNull();
    expect(region.getAttribute("data-send-affordance")).toBeNull();
    const card = region.closest('[data-lifecycle-card="agent_hitl_screen"]')!;
    expect(card.querySelectorAll(CONTINUE)).toHaveLength(0);
  });

  // cinatra#5951: a question about one of the outer agent's inputs, asked after
  // an answered run input named like the hint (an object with a text `type`),
  // draws its field and is answered. The run's inputs are its current values:
  // data, not an instruction.
  it("a setup question after an answered run input named like the hint draws its field and is answered", async () => {
    registerKeystrokeRenderer();
    screenStateMock.mockImplementation(async () => ({
      ...SHIPPED_GATE,
      gate: {
        ...SHIPPED_GATE.gate,
        currentValues: { presentation: { type: "text", text: "A run input" } },
      },
    }));
    const mounted = mountOn("chat_thread");
    await settle();
    const card = mounted.container.querySelector<HTMLElement>(
      '[data-lifecycle-card="agent_hitl_screen"]',
    )!;
    expect(card.querySelector('[data-testid="keystroke-field"]'), "the question's own field").not.toBeNull();
    await act(async () => {
      fireEvent.change(card.querySelector('[data-testid="keystroke-field"]')!, {
        target: { value: "an answer" },
      });
    });
    await act(async () => {
      fireEvent.click(card.querySelector<HTMLButtonElement>(CONTINUE)!);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(approveReviewTask).toHaveBeenCalledWith("setup-run-2930", { idea: "an answer" }, "idea");
  });

  it("a step during the run whose values hold a run input named like the hint draws its own screen", async () => {
    registerKeystrokeRenderer();
    screenStateMock.mockImplementation(async () => ({
      ...SHIPPED_GATE,
      gate: {
        ...SHIPPED_GATE.gate,
        reviewTaskId: "wayflow-task-5951",
        fieldName: undefined,
        // A pause the current host wrote: the key is there, null (no hint).
        inputSchema: { ...SHIPPED_GATE.gate.inputSchema, [GATE_DRAWING_HINT]: null },
        currentValues: { presentation: { type: "text", text: "A run input" } },
      },
    }));
    const region = await fieldsRegionOn("chat_thread");
    expect(region.querySelector('[data-testid="keystroke-field"]'), "the step's own renderer").not.toBeNull();
  });

  it("an OBJECT-typed setup field travels under its own field name, unchanged", async () => {
    fieldRendererRegistry.clear();
    declareAskingOutputStep();
    fieldRendererRegistry.register({
      id: "@cinatra-ai/test:object-field",
      priority: 90,
      condition: (_f, _s, ctx) => ctx.xRenderer === SHIPPED_GATE.gate.xRenderer,
      renderer: ({ onChange }: { onChange: (next: unknown) => void }) => (
        <Button
          type="button"
          data-testid="emit-object"
          onClick={() => onChange({ title: "A title", body: "A body" })}
        >
          emit
        </Button>
      ),
      credentialSafe: true,
    });
    screenStateMock.mockImplementation(async () => ({
      ...SHIPPED_GATE,
      gate: { ...SHIPPED_GATE.gate, inputSchema: { type: "object", title: "Idea" } },
    }));
    const mounted = mountOn("chat_thread");
    await settle();
    const card = mounted.container.querySelector<HTMLElement>(
      '[data-lifecycle-card="agent_hitl_screen"]',
    )!;
    await act(async () => {
      fireEvent.click(card.querySelector('[data-testid="emit-object"]')!);
    });
    await act(async () => {
      fireEvent.click(card.querySelector<HTMLButtonElement>(CONTINUE)!);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(approveReviewTask).toHaveBeenCalledWith(
      "setup-run-2930",
      { idea: { title: "A title", body: "A body" } },
      "idea",
    );
  });
});

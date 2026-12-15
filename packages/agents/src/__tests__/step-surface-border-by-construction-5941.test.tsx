// @vitest-environment jsdom
// A SURFACE OF STEP DATA IS PUBLISHED AND DRAWN ONLY ON CORE'S RULING
// (cinatra#5941). The surface adapter and the shared mount accept only core's
// answer (`StepSurfaceAnswer`, made only by `pauseMayCarryStepSurface`), and
// every path the ruling's own path table names is tested here with core's REAL
// ruling: an agent's question publishes, a context ask, an artifact review and
// a host-inserted publish gate publish nothing, on every path. A new path in
// the table without a row here fails this file. Made-up steps only.
//
// red-first-expect: is not a function
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readA2UiFrame, readStepSurfacePause, withStepSurfacePauseFacts, type StepSurfacePauseFacts } from "@cinatra-ai/agent-ui-protocol";
import {
  translateChoiceGateToA2Ui,
  type FormStep,
  type StepSurfaceAnswer,
  type StepSurfacePath,
  type StepSurfaceRuling,
} from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { LIFECYCLE_CARD_KINDS, LIFECYCLE_MOMENTS } from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("server-only", () => ({}));
vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { A2UiAdapter, A2UI_MID_RUN_TRANSLATOR_KINDS } from "@cinatra-ai/agent-ui-protocol/server";
import * as submit from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";
import { GROUPED_SETUP_FORM_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

const RUN = "run-5941-border";
const STEP = "wayflow-task-1";
const OUTPUT_RENDERER = "@example-org/made-up-agent:output";

/** The facts the run records for an agent's own question. */
const AGENT_INPUT: StepSurfacePauseFacts = { asksForContext: false, reviewsArtifact: false, publishGate: false };
/**
 * A pause as every reader gets it: the facts written into the pause's schema
 * with the run's own writer, then read back with the one reader. Never built by hand.
 */
const recordedPause = (xRenderer: string, facts: StepSurfacePauseFacts, reviewTaskId = STEP): submit.PauseSurfaceFacts => {
  const pause = readStepSurfacePause({ schema: withStepSurfacePauseFacts({ type: "object" }, facts), reviewTaskId, xRenderer });
  expect(pause).toBeDefined();
  return pause!;
};
/** Records that are not whole: a fact missing, a fact that is no boolean, no record at all. */
const BROKEN_RECORDS: Record<string, unknown> = {
  "a record that misses a fact": { asksForContext: false, reviewsArtifact: false },
  "a record whose fact is no boolean": { asksForContext: false, reviewsArtifact: false, publishGate: "false" },
  "a record that is no object": "agent input",
};
/** The pauses core keeps for its own cards: never a surface of step data. */
const DENIED = {
  "a context ask": { asksForContext: true },
  "an artifact review": { reviewsArtifact: true },
  "a publish gate": { publishGate: true },
} as const;

const FORM: FormStep = {
  heading: null,
  description: null,
  fields: [{ name: "topic", kind: "shortText", label: "Topic", description: null, required: true, seed: null }],
};

type PathCase = {
  xRenderer: string;
  resolver?: (xRenderer: string) => (typeof A2UI_MID_RUN_TRANSLATOR_KINDS)[string] | undefined;
  reader?: () => FormStep;
  /** Calls the adapter as the run does; `recorded` is the pause's schema as the run records it. */
  fire: (adapter: A2UiAdapter, recorded: (schema: Record<string, unknown>) => Record<string, unknown>) => void;
};

// ONE ROW PER PATH OF THE RULING'S OWN TABLE. The type requires every path; the
// first test below compares the keys with the ruling's table at run time.
const PATHS: Record<StepSurfacePath, PathCase> = {
  choice: {
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    fire: (a, recorded) =>
      a.onInterrupt(recorded({}), SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, STEP, undefined, {
        declaration: { rowsFrom: "candidates", selection: "one", minSelected: 1, question: "Which one?", submitLabel: "Use it", emptyText: "None.", errorText: "Unreadable." },
        rows: [{ id: "row-a", title: "One" }],
      }),
  },
  form: {
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    reader: () => FORM,
    fire: (a, recorded) => a.onInterrupt(recorded({ type: "object" }), SCHEMA_FIELD_FALLBACK_RENDERER_ID, {}, STEP),
  },
  groupedInputs: {
    xRenderer: GROUPED_SETUP_FORM_RENDERER_ID,
    fire: (a, recorded) =>
      a.onInterrupt(recorded({ type: "object", properties: { topic: { type: "string" } }, required: ["topic"] }), GROUPED_SETUP_FORM_RENDERER_ID, {}, STEP),
  },
  presentation: {
    xRenderer: OUTPUT_RENDERER,
    fire: (a, recorded) =>
      a.onInterrupt(recorded({ type: "object" }), OUTPUT_RENDERER, { presentation: { type: "card_list", title: "Review", items: [{ title: "A", description: "B" }] } }, STEP),
  },
  midRunTranslator: {
    xRenderer: OUTPUT_RENDERER,
    resolver: (x) => (x === OUTPUT_RENDERER ? A2UI_MID_RUN_TRANSLATOR_KINDS["recipients-output"] : undefined),
    fire: (a, recorded) => a.onInterrupt(recorded({ type: "object" }), OUTPUT_RENDERER, { campaignId: "c1", recipients: [] }, STEP),
  },
};

/**
 * How many frames an adapter built with core's REAL ruling publishes for one
 * pause on one path, its facts written into its schema with the run's own
 * writer; `undefined`: a pause recorded without facts.
 */
async function publishedOn(path: StepSurfacePath, facts: StepSurfacePauseFacts | undefined): Promise<number> {
  const messages: unknown[] = [];
  const row = PATHS[path];
  const adapter = new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), row.resolver, row.reader, submit.pauseMayCarryStepSurface);
  row.fire(adapter, (schema) => (facts === undefined ? schema : withStepSurfacePauseFacts(schema, facts)));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return messages.length;
}

/** The same, for a pause whose stored record is `record` as it stands (stored JSON is read, not trusted). */
async function publishedWithStoredRecord(path: StepSurfacePath, record: unknown): Promise<number> {
  const messages: unknown[] = [];
  const row = PATHS[path];
  const adapter = new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), row.resolver, row.reader, submit.pauseMayCarryStepSurface);
  row.fire(adapter, (schema) => ({ ...schema, "x-gate-pause-facts": record }));
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return messages.length;
}

afterEach(() => cleanup());

describe("every publishing path asks core's ruling (behaviour, core's real ruling)", () => {
  it("the test table has one row for every path of the ruling's own table", () => {
    expect(Object.keys(PATHS).sort()).toEqual(Object.keys(submit.STEP_SURFACE_PATH_RULING).sort());
  });

  for (const path of Object.keys(PATHS) as StepSurfacePath[]) {
    it(`${path}: an agent's question publishes its surface`, async () => {
      expect(await publishedOn(path, AGENT_INPUT)).toBeGreaterThan(0);
    });

    for (const [name, facts] of Object.entries(DENIED)) {
      it(`${path}: ${name} publishes nothing`, async () => {
        expect(await publishedOn(path, { ...AGENT_INPUT, ...facts })).toBe(0);
      });
    }

    it(`${path}: a pause the run recorded no facts for publishes nothing`, async () => {
      expect(await publishedOn(path, undefined)).toBe(0);
    });

    for (const [name, record] of Object.entries(BROKEN_RECORDS)) {
      it(`${path}: ${name} publishes nothing`, async () => {
        expect(await publishedWithStoredRecord(path, record)).toBe(0);
      });
    }
  }

  it("the reader gives a pause only for a whole record of boolean facts", () => {
    const read = (record: unknown) => readStepSurfacePause({ schema: { type: "object", "x-gate-pause-facts": record }, reviewTaskId: STEP, xRenderer: OUTPUT_RENDERER });
    expect(read({ asksForContext: false, reviewsArtifact: true, publishGate: false })).toEqual({
      reviewTaskId: STEP,
      xRenderer: OUTPUT_RENDERER,
      asksForContext: false,
      reviewsArtifact: true,
      publishGate: false,
    });
    for (const record of Object.values(BROKEN_RECORDS)) expect(read(record)).toBeUndefined();
    expect(read(null)).toBeUndefined();
    expect(read(Object.create({ asksForContext: false, reviewsArtifact: false, publishGate: false }))).toBeUndefined();
    expect(readStepSurfacePause({ schema: { type: "object" }, reviewTaskId: STEP, xRenderer: OUTPUT_RENDERER })).toBeUndefined();
  });

  it("the run's own frames are published with core's run-frame answer", async () => {
    const messages: unknown[] = [];
    new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), undefined, undefined, submit.pauseMayCarryStepSurface).onRunStarted();
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(1);
  });
});

describe("the shared mount asks core's ruling (behaviour)", () => {
  const frames = () =>
    translateChoiceGateToA2Ui({
      surfaceId: `${RUN}:hitl:${STEP}`,
      question: "Which one?",
      rows: [{ id: "row-a", title: "One" }],
      selection: "one",
      minSelected: 1,
      emptyText: "Nothing yet.",
      read: "ok",
      submitAction: { name: "submit", label: "Continue" },
    }).map((m) => readA2UiFrame(m, RUN));
  const mount = (pause: submit.PauseSurfaceFacts) =>
    render(
      <shared.GateSurfaceMount
        surface={{ kind: "choice", frames: frames() }}
        gate={{ reviewTaskId: STEP, xRenderer: pause.xRenderer, fieldName: null }}
        pause={pause}
        submitting={false}
        onSend={vi.fn()}
      />,
    );
  const drawn = () => document.querySelector("[data-a2ui-gate-surface]") !== null;

  it("draws an agent's question", () => {
    mount(recordedPause(SCHEMA_FIELD_FALLBACK_RENDERER_ID, AGENT_INPUT));
    expect(drawn()).toBe(true);
  });

  for (const [name, facts] of Object.entries(DENIED)) {
    it(`draws nothing for ${name}`, () => {
      mount(recordedPause(SCHEMA_FIELD_FALLBACK_RENDERER_ID, { ...AGENT_INPUT, ...facts }));
      expect(drawn()).toBe(false);
    });
  }
});

describe("core's ruling", () => {
  it("rules on every lifecycle card kind and moment; only the agent input card and moment carry a surface", () => {
    expect(Object.keys(submit.STEP_SURFACE_CARD_RULING).sort()).toEqual([...LIFECYCLE_CARD_KINDS].sort());
    expect(Object.keys(submit.STEP_SURFACE_MOMENT_RULING).sort()).toEqual([...LIFECYCLE_MOMENTS].sort());
    expect(Object.entries(submit.STEP_SURFACE_CARD_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["agent_hitl_screen"]);
    expect(Object.entries(submit.STEP_SURFACE_MOMENT_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["hitl"]);
  });

  it("a setup question is the agent's own input", () => {
    expect(submit.pauseMayCarryStepSurface(recordedPause(GROUPED_SETUP_FORM_RENDERER_ID, AGENT_INPUT, `setup-${RUN}`), "groupedInputs")).toBe(true);
  });
});

// CONSTRUCTION: these lines must not compile. Each `@ts-expect-error` is itself
// a typecheck error once the brand of `StepSurfaceAnswer` is weakened, so the
// type check holds the border; the function is never called.
export function typeLevelBorder(pause: submit.PauseSurfaceFacts): void {
  // @ts-expect-error a plain boolean is not core's answer
  const forged: StepSurfaceAnswer = true;
  // @ts-expect-error an answer a path computes itself is not core's answer
  const computed: StepSurfaceAnswer = pause !== undefined;
  // @ts-expect-error a ruling that returns a plain boolean is not core's ruling
  const plainRuling: StepSurfaceRuling = Object.assign(() => true, { runFrame: true });
  // @ts-expect-error the adapter cannot be built without core's ruling
  new A2UiAdapter(RUN, RUN, async () => {}, undefined, undefined);
  // @ts-expect-error the adapter cannot be built with a ruling of plain booleans
  new A2UiAdapter(RUN, RUN, async () => {}, undefined, undefined, () => true);
  // @ts-expect-error the mount cannot be drawn without the pause's facts
  void (<shared.GateSurfaceMount surface={{ kind: "choice", frames: [] }} gate={{ reviewTaskId: STEP, xRenderer: "x" }} submitting={false} onSend={() => {}} />);
  void [forged, computed, plainRuling];
}

// The recorded facts are complete or absent, and only the reader makes them:
// these lines must not compile either. The first two hold by the facts being
// required; the third, a hand-built complete record, holds by the brand of
// `StepSurfacePause` and becomes a typecheck error once that brand is weakened.
export function typeLevelRecordedFacts(): void {
  const gate = { reviewTaskId: STEP, xRenderer: "x", fieldName: null };
  // @ts-expect-error an incomplete record is no recorded pause
  void (<shared.GateSurfaceMount surface={{ kind: "choice", frames: [] }} gate={gate} pause={{ reviewTaskId: STEP, xRenderer: "x" }} submitting={false} onSend={() => {}} />);
  // @ts-expect-error an empty object is no recorded pause
  submit.pauseMayCarryStepSurface({}, "choice");
  // @ts-expect-error a complete record built by hand is no recorded pause: only the reader makes one
  submit.pauseMayCarryStepSurface({ reviewTaskId: STEP, xRenderer: "x", asksForContext: false, reviewsArtifact: false, publishGate: false }, "choice");
}

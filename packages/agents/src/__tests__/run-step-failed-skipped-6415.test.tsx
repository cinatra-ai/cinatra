// @vitest-environment jsdom
/**
 * cinatra#6415, stage 3: the run page state "failed, skipped".
 *
 * The approved drawing (Agent run & review 0.36.0, surface
 * `run-step-failed-skipped`): a step its agent declared optional failed and the
 * run went on. The rail keeps the step as a terminal row: the step glyph in the
 * failed colour, the step title, the failed pill with the word "Skipped", one
 * plain sentence and a short error code in muted type. The row is read-only
 * history; selecting it opens its step detail, which repeats the pill, the
 * sentence and the code.
 *
 * Pinned here: the read of the run's recorded failures, the rail row's state and
 * drawing, and the step detail's repeat.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run src/__tests__/run-step-failed-skipped-6415.test.tsx
 */
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

vi.mock("../db", () => ({ db: {} }));

import { optionalStepFailureRailRows } from "../optional-step-failure-store";
import { buildRunStepRail } from "../run-step-rail";
import { RunStepRailPanel } from "../run-step-rail-panel";
import {
  OptionalStepFailureDetail,
  RunStepSelectionProvider,
  type RunStepSelectionHandle,
} from "../run-step-rail-extra-entry";
import { parseRunStepSelection, runOptionalStepFailureStepKey } from "../run-surface-rail-step";

afterEach(cleanup);

const SENTENCE = "The enrichment service did not answer, so the run went on without it.";
const CODE = "ENRICH_TIMEOUT";

// The loader's own wrapped output of a made-up flow (docker/wayflow/tests/__fixtures__), the source a run's bound
// policy holds: an outer step `read_site`, a child agent `use_child` whose flow holds the step `child_read`.
type Doc = Record<string, unknown>;
const WRAPPED = (
  JSON.parse(
    readFileSync(path.join(__dirname, "../../../../docker/wayflow/tests/__fixtures__/optional-step-wrapped-6415.json"), "utf8"),
  ) as { wrapped: Doc }
).wrapped;
const refs = (doc: Doc) => doc.$referenced_components as Record<string, Doc>;

/** The fixture with the step names a reader sees, and a second step of the key `child_read` in the OUTER flow. */
function titledDocument(): Doc {
  const doc = JSON.parse(JSON.stringify(WRAPPED)) as Doc;
  refs(doc).read_site!.name = "Read the site";
  refs(doc).use_child!.name = "Use the child agent";
  refs(refs(doc)["child-6415"]!).child_read!.name = "Read the page";
  refs(doc).child_read = { component_type: "ApiNode", id: "outer_child_read", name: "Outer step of the same key" };
  return doc;
}
const policy = { source: JSON.stringify(titledDocument()) };

describe("cinatra#6415 stage 3: the read of a run's skipped steps", () => {
  const row = (id: string, attempt: string, stepId: string, nodeId: string, kind: string, at: string) => ({
    id, executionAttemptId: attempt, stepId, nodeId, kind, errorCode: CODE, sentence: SENTENCE, createdAt: new Date(at),
  });

  it("keeps only the rows of the run's current attempt, titled by the step's name in the run's flow, in record order", () => {
    const rows = optionalStepFailureRailRows({
      currentAttemptId: "a2",
      policy,
      rows: [
        row("f3", "a2", "use_child", "child_read", "reported_failure", "2026-12-22T10:00:02Z"),
        row("f1", "a1", "read_site", "read_site", "could_not_run", "2026-12-22T09:00:00Z"),
        row("f2", "a2", "read_site", "read_site", "could_not_run", "2026-12-22T10:00:01Z"),
        row("f4", "a2", "unknown_step", "unknown_node", "could_not_run", "2026-12-22T10:00:03Z"),
      ],
    });
    expect(rows.map((r) => [r.id, r.title])).toEqual([
      ["f2", "Read the site"],
      // The step the recorder found for this node and kind: the parent's step, not the child's.
      ["f3", "Use the child agent"],
      // A step the document does not resolve keeps its name in its agent's flow.
      ["f4", "unknown_step"],
    ]);
    expect(rows[0]).toMatchObject({ sentence: SENTENCE, errorCode: CODE });
  });

  it("titles a nested step by its own flow's step, never by an outer step of the same key", () => {
    const rows = optionalStepFailureRailRows({
      currentAttemptId: "a1",
      policy,
      rows: [row("f1", "a1", "child_read", "child_read", "could_not_run", "2026-12-22T10:00:00Z")],
    });
    expect(rows.map((r) => r.title)).toEqual(["Read the page"]);
  });

  it("reads nothing for a run with no attempt", () => {
    expect(
      optionalStepFailureRailRows({
        currentAttemptId: null,
        policy,
        rows: [row("f1", "a1", "read_site", "read_site", "could_not_run", "2026-12-22T09:00:00Z")],
      }),
    ).toEqual([]);
  });
});

describe("cinatra#6415 stage 3: the rail keeps a skipped step as a terminal row", () => {
  const failure = { id: "f1", title: "Enriched contacts", sentence: SENTENCE, errorCode: CODE, createdAt: "2026-12-22T10:00:00Z" };

  it("is a skipped, terminal entry after the spine, placed by time among the trailing gates", () => {
    const rail = buildRunStepRail({
      templateSteps: [{ index: 1, stepNumber: 1, label: "Fetched Q3 cohort" }],
      submissions: [{ stepIndex: 1, answered: true }],
      gates: [
        { gateId: "g1", reviewTaskId: "t-early", status: "resolved", disposition: "approve", createdAt: "2026-12-22T09:00:00Z" },
        { gateId: "g2", reviewTaskId: "t-late", status: "pending", disposition: null, createdAt: "2026-12-22T11:00:00Z" },
      ],
      optionalStepFailures: [failure],
    });
    expect(rail.entries.map((e) => e.key)).toEqual([
      "step:1",
      "gate:t-early",
      "optionalStepFailure:f1",
      "gate:t-late",
    ]);
    const entry = rail.entries.find((e) => e.kind === "optionalStepFailure")!;
    expect(entry).toMatchObject({
      label: "Enriched contacts",
      status: "skipped",
      optionalStepFailure: { failureId: "f1", sentence: SENTENCE, errorCode: CODE },
    });
    // Terminal: never the entry the run stands on.
    expect(rail.activeOrdinal).toBe(rail.entries.find((e) => e.key === "gate:t-late")!.ordinal);
  });

  it("is never the active entry of a finished rail", () => {
    const rail = buildRunStepRail({
      templateSteps: [{ index: 1, stepNumber: 1, label: "Fetched Q3 cohort" }],
      submissions: [{ stepIndex: 1, answered: true }],
      optionalStepFailures: [failure],
    });
    expect(rail.entries.map((e) => e.key)).toEqual(["step:1", "optionalStepFailure:f1"]);
    expect(rail.activeOrdinal).toBeNull();
  });

  const drawn = (selection: RunStepSelectionHandle | null) => {
    const rail = buildRunStepRail({
      templateSteps: [{ index: 1, stepNumber: 1, label: "Fetched Q3 cohort" }],
      submissions: [{ stepIndex: 1, answered: true }],
      optionalStepFailures: [failure],
    });
    const panel = <RunStepRailPanel entries={rail.entries} activeOrdinal={rail.activeOrdinal} reviewHrefBase="/r" />;
    return render(selection ? <RunStepSelectionProvider value={selection}>{panel}</RunStepSelectionProvider> : panel);
  };

  it("draws the failed glyph, the title, the failed pill reading Skipped, the sentence and the muted mono code", () => {
    const { container } = drawn(null);
    const row = container.querySelector('[data-conformance-id="run-step-failed-skipped"]')!;
    expect(row).not.toBeNull();
    expect(row.getAttribute("data-rail-status")).toBe("skipped");
    // The glyph is the cross on the failed colour, never the passed step's tick.
    const glyph = row.querySelector('[data-slot="stepper-indicator"]')!;
    expect(glyph.className).toContain("bg-destructive");
    // The drawing's glyph ink is white (".rail .step .glyph { color: oklch(1 0 0) }"): the destructive foreground token, white in both palettes.
    expect(glyph.className.split(/\s+/)).toContain("text-destructive-foreground");
    expect(glyph.className.split(/\s+/)).not.toContain("text-background");
    expect(glyph.querySelector("svg.lucide-x")).not.toBeNull();
    // Not the open step: the title reads the rail's muted ink (".rail .step").
    const title = row.querySelector('[data-slot="stepper-title"]')!;
    expect(title.className.split(/\s+/)).toContain("text-muted-foreground");
    expect(title.className.split(/\s+/)).not.toContain("text-foreground");
    expect(row.querySelector("svg.lucide-check")).toBeNull();
    expect(row.textContent).toContain("Enriched contacts");
    const pill = row.querySelector('[data-slot="status-pill"]')!;
    expect(pill.getAttribute("data-status")).toBe("failed");
    expect(pill.textContent).toBe("Skipped");
    expect(row.querySelector("[data-rail-optional-step-sentence]")!.textContent).toBe(SENTENCE);
    const code = row.querySelector("[data-rail-optional-step-code]")!;
    expect(code.textContent).toBe(CODE);
    expect(code.className).toContain("font-mono");
    expect(code.className).toContain("text-muted-foreground");
    // Outside a frame there is no run detail: the row opens nothing.
    expect(row.querySelector("button")).toBeNull();
  });

  it("opens its own step detail inside the frame", () => {
    const select = vi.fn();
    const { container } = drawn({ selected: "detail", select });
    const button = container.querySelector('[data-conformance-id="run-step-failed-skipped"] button')!;
    expect(button).not.toBeNull();
    fireEvent.click(button);
    expect(select).toHaveBeenCalledWith(runOptionalStepFailureStepKey("f1"));
    expect(parseRunStepSelection("skipped:f1")).toBe("skipped:f1");
  });

  it("marks the row current while its step detail is open", () => {
    const { container } = drawn({ selected: "skipped:f1", select: vi.fn() });
    const button = container.querySelector('[data-conformance-id="run-step-failed-skipped"] button')!;
    expect(button.getAttribute("aria-current")).toBe("step");
    // The open step's title reads the foreground (".rail .step.active"), though the stepper counts the row as passed.
    const title = button.querySelector('[data-slot="stepper-title"]')!;
    expect(title.className.split(/\s+/)).toContain("text-foreground");
    expect(title.className.split(/\s+/)).not.toContain("text-muted-foreground");
  });
});

describe("cinatra#6415 stage 3: the step detail repeats the pill, the sentence and the code", () => {
  it("draws the title, the failed pill reading Skipped, the sentence and the code", () => {
    const { container } = render(
      <OptionalStepFailureDetail title="Enriched contacts" sentence={SENTENCE} errorCode={CODE} />,
    );
    const detail = container.querySelector("[data-run-optional-step-failure-detail]")!;
    expect(detail.textContent).toContain("Enriched contacts");
    const pill = detail.querySelector('[data-slot="status-pill"]')!;
    expect(pill.getAttribute("data-status")).toBe("failed");
    expect(pill.textContent).toBe("Skipped");
    expect(detail.querySelector("[data-run-optional-step-sentence]")!.textContent).toBe(SENTENCE);
    const code = detail.querySelector("[data-run-optional-step-code]")!;
    expect(code.textContent).toBe(CODE);
    expect(code.className).toContain("font-mono");
  });
});

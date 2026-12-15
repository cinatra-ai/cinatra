// Tests for the surface / lifecycle border check (cinatra#5941). One test runs
// the check over the real tree (the test of record: this file runs in the root
// suite); the others change that tree in memory with made-up code and expect the
// check to refuse it.
// red-first-expect: surface-lifecycle-border-gate

import { describe, expect, it } from "vitest";

import { LIFECYCLE_REL, RULING_REL, checkTree, readTree } from "../surface-lifecycle-border-gate.mjs";

const real = readTree();
const withFiles = (changes) => {
  const tree = new Map(real);
  for (const [rel, text] of Object.entries(changes)) tree.set(rel, text);
  return tree;
};
const edited = (rel, from, to) => {
  const text = real.get(rel);
  expect(text, rel).toBeDefined();
  expect(text.includes(from), `${rel} holds the text to change`).toBe(true);
  return withFiles({ [rel]: text.replace(from, to) });
};
const codes = (tree) => checkTree(tree).map((r) => r.slice(0, 2));

describe("the surface / lifecycle border on the real tree", () => {
  it("main's tree passes with nothing recorded", () => {
    expect(checkTree(real)).toEqual([]);
  });
});

describe("made-up changes the check refuses", () => {
  it("an adapter given a form reader that does not ask the function fails (R2)", () => {
    const tree = withFiles({
      "packages/agents/src/made-up-context-surface.ts": [
        'import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";',
        'import { readSchemaFieldGateForm } from "./hitl-gate-submit";',
        "export function makeContextAdapter(runId: string, publish: (m: unknown) => Promise<void>) {",
        "  return new A2UiAdapter(runId, runId, publish, undefined, readSchemaFieldGateForm);",
        "}",
      ].join("\n"),
    });
    expect(codes(tree)).toEqual(["R2"]);
  });

  it("a setup question's adapter given a form reader that asks the function passes", () => {
    const tree = withFiles({
      "packages/agents/src/made-up-setup-surface.ts": [
        'import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";',
        'import { pauseMayCarryStepSurface, readSchemaFieldGateForm } from "./hitl-gate-submit";',
        "export function makeSetupAdapter(runId: string, publish: (m: unknown) => Promise<void>) {",
        "  return new A2UiAdapter(runId, runId, publish, undefined, (form) =>",
        '    pauseMayCarryStepSurface({ reviewTaskId: form.reviewTaskId, xRenderer: "x" }) ? readSchemaFieldGateForm(form) : null,',
        "  );",
        "}",
      ].join("\n"),
    });
    expect(checkTree(tree)).toEqual([]);
  });

  it("a choice published without asking the function fails (R3), a forwarded one does not", () => {
    const tree = withFiles({
      "packages/agents/src/made-up-choice-publish.ts": [
        "export function publishReviewChoice(adapter: { onInterrupt: (...a: unknown[]) => void }, choice: unknown) {",
        "  const picked = { declaration: choice, rows: [] };",
        '  adapter.onInterrupt({}, "x", { lifecycleCardRef: "r" }, "wayflow-review", undefined, picked);',
        '  adapter.onInterrupt({}, "x", {}, "wayflow-t", undefined, choice);',
        "}",
      ].join("\n"),
    });
    expect(codes(tree)).toEqual(["R3"]);
  });

  it("a selector that admits a surface before asking the function fails (R4)", () => {
    const tree = edited(
      "packages/agents/src/agent-hitl-screen-card.tsx",
      "  if (!pauseMayCarryStepSurface({ reviewTaskId: gate.reviewTaskId, xRenderer: gate.xRenderer, asksForContext, reviewsArtifact })) return undefined;\n",
      "",
    );
    expect(codes(tree)).toEqual(["R4"]);
  });

  it("a mount that skips the selector fails (R5)", () => {
    const tree = withFiles({
      "packages/agents/src/made-up-mount.tsx": [
        'import { GateSurfaceMount } from "./agent-hitl-screen-card";',
        "export function MadeUp({ frames }: { frames: unknown }) {",
        '  return <GateSurfaceMount surface={{ kind: "choice", frames }} gate={{ reviewTaskId: "wayflow-review", xRenderer: "x" }} submitting={false} onSend={() => {}} />;',
        "}",
      ].join("\n"),
    });
    expect(codes(tree)).toEqual(["R5"]);
  });

  it("a seventh card kind without a ruling fails (R1)", () => {
    const tree = edited(LIFECYCLE_REL, '  "publish_decision",\n] as const;', '  "publish_decision",\n  "made_up_card",\n] as const;');
    const refusals = checkTree(tree);
    expect(refusals.map((r) => r.slice(0, 2))).toEqual(["R1"]);
    expect(refusals[0]).toContain('"made_up_card"');
  });

  it("a sixth moment without a ruling fails (R1)", () => {
    const tree = edited(LIFECYCLE_REL, '  "audit",\n] as const;', '  "audit",\n  "made_up_moment",\n] as const;');
    expect(codes(tree)).toEqual(["R1"]);
  });

  it("a ruling the function does not read fails (R1)", () => {
    const text = real.get(RULING_REL);
    const start = text.indexOf("export function pauseMayCarryStepSurface(");
    const guard = text.indexOf("  if (!STEP_SURFACE_MOMENT_RULING.hitl", start);
    const lineEnd = text.indexOf("\n", guard) + 1;
    const tree = withFiles({ [RULING_REL]: text.slice(0, guard) + text.slice(lineEnd) });
    expect(codes(tree)).toEqual(["R1", "R1"]);
  });
});

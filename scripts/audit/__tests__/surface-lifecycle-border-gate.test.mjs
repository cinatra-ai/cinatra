// Tests for the surface / lifecycle border check (cinatra#5941). One test runs
// the check over the real tree (the test of record: this file runs in the root
// suite); the others change that tree in memory with made-up code.
// red-first-expect: surface-lifecycle-border-gate

import { describe, expect, it } from "vitest";

import { ADAPTER_REL, CARD_REL, LIFECYCLE_REL, RULING_REL, checkTree, readTree } from "../surface-lifecycle-border-gate.mjs";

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
const madeUp = (lines) => ({ "packages/agents/src/made-up-surface-publisher.ts": lines.join("\n") });

describe("the surface / lifecycle border on the real tree", () => {
  it("main's tree passes with nothing recorded", () => {
    expect(checkTree(real)).toEqual([]);
  });
});

describe("every surface the adapter publishes passes the ruling, through one publishing function (R2)", () => {
  const EMIT_GUARD = "    if (answer !== true && answer !== RUN_FRAME) return;\n";

  it("an early return, an if, a conditional and a helper in the adapter all pass", () => {
    const text = real.get(ADAPTER_REL);
    const withHelper = text
      // An early return before a path.
      .replace("    if (choice) {\n", "    if (pause === undefined && choice === undefined && xRenderer === \"\") return;\n    if (choice) {\n")
      // A conditional answer and a helper that computes it.
      .replace('        this.ask(pause, "choice"),\n', "        this.choiceAnswer(pause),\n")
      .replace("  onResume(): void {}", "  private choiceAnswer(pause: StepSurfacePause | undefined): boolean {\n    return pause ? this.ask(pause, \"choice\") : false;\n  }\n  onResume(): void {}");
    expect(withHelper).not.toBe(text);
    expect(checkTree(withFiles({ [ADAPTER_REL]: withHelper }))).toEqual([]);
  });

  it("a second call of the publish callback anywhere in the file fails", () => {
    const tree = edited(ADAPTER_REL, "  onResume(): void {}", "  onResume(): void {\n    void this.publish({ version: A2UI_MESSAGE_VERSION, deleteSurface: { surfaceId: this.runId } }).catch(() => {});\n  }");
    expect(codes(tree)).toEqual(["R2"]);
  });

  it("the single publishing function without its test fails", () => {
    const tree = edited(ADAPTER_REL, EMIT_GUARD, "");
    expect(codes(tree)).toEqual(["R2"]);
  });

  it("a surface handed over with a literal yes fails", () => {
    const tree = edited(ADAPTER_REL, '        this.ask(pause, "choice"),\n', "        true,\n");
    expect(codes(tree)).toEqual(["R2"]);
  });

  it("a ruling that may be left out without a default that refuses fails", () => {
    const tree = edited(ADAPTER_REL, "private readonly mayCarryStepSurface: StepSurfaceRuling = refuseEveryStepSurface,", "private readonly mayCarryStepSurface?: StepSurfaceRuling,");
    expect(codes(tree)).toEqual(["R2"]);
  });
});

describe("every adapter is built with core's ruling (R3)", () => {
  it("an adapter built with another ruling fails", () => {
    const tree = withFiles(
      madeUp([
        'import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";',
        "export const make = (id: string, publish: (m: unknown) => Promise<void>) => new A2UiAdapter(id, id, publish, undefined, undefined, () => true);",
        "export const none = (id: string, publish: (m: unknown) => Promise<void>) => new A2UiAdapter(id, id, publish);",
      ]),
    );
    expect(codes(tree)).toEqual(["R3", "R3"]);
  });

  it("core's ruling under another name, through a namespace or a re-export, passes", () => {
    const tree = withFiles(
      madeUp([
        'import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";',
        'import { pauseMayCarryStepSurface as rule } from "./hitl-gate-submit";',
        'import * as gates from "./hitl-gate-submit";',
        "export const a = (id: string, publish: (m: unknown) => Promise<void>) => new A2UiAdapter(id, id, publish, undefined, undefined, rule);",
        "export const b = (id: string, publish: (m: unknown) => Promise<void>) => new A2UiAdapter(id, id, publish, undefined, undefined, gates.pauseMayCarryStepSurface);",
      ]),
    );
    expect(checkTree(tree)).toEqual([]);
  });

  it("a named form reader passes", () => {
    const tree = withFiles(
      madeUp([
        'import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";',
        'import { pauseMayCarryStepSurface, readSchemaFieldGateForm } from "./hitl-gate-submit";',
        "const reader = readSchemaFieldGateForm;",
        "export const make = (id: string, publish: (m: unknown) => Promise<void>) => new A2UiAdapter(id, id, publish, undefined, reader, pauseMayCarryStepSurface);",
      ]),
    );
    expect(checkTree(tree)).toEqual([]);
  });

  it("a forwarding helper and an early return in a caller pass: the adapter asks", () => {
    const tree = withFiles(
      madeUp([
        'import { pauseMayCarryStepSurface, type PauseSurfaceFacts } from "./hitl-gate-submit";',
        "type Adapter = { onInterrupt: (...a: unknown[]) => void };",
        "export function publishChoice(adapter: Adapter, choice: unknown, pause: PauseSurfaceFacts) {",
        "  adapter.onInterrupt({}, pause.xRenderer, {}, pause.reviewTaskId, undefined, choice, pause);",
        "}",
        "export function publishIfAllowed(adapter: Adapter, choice: unknown, facts: PauseSurfaceFacts) {",
        '  if (!pauseMayCarryStepSurface(facts, "choice")) return;',
        "  adapter.onInterrupt({}, facts.xRenderer, {}, facts.reviewTaskId, undefined, choice, facts);",
        "}",
      ]),
    );
    expect(checkTree(tree)).toEqual([]);
  });
});

describe("the mount asks the ruling itself (R4)", () => {
  it("a mount that draws without asking fails", () => {
    const tree = edited(CARD_REL, "  if (!pauseMayCarryStepSurface(pause, surface.kind)) return null;\n", "");
    expect(codes(tree)).toEqual(["R4"]);
  });

  it("a mount whose facts are optional fails", () => {
    const tree = edited(CARD_REL, "  pause: PauseSurfaceFacts;\n", "  pause?: PauseSurfaceFacts;\n");
    expect(codes(tree)).toEqual(["R4"]);
  });
});

describe("the closed sets and their ruling (R1)", () => {
  it("a seventh card kind without a ruling fails", () => {
    const tree = edited(LIFECYCLE_REL, '  "publish_decision",\n] as const;', '  "publish_decision",\n  "made_up_card",\n] as const;');
    const refusals = checkTree(tree);
    expect(refusals.map((r) => r.slice(0, 2))).toEqual(["R1"]);
    expect(refusals[0]).toContain('"made_up_card"');
  });

  it("a sixth moment without a ruling fails", () => {
    const tree = edited(LIFECYCLE_REL, '  "audit",\n] as const;', '  "audit",\n  "made_up_moment",\n] as const;');
    expect(codes(tree)).toEqual(["R1"]);
  });

  it("a ruling the function does not read fails", () => {
    const text = real.get(RULING_REL);
    const start = text.indexOf("export function pauseMayCarryStepSurface(");
    const guard = text.indexOf("  if (!STEP_SURFACE_MOMENT_RULING.hitl", start);
    const lineEnd = text.indexOf("\n", guard) + 1;
    const tree = withFiles({ [RULING_REL]: text.slice(0, guard) + text.slice(lineEnd) });
    expect(codes(tree)).toEqual(["R1", "R1"]);
  });
});

/**
 * The package entry exports no run page screen (cinatra#5649).
 *
 * `packages/agents/src/index.ts` used to re-export `OrchestratorStepperPanel`,
 * a client screen of the flow run page. Every route that imports anything from
 * the bare entry then loaded that screen, API routes included. The screen is
 * imported by its module path instead.
 *
 * This test loads the entry module itself and reads its run-time exports.
 * The removed lines exported one value, `OrchestratorStepperPanel`, and two
 * types, `StepperStep` and `OrchestratorStepperPanelProps`. Types have no
 * run-time presence: the test asserts the value, and the type check asserts the
 * two types below. Each of those two lines must be a type error today, so the
 * type check fails as soon as the entry exports that type again.
 */
import { describe, expect, it } from "vitest";

import * as entry from "../index";

// @ts-expect-error the entry exports no type `StepperStep`
export type NoStepperStep = entry.StepperStep;
// @ts-expect-error the entry exports no type `OrchestratorStepperPanelProps`
export type NoOrchestratorStepperPanelProps = entry.OrchestratorStepperPanelProps;

// red-first-expect: OrchestratorStepperPanel
describe("package entry", () => {
  it("exports no run page screen", () => {
    const removedValueExports = ["OrchestratorStepperPanel"];
    const present = Object.keys(entry).filter((name) =>
      removedValueExports.includes(name),
    );
    expect(present).toEqual([]);
  });
});

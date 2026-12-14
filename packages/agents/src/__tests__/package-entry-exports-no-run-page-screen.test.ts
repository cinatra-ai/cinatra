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
 * run-time presence, so only the value is asserted here; the type exports are
 * covered by the type check (a consumer that imported them from the entry
 * would no longer compile).
 */
import { describe, expect, it } from "vitest";

import * as entry from "../index";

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

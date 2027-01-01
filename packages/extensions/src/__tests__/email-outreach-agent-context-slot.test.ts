/**
 * Pins the contextSlots contract of the email outreach.
 *
 * The outreach takes the drafting agent's copy as it is, so the
 * `offeringContext` slot is declared on the embedded drafting flow, and the
 * outreach's root flow declares none. The `offeringCompanyWebsite` input
 * stays beside the slot.
 *
 *   pnpm --filter @cinatra-ai/extensions exec vitest run \
 *     src/__tests__/email-outreach-agent-context-slot.test.ts
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { readAgentContextSlotsFromOas } from "../agent-context-slots-reader";

const OAS_PATH = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-outreach-agent/cinatra/oas.json",
);

function loadOas(): unknown {
  return JSON.parse(readFileSync(OAS_PATH, "utf-8"));
}

/** The drafting agent's flow as the outreach embeds it. */
function loadDraftingCopy(): unknown {
  return (loadOas() as { $referenced_components: Record<string, unknown> }).$referenced_components[
    "email-drafting-subflow"
  ];
}

describe("email-outreach-agent contextSlot declaration", () => {
  it("the embedded drafting flow declares exactly one contextSlot, the root flow none", () => {
    expect(readAgentContextSlotsFromOas(loadDraftingCopy())).toHaveLength(1);
    expect(readAgentContextSlotsFromOas(loadOas())).toHaveLength(0);
  });

  it("slotId is 'offeringContext'", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.slotId).toBe("offeringContext");
  });

  it("acceptedArtifactExtensions are exactly ICP + strategy + product-portfolio", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.acceptedArtifactExtensions).toEqual([
      "@cinatra-ai/marketing-icp-artifact",
      "@cinatra-ai/marketing-strategy-artifact",
      "@cinatra-ai/product-portfolio-artifact",
    ]);
  });

  it("resolutionMode is 'accumulate' (LLM sees all matching refs narrow→broad)", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.resolutionMode).toBe("accumulate");
  });

  it("selectionMode is 'interactive' (HITL pick from candidates)", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.selectionMode).toBe("interactive");
  });

  it("minItems is 0 (slot is optional — outreach runs without context if no match)", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.minItems).toBe(0);
  });

  it("maxItems is 5 (cap on accumulate-mode refs the LLM sees)", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.maxItems).toBe(5);
  });

  it("readableOnly is true", () => {
    const [slot] = readAgentContextSlotsFromOas(loadDraftingCopy());
    expect(slot.readableOnly).toBe(true);
  });
});

describe("email-outreach-agent additive-conversion invariant", () => {
  // The slot is additive: it is declared while offeringCompanyWebsite
  // stays in the OAS as an existing input until the explicit
  // `context-agent` FlowNode is added and its contextRefs output is
  // data-flow-wired into the consuming node. This test pins the
  // additive shape so any strip-when-live change must consciously
  // update this assertion.
  it("offeringCompanyWebsite legacy references pinned to EXACT count (additive conversion)", () => {
    // Pin the EXACT occurrence count, not just ">0". Any partial strip
    // (for example, removing a DataFlowEdge but leaving one prompt
    // mention) must consciously update this assertion so we never
    // silently break production wiring. Current count is 23, derived
    // from the pinned declaration itself (21 lines; two of them carry
    // two references each: the drafting step's input mapping line
    // "offeringCompanyWebsite": "{{ offeringCompanyWebsite }}" and the
    // drafting prompt's input list line).
    //
    // The count grew from 15 (at pin ee1998d55c87) to 23 (at pin
    // c11a6dfda78d). The growth landed in ONE pack commit inside that
    // range: 82eb43988b33, the merge of email-outreach-agent#50, which
    // is additive: it adds a context_setup step ahead of the drafting
    // step, so the OAS gained a
    // start_to_context_setup_offeringCompanyWebsite DataFlowEdge
    // (name + source_output + destination_input), the context_setup
    // step's own input title and hidden-input entry, and the drafting
    // step's re-declared input title plus its mapping line; eleven
    // references were added and three relocated away, and not one
    // legacy reference was dropped. The three later pack pull requests
    // in the newly pinned range leave the count untouched at 23: #51,
    // #54, and #56 (c11a6dfda78d), which is only the newly pinned
    // tip, not the source of the additions. The guard therefore still
    // holds: the legacy references may grow when the pack adds them,
    // never shrink while the strip-when-live path is unimplemented.
    // The count grew again, from 23 to 30, with the pin at 9a44f70c
    // (cinatra#3828), where the outreach agent writes its recipient,
    // drafting and send steps as its own generic steps.
    // When that path is implemented, update this to expect(0) and
    // remove the comment block.
    const raw = readFileSync(OAS_PATH, "utf-8");
    const count = (raw.match(/offeringCompanyWebsite/g) ?? []).length;
    expect(count).toBe(30);
  });
});

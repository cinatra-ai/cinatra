/**
 * agent-context-slots-reader unit tests.
 *
 * Mirrors the produces-reader test structure: same fail-quiet posture;
 * same standalone shape; same hostile-manifest defensiveness.
 *
 *   pnpm --filter @cinatra-ai/extensions exec vitest run \
 *     src/__tests__/agent-context-slots-reader.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  readAgentContextSlotsFromOas,
  type AgentContextSlot,
} from "../agent-context-slots-reader";

// A minimal OAS-shaped object the reader walks through. Only the
// `metadata.cinatra.contextSlots` slice matters; everything else is
// just OAS noise.
function oasWithSlots(slots: unknown) {
  return {
    openapi: "3.0.0",
    info: { title: "test-agent", version: "0.1.0" },
    metadata: {
      cinatra: {
        contextSlots: slots,
      },
    },
  };
}

const VALID_SLOT: AgentContextSlot = {
  slotId: "offeringContext",
  acceptedArtifactExtensions: [
    "@example/buyer-profile-artifact",
    "@cinatra-ai/marketing-strategy-artifact",
    "@cinatra-ai/product-portfolio-artifact",
  ],
  selectionMode: "interactive",
  resolutionMode: "accumulate",
  minItems: 0,
  maxItems: 5,
  readableOnly: true,
};

describe("readAgentContextSlotsFromOas — happy path", () => {
  it("returns the declared slots from an OAS", () => {
    const slots = readAgentContextSlotsFromOas(oasWithSlots([VALID_SLOT]));
    expect(slots).toHaveLength(1);
    expect(slots[0]).toEqual(VALID_SLOT);
  });

  it("returns ALL declared slots when multiple are present", () => {
    const second: AgentContextSlot = {
      slotId: "audienceContext",
      acceptedArtifactExtensions: ["@example/buyer-profile-artifact"],
      selectionMode: "autonomous",
      resolutionMode: "override",
    };
    const slots = readAgentContextSlotsFromOas(
      oasWithSlots([VALID_SLOT, second]),
    );
    expect(slots).toHaveLength(2);
    expect(slots[0].slotId).toBe("offeringContext");
    expect(slots[1].slotId).toBe("audienceContext");
  });

  it("omits optional fields when absent", () => {
    const minimal: AgentContextSlot = {
      slotId: "x",
      acceptedArtifactExtensions: ["@example/buyer-profile-artifact"],
      selectionMode: "interactive",
      resolutionMode: "override",
    };
    const [parsed] = readAgentContextSlotsFromOas(oasWithSlots([minimal]));
    expect(parsed).toEqual(minimal);
    // No accidental introduction of optional fields as `undefined`.
    expect("minItems" in parsed).toBe(false);
    expect("maxItems" in parsed).toBe(false);
    expect("readableOnly" in parsed).toBe(false);
  });
});

describe("readAgentContextSlotsFromOas — nothing declared is [], a wrong list is refused", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["string", "no"],
    ["array", []],
  ])("returns [] for non-object oas (%s)", (_label, oas) => {
    expect(readAgentContextSlotsFromOas(oas)).toEqual([]);
  });

  it("returns [] when `metadata` is missing", () => {
    expect(readAgentContextSlotsFromOas({})).toEqual([]);
  });

  it("returns [] when `metadata.cinatra` is missing", () => {
    expect(readAgentContextSlotsFromOas({ metadata: {} })).toEqual([]);
  });

  it("returns [] when `metadata.cinatra.contextSlots` is absent", () => {
    expect(
      readAgentContextSlotsFromOas({ metadata: { cinatra: {} } }),
    ).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ["the list is an object", {}, "contextSlots must be a list"],
    ["the list is a text", "bad", "contextSlots must be a list"],
    ["a slot is no object", [VALID_SLOT, null], "context slot number 2: must be an object"],
    ["a slot has no id", [{ ...VALID_SLOT, slotId: "" }], "context slot number 1: slotId must be a text"],
    ["one of two slots is incomplete", [VALID_SLOT, { slotId: "broken" }],
      'context slot "broken": acceptedArtifactExtensions must be a list with at least one entry'],
    ["a key is misspelled", [{ ...VALID_SLOT, selecMode: "interactive" }],
      'context slot "offeringContext": has the unknown key selecMode'],
    ["minItems is above maxItems", [{ ...VALID_SLOT, minItems: 5, maxItems: 2 }],
      'context slot "offeringContext": minItems must be ≤ maxItems'],
    ["no entry is given", [{ ...VALID_SLOT, acceptedArtifactExtensions: [] }],
      'context slot "offeringContext": acceptedArtifactExtensions must be a list with at least one entry'],
    ["selectionMode is unknown", [{ ...VALID_SLOT, selectionMode: "AI-decides" }],
      'context slot "offeringContext": selectionMode must be interactive or autonomous'],
    ["resolutionMode is unknown", [{ ...VALID_SLOT, resolutionMode: "all" }],
      'context slot "offeringContext": resolutionMode must be override or accumulate'],
    ["minItems is negative", [{ ...VALID_SLOT, minItems: -1 }],
      'context slot "offeringContext": minItems must be a whole number from 0'],
    ["maxItems is 0", [{ ...VALID_SLOT, maxItems: 0 }],
      'context slot "offeringContext": maxItems must be a whole number from 1'],
    ["readableOnly is a text", [{ ...VALID_SLOT, readableOnly: "yes" }],
      'context slot "offeringContext": readableOnly must be true or false'],
    ["an entry is empty", [{ ...VALID_SLOT, acceptedArtifactExtensions: ["@example/buyer-profile-artifact", ""] }],
      'context slot "offeringContext": acceptedArtifactExtensions[1] must be a package name, or an object with artifact, mimeTypes or both'],
  ])("refuses the list and names the slot when %s", (_label, slots, message) => {
    expect(() => readAgentContextSlotsFromOas(oasWithSlots(slots as never))).toThrow(new Error(message));
  });
});

describe("readAgentContextSlotsFromOas — defensive copy semantics", () => {
  it("returns NEW slot objects (no caller-supplied reference pass-through)", () => {
    const fixture = oasWithSlots([VALID_SLOT]);
    const [first] = readAgentContextSlotsFromOas(fixture);
    expect(first).not.toBe(VALID_SLOT);
    expect(first.acceptedArtifactExtensions).not.toBe(
      VALID_SLOT.acceptedArtifactExtensions,
    );
  });
});

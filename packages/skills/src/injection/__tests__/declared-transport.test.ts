/**
 * cinatra#5112: a transport the provider's connector DECLARES is read before
 * core's provider map. Without a declaration every provider resolves exactly
 * as before, so this change alters nothing until a connector declares one.
 */
import { describe, it, expect } from "vitest";
import {
  PROVIDER_SKILL_DELIVERY_MECHANISM,
  UnknownSkillDeliveryMechanismError,
  isInlineSkillMechanism,
  resolveSkillDeliveryMechanism,
  type DeclaredSkillDeliveryTransport,
  type SkillDeliveryMechanism,
} from "..";

const TRANSPORTS: ReadonlyArray<[DeclaredSkillDeliveryTransport, SkillDeliveryMechanism]> = [
  ["hosted_shell", "tool-mount"],
  ["system_prompt_inline", "inline"],
  ["provider_container", "container"],
];

describe("resolveSkillDeliveryMechanism reads a declared transport first (cinatra#5112)", () => {
  it("without a declaration, every mapped provider resolves exactly as the map says", () => {
    for (const [provider, mechanism] of Object.entries(PROVIDER_SKILL_DELIVERY_MECHANISM)) {
      expect(resolveSkillDeliveryMechanism(provider)).toBe(mechanism);
      expect(resolveSkillDeliveryMechanism(provider, undefined)).toBe(mechanism);
      expect(isInlineSkillMechanism(provider)).toBe(mechanism === "inline");
    }
  });

  it("a declared transport wins over the map, for every mapped provider", () => {
    for (const provider of Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM)) {
      for (const [transport, mechanism] of TRANSPORTS) {
        expect(resolveSkillDeliveryMechanism(provider, transport)).toBe(mechanism);
        expect(isInlineSkillMechanism(provider, transport)).toBe(mechanism === "inline");
      }
    }
  });

  it("a provider the map does not know resolves through its declaration", () => {
    for (const [transport, mechanism] of TRANSPORTS) {
      expect(resolveSkillDeliveryMechanism("made-up-provider", transport)).toBe(mechanism);
    }
  });

  it("a provider the map does not know, with no declaration, still fails closed", () => {
    expect(() => resolveSkillDeliveryMechanism("made-up-provider")).toThrow(
      UnknownSkillDeliveryMechanismError,
    );
  });

  it("a declared value outside the transport names fails closed, never falling back to the map", () => {
    const [provider] = Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM);
    for (const bad of ["made_up_transport", "toString", "__proto__"]) {
      expect(() =>
        resolveSkillDeliveryMechanism(provider, bad as DeclaredSkillDeliveryTransport),
      ).toThrow(/unknown skill delivery transport/);
    }
  });
});

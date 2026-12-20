/**
 * cinatra#5112: a transport the provider's connector DECLARES is read before
 * core's one remaining provider entry (the container transport, kept for
 * cinatra#5117). Without a declaration a provider with no entry takes the
 * inline transport. A REFUSED declaration is never read as an absent one: it
 * fails closed.
 */
import { describe, it, expect } from "vitest";
import {
  PROVIDER_SKILL_DELIVERY_MECHANISM,
  isInlineSkillMechanism,
  resolveSkillDeliveryMechanism,
  type DeclaredSkillDeliveryTransport,
  type SkillDeliveryMechanism,
  type SkillDeliveryTransportDeclaration,
} from "..";

const TRANSPORTS: ReadonlyArray<[DeclaredSkillDeliveryTransport, SkillDeliveryMechanism]> = [
  ["hosted_shell", "tool-mount"],
  ["system_prompt_inline", "inline"],
  ["provider_container", "container"],
];

const declared = (transport: DeclaredSkillDeliveryTransport): SkillDeliveryTransportDeclaration => ({
  kind: "declared",
  transport,
});
const NONE: SkillDeliveryTransportDeclaration = { kind: "none" };
const REFUSED: SkillDeliveryTransportDeclaration = { kind: "refused", reason: "a made-up refusal" };

describe("resolveSkillDeliveryMechanism reads a declared transport first (cinatra#5112)", () => {
  it("with nothing declared, every mapped provider resolves exactly as the map says", () => {
    for (const [provider, mechanism] of Object.entries(PROVIDER_SKILL_DELIVERY_MECHANISM)) {
      expect(resolveSkillDeliveryMechanism(provider)).toBe(mechanism);
      expect(resolveSkillDeliveryMechanism(provider, NONE)).toBe(mechanism);
      expect(isInlineSkillMechanism(provider, NONE)).toBe(mechanism === "inline");
    }
  });

  it("a declared transport wins over the map, for every mapped provider", () => {
    for (const provider of Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM)) {
      for (const [transport, mechanism] of TRANSPORTS) {
        expect(resolveSkillDeliveryMechanism(provider, declared(transport))).toBe(mechanism);
        expect(isInlineSkillMechanism(provider, declared(transport))).toBe(mechanism === "inline");
      }
    }
  });

  it("a provider the map does not know resolves through its declaration", () => {
    for (const [transport, mechanism] of TRANSPORTS) {
      expect(resolveSkillDeliveryMechanism("made-up-provider", declared(transport))).toBe(mechanism);
    }
  });

  // Before cinatra#5112 step 4 such a provider threw instead of taking a transport.
  // red-first-expect: No skill-delivery mechanism is declared for provider
  it("a provider the map does not know, with nothing declared, takes the inline transport", () => {
    for (const provider of ["made-up-provider", "toString", "__proto__", "constructor"]) {
      expect(resolveSkillDeliveryMechanism(provider)).toBe("inline");
      expect(resolveSkillDeliveryMechanism(provider, NONE)).toBe("inline");
      expect(isInlineSkillMechanism(provider, NONE)).toBe(true);
    }
  });

  it("a REFUSED declaration fails closed for every mapped provider, never falling back to the map", () => {
    for (const provider of Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM)) {
      expect(() => resolveSkillDeliveryMechanism(provider, REFUSED)).toThrow(/is refused: a made-up refusal/);
      expect(() => isInlineSkillMechanism(provider, REFUSED)).toThrow(/is refused/);
    }
  });

  it("a declared value outside the transport names fails closed, never falling back to the map", () => {
    const [provider] = Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM);
    for (const bad of ["made_up_transport", "toString", "__proto__"]) {
      expect(() =>
        resolveSkillDeliveryMechanism(provider, declared(bad as DeclaredSkillDeliveryTransport)),
      ).toThrow(/is refused: it declares an unknown skill delivery transport/);
    }
  });

  it("an answer of any other kind fails closed", () => {
    const [provider] = Object.keys(PROVIDER_SKILL_DELIVERY_MECHANISM);
    const odd = { kind: "made-up-kind" } as unknown as SkillDeliveryTransportDeclaration;
    expect(() => resolveSkillDeliveryMechanism(provider, odd)).toThrow(/is refused/);
  });
});

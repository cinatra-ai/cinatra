/**
 * classifyMidRunHitl uses strict Set matching for namespaced renderer IDs.
 *
 * The mid-run HITL classifier must not use suffix matching for draft review
 * and draft confirm renderer IDs, because that would false-match any future
 * agent whose renderer ID happens to share the same suffix. Those renderer IDs
 * are matched only by strict equality against the full namespaced renderer ID.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";
import { classifyMidRunHitl } from "../orchestrator-mid-run-hitl";
import {
  ensureDefaultFieldRenderersRegistered,
  registerFieldRendererBindings,
} from "../register-default-renderers";
import { noteFieldRendererBindingKinds } from "../field-renderer-registry";

// The strict slice is registry-driven (cinatra#151 Stage 5): the flagged IDs
// come from each agent's manifest `midRunHitl: true` declaration via the
// generated bindings — register them exactly as the app shell does.
beforeAll(() => {
  ensureDefaultFieldRenderersRegistered();
});

describe("classifyMidRunHitl — strict-equality renderer IDs", () => {
  it.each([
    // The context-selector renderer needs strict-set classification so the
    // stepper buffers selections instead of firing approveReviewTask per click.
    "@cinatra-ai/context-selection-agent:context-selector",
  ])("returns true for exact renderer id %s", (id) => {
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it.each([
    "@cinatra/some-other-agent:draft-review", // namespace collision attempt
    "@cinatra/some-other-agent:draft-confirm",
    // Retired (cinatra#3650, #4150): the WordPress pack declares no field renderer any more.
    "@cinatra-ai/blog-wordpress-publish-agent:draft-confirm",
    // Retired (cinatra#4150): the LinkedIn pack declares no field renderer any more.
    "@cinatra-ai/blog-linkedin-publish-agent:draft-review",
    "@cinatra/evil-agent:fake:draft-review",
    "draft-review",
    ":draft-review",
    "@cinatra-ai/blog-linkedin-publish-agent:something-else",
  ])("returns false for non-exact renderer id %s", (id) => {
    expect(classifyMidRunHitl(id)).toBe(false);
  });

  it.each(["scrape-schema-review", "final-list-review"])(
    "an id ending in :%s is mid-run only when its binding declares it",
    (suffix) => {
      const id = `@example-org/review-agent:${suffix}`;
      expect(classifyMidRunHitl(id)).toBe(false);
      const binding = { id, kind: "context-selector", priority: 90 };
      registerFieldRendererBindings([binding]);
      expect(classifyMidRunHitl(id)).toBe(false);
      registerFieldRendererBindings([{ ...binding, midRunHitl: true }]);
      expect(classifyMidRunHitl(id)).toBe(true);
    },
  );

  // red-first-pin: list and setup endings alone do not mark a gate mid-run
  it("list and setup endings alone do not mark a gate mid-run", () => {
    expect(classifyMidRunHitl("@cinatra/whatever:list-picker")).toBe(false);
    // The setup form step is found by its declared kind, not by the id's end
    // (cinatra#5445): a made-up agent that declares it is, a look-alike is not.
    noteFieldRendererBindingKinds([{ id: "@example-org/intake-agent:intake", kind: "wayflow-setup-form" }]);
    expect(classifyMidRunHitl("@cinatra/whatever:setup-form")).toBe(false);
    expect(classifyMidRunHitl("@example-org/intake-agent:intake")).toBe(true);
  });

  it("non-HITL renderer ids return false", () => {
    expect(classifyMidRunHitl("@cinatra-ai/agent-builder:schema-field-fallback")).toBe(false);
    expect(classifyMidRunHitl("")).toBe(false);
    expect(classifyMidRunHitl("random-string")).toBe(false);
  });
});

// cinatra#5444: an email OUTPUT step is found by its declared binding (an A2UI
// mid-run translator), never by an id that ends in `:output` or `-output`.
describe("classifyMidRunHitl — output steps by their declared binding (#5444)", () => {
  beforeAll(() => {
    registerFieldRendererBindings([
      {
        id: "@example-org/review-agent:review",
        kind: "email-drafts-review",
        priority: 80,
        a2uiTranslator: "drafts-output",
      },
      { id: "@example-org/review-agent:output", kind: "email-drafts-review", priority: 80 },
      { id: "@example-org/review-agent:contacts-output", kind: "email-drafts-review", priority: 80 },
    ]);
  });

  it("a step whose id lacks the suffix but whose binding declares the translator is mid-run", () => {
    expect(classifyMidRunHitl("@example-org/review-agent:review")).toBe(true);
  });

  it("a step whose id ends in the suffix but whose binding declares nothing is not", () => {
    expect(classifyMidRunHitl("@example-org/review-agent:output")).toBe(false);
    expect(classifyMidRunHitl("@example-org/review-agent:contacts-output")).toBe(false);
    expect(classifyMidRunHitl("@example-org/unregistered-agent:output")).toBe(false);
  });

  it("every built-in binding that declares a translator keeps its mid-run classification", () => {
    const declared = GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.a2uiTranslator !== undefined);
    for (const b of declared) {
      expect(classifyMidRunHitl(b.id), b.id).toBe(true);
    }
  });
});

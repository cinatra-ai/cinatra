// @vitest-environment jsdom
/**
 * Regression coverage for local-state value synchronization in custom field
 * renderers.
 *
 * Sweep the host custom field renderers for the `useState`-only local-state bug
 * fixed in `SchemaFieldRenderer`. Add `useEffect([value])`
 * sync wherever buffered local state holds a copy of the `value` prop and the
 * parent (HITL flow) can rewrite `value` mid-edit (AI suggestions, form.reset,
 * polling).
 *
 * MIGRATION NOTE (cinatra#1625): the FollowUpCadence component moved
 * into @cinatra-ai/email-artifacts; its value-sync + poll-guard coverage moved
 * with it (email-artifacts/src/__tests__/follow-up-cadence.test.tsx). The
 * SendConfirmation SHELL likewise relocated into @cinatra-ai/email-artifacts
 * (cinatra#1961, S8 successor) — action-decoupled, it now composes the sibling
 * gmail-sender directly and renders its eager inline email `<input>` fallback when
 * gmail is disconnected; its senderEmail value-sync + poll-guard coverage moved
 * with it (email-artifacts/src/__tests__/send-confirmation.test.tsx). This host
 * suite keeps the renderers that remain host-owned: SchemaFieldRenderer, and the
 * plain form that draws an older pack's step of a kind core no longer keeps
 * (cinatra#4852).
 *
 *   pnpm --filter @cinatra/agents exec vitest run \
 *     src/__tests__/renderer-local-state.test.tsx
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { SchemaFieldRenderer, SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { registerFieldRendererBindings } from "../register-default-renderers";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const BASE_CONTEXT = { connectedApps: [] as string[] };

// ---------------------------------------------------------------------------
// Test 1 — SchemaFieldRenderer regression guard
// ---------------------------------------------------------------------------

describe("SchemaFieldRenderer value-sync regression guard", () => {
  afterEach(() => {
    cleanup();
  });

  it("syncs localValue when value prop changes externally from 'initial' to 'updated'", () => {
    const { rerender } = render(
      <SchemaFieldRenderer
        fieldName="website"
        schema={{ type: "string", title: "Website" }}
        value="initial"
        onChange={() => {}}
        context={BASE_CONTEXT}
      />,
    );
    expect(screen.queryByDisplayValue("initial")).not.toBeNull();

    rerender(
      <SchemaFieldRenderer
        fieldName="website"
        schema={{ type: "string", title: "Website" }}
        value="updated"
        onChange={() => {}}
        context={BASE_CONTEXT}
      />,
    );
    expect(screen.queryByDisplayValue("updated")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Test 2 — the plain form in place of a removed step screen (cinatra#4852)
// ---------------------------------------------------------------------------

describe("the plain form that draws an older pack's removed step", () => {
  afterEach(() => {
    cleanup();
    fieldRendererRegistry.clear();
  });

  it("syncs its local value when the stored value changes externally", () => {
    const id = "@example-org/older-email-pack:drafts";
    registerFieldRendererBindings([{ id, kind: "email-drafts-review", priority: 80 }]);
    const schema = { type: "string", title: "Review", "x-renderer": id };
    const entry = fieldRendererRegistry.resolve("review", schema, BASE_CONTEXT);
    expect(entry?.renderer).toBe(SchemaOnlyFloorRenderer);

    const Drawn = entry!.renderer;
    const { rerender } = render(
      <Drawn fieldName="review" schema={schema} value="initial" onChange={() => {}} context={BASE_CONTEXT} />,
    );
    expect(screen.queryByDisplayValue("initial")).not.toBeNull();
    rerender(
      <Drawn fieldName="review" schema={schema} value="updated" onChange={() => {}} context={BASE_CONTEXT} />,
    );
    expect(screen.queryByDisplayValue("updated")).not.toBeNull();
  });
});

// Test 4 — SendConfirmationRenderer — RELOCATED (cinatra#1961): the send-confirmation
// SHELL moved into @cinatra-ai/email-artifacts; its eager-inline sender value-sync,
// poll-safety fingerprint guard, and eager approval-payload commit coverage now
// live in email-artifacts/src/__tests__/send-confirmation.test.tsx.

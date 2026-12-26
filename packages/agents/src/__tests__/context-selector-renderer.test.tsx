// @vitest-environment jsdom
/**
 * ContextSelector HITL renderer tests.
 *
 *   pnpm --filter @cinatra-ai/agents exec vitest run \
 *     src/__tests__/context-selector-renderer.test.tsx
 */
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  within,
} from "@testing-library/react";
import {
  ContextSelectorRenderer,
  groupCandidatesByScope,
  type ContextSelectorCandidate,
  type ContextSelectorValue,
} from "../context-selector-renderer";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { withContextSelectorEnvelope } from "../hitl-gate-submit";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";

afterEach(cleanup);

const CANDIDATE_USER: ContextSelectorCandidate = {
  artifactId: "art-user",
  representationRevisionId: "rep-user",
  semanticAssertionId: "sa-user",
  extension: "@cinatra-ai/marketing-icp-artifact",
  sourceScope: "user",
  ownerId: "user-1",
  displayName: "My ICP",
};

const CANDIDATE_ORG: ContextSelectorCandidate = {
  artifactId: "art-org",
  representationRevisionId: "rep-org",
  semanticAssertionId: "sa-org",
  extension: "@cinatra-ai/marketing-icp-artifact",
  sourceScope: "organization",
  ownerId: "org-a",
  displayName: "Default ICP",
};

const CANDIDATE_PROJECT: ContextSelectorCandidate = {
  artifactId: "art-proj",
  representationRevisionId: "rep-proj",
  semanticAssertionId: "sa-proj",
  extension: "@cinatra-ai/marketing-icp-artifact",
  sourceScope: "project",
  ownerId: "user-1",
  displayName: "Project ICP",
};

describe("context-selector registry resolution (condition)", () => {
  // The condition is registry-driven (cinatra#151 Stage 5): the canonical id
  // comes from the context-selection-agent's manifest binding; the bare alias
  // from the host kind table.
  const resolveFor = (xRenderer: string) =>
    fieldRendererRegistry.resolve(
      "field",
      { "x-renderer": xRenderer },
      { connectedApps: [] },
    );
  it("matches the canonical x-renderer id", () => {
    ensureDefaultFieldRenderersRegistered();
    expect(
      resolveFor("@cinatra-ai/context-selection-agent:context-selector")?.renderer,
    ).toBe(ContextSelectorRenderer);
  });
  it("matches the bare alias", () => {
    ensureDefaultFieldRenderersRegistered();
    expect(resolveFor("context-selector")?.renderer).toBe(ContextSelectorRenderer);
  });
  it("does NOT match unrelated renderers", () => {
    ensureDefaultFieldRenderersRegistered();
    expect(resolveFor("list-picker")?.renderer ?? null).not.toBe(ContextSelectorRenderer);
  });
});

describe("groupCandidatesByScope", () => {
  it("orders groups project→user→team→org→workspace", () => {
    const groups = groupCandidatesByScope([
      CANDIDATE_ORG,
      CANDIDATE_USER,
      CANDIDATE_PROJECT,
    ]);
    expect(groups.map((g) => g.scope)).toEqual([
      "project",
      "user",
      "organization",
    ]);
  });
  it("preserves order within a single group", () => {
    const a = { ...CANDIDATE_USER, artifactId: "art-a" };
    const b = { ...CANDIDATE_USER, artifactId: "art-b" };
    const groups = groupCandidatesByScope([a, b]);
    expect(groups[0].refs.map((r) => r.artifactId)).toEqual(["art-a", "art-b"]);
  });
});

describe("ContextSelectorRenderer — empty state", () => {
  it("renders an empty-state message when no candidates", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{ candidates: [], selectedRefs: [] } satisfies ContextSelectorValue}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(
      screen.getByText(/No eligible context artifacts available/i),
    ).toBeTruthy();
  });
});

describe("ContextSelectorRenderer — accumulate mode (multi-pick)", () => {
  it("renders one row per candidate grouped by scope", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText("My ICP")).toBeTruthy();
    expect(screen.getByText("Default ICP")).toBeTruthy();
    expect(screen.getByText(/Combine \(accumulate\)/)).toBeTruthy();
  });

  it("toggles selection — multi-pick adds and removes", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    // Click "My ICP" checkbox.
    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].selectedRefs).toHaveLength(1);
    expect(onChange.mock.calls[0][0].selectedRefs[0].artifactId).toBe("art-user");

    // Now rerender with my-icp selected; click again to deselect.
    rerender(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [CANDIDATE_USER],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    const checkboxesAfter = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxesAfter[0]);
    expect(onChange.mock.calls[1][0].selectedRefs).toHaveLength(0);
  });

  it("respects maxItems — refuses to add beyond the cap", () => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG, CANDIDATE_PROJECT],
          selectedRefs: [CANDIDATE_USER, CANDIDATE_ORG],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            maxItems: 2,
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    const checkboxes = screen.getAllByRole("checkbox");
    // Project candidate is the 3rd in order project→user→org grouping.
    // But the project group renders FIRST (narrow→broad ordering).
    const checkBoxByLabel = (name: string) =>
      within(screen.getByLabelText(`Select ${name}`).closest("label")!).getByRole(
        "checkbox",
      );
    fireEvent.click(checkBoxByLabel("Project ICP"));
    // Add-beyond-cap → onChange should NOT fire.
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("ContextSelectorRenderer — override mode (single-pick)", () => {
  it("clicking a second candidate REPLACES the first selection", () => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [CANDIDATE_USER],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "override",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    const checkboxes = screen.getAllByRole("checkbox");
    // Click the second (org) — should replace, not add.
    fireEvent.click(checkboxes[1]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].selectedRefs).toHaveLength(1);
    expect(onChange.mock.calls[0][0].selectedRefs[0].artifactId).toBe("art-org");
  });

  it("header shows 'Pick one (override)'", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "override",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText(/Pick one \(override\)/)).toBeTruthy();
  });
});

describe("ContextSelectorRenderer — readableOnly badge", () => {
  it("shows the readable-only badge when slot.readableOnly = true", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            readableOnly: true,
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText(/readable-only/i)).toBeTruthy();
  });
});

describe("ContextSelectorRenderer — payload and validation invariants", () => {
  it("onChange payload includes userResponse with JSON-encoded selectedRefs", () => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    const payload = onChange.mock.calls[0][0];
    expect(typeof payload.userResponse).toBe("string");
    const decoded = JSON.parse(payload.userResponse);
    expect(decoded.slotId).toBe("offeringContext");
    expect(decoded.resolutionMode).toBe("accumulate");
    expect(decoded.selectedRefs).toHaveLength(1);
    expect(decoded.selectedRefs[0].artifactId).toBe("art-user");
  });

  it("selection identity uses (artifactId, representationRevisionId, semanticAssertionId) triple", () => {
    // Two candidates share the same artifactId but DIFFERENT
    // representationRevisionId + semanticAssertionId — they MUST remain
    // distinct selections, not collapse to one.
    const sameArtifactA: ContextSelectorCandidate = {
      ...CANDIDATE_USER,
      semanticAssertionId: "sa-alt-1",
      representationRevisionId: "rep-alt-1",
    };
    const sameArtifactB: ContextSelectorCandidate = {
      ...CANDIDATE_USER,
      semanticAssertionId: "sa-alt-2",
      representationRevisionId: "rep-alt-2",
    };
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [sameArtifactA, sameArtifactB],
          selectedRefs: [sameArtifactA],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    // Two checkboxes — A is checked, B is unchecked (they share
    // artifactId but the composite key differs).
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    // shadcn / Radix Checkbox is a <button role=checkbox> — use
    // aria-checked / data-state instead of `.checked` (which is
    // undefined on a non-<input> element).
    expect(checkboxes[0].getAttribute("aria-checked")).toBe("true");
    expect(checkboxes[1].getAttribute("aria-checked")).toBe("false");
    // Click B — should ADD (not toggle A off).
    fireEvent.click(checkboxes[1]);
    const next = onChange.mock.calls[0][0];
    expect(next.selectedRefs).toHaveLength(2);
  });

  it("required slot with empty candidates shows destructive 'cannot proceed' copy", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            minItems: 1,
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText(/requires at least 1 context/i)).toBeTruthy();
    expect(screen.getByText(/agent cannot proceed/i)).toBeTruthy();
  });

  it("unchecked checkboxes are DISABLED when at maxItems cap (accumulate mode)", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG, CANDIDATE_PROJECT],
          selectedRefs: [CANDIDATE_USER, CANDIDATE_ORG],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            maxItems: 2,
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    // Project candidate is unchecked + at cap → must be disabled.
    const projectCheckbox = within(
      screen.getByLabelText("Select Project ICP").closest("label")!,
    ).getByRole("checkbox") as HTMLButtonElement;
    expect(projectCheckbox.hasAttribute("disabled")).toBe(true);
    // The "maximum selected" hint appears.
    expect(screen.getByText(/maximum selected/i)).toBeTruthy();
  });

  it("minItems unmet hint appears when below the floor", () => {
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            minItems: 1,
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText(/need at least 1/i)).toBeTruthy();
  });
});

describe("ContextSelectorRenderer — clear selection", () => {
  const preselected = (minItems: number) => ({
    candidates: [CANDIDATE_USER],
    selectedRefs: [CANDIDATE_USER],
    slotMeta: {
      slotId: "voice",
      resolutionMode: "override" as const,
      selectionMode: "interactive" as const,
      acceptedArtifactExtensions: [CANDIDATE_USER.extension],
      minItems,
      maxItems: 1,
    },
  });

  // red-first-expect: an optional single pick offers Clear
  it("keeps a cleared optional single pick empty through Continue", () => {
    const gateValues = preselected(0);
    const onChange = vi.fn();
    const card = (value: ContextSelectorValue) => (
      <ContextSelectorRenderer
        fieldName="voice"
        schema={{} as never}
        value={value}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />
    );
    const { rerender } = render(card(gateValues));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    const clear = screen.queryByRole("button", { name: "Clear" });
    expect(clear, "an optional single pick offers Clear").toBeTruthy();
    fireEvent.click(clear!);
    expect(onChange).toHaveBeenCalledTimes(1);
    const cleared = onChange.mock.calls[0]![0];
    expect(cleared.selectedRefs).toEqual([]);
    expect(JSON.parse(cleared.userResponse).selectedRefs).toEqual([]);

    rerender(card(cleared));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    const answer = withContextSelectorEnvelope("example:context-selector", gateValues, cleared);
    expect(JSON.parse(answer.userResponse as string).selectedRefs).toEqual([]);
  });

  // red-first-pin: a required single pick has no Clear button
  it("a required single pick has no Clear button", () => {
    render(
      <ContextSelectorRenderer
        fieldName="voice"
        schema={{} as never}
        value={preselected(1)}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("Clear button emits a FRESH userResponse JSON envelope (no stale payload)", () => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER, CANDIDATE_ORG],
          selectedRefs: [CANDIDATE_USER, CANDIDATE_ORG],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /clear/i }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const payload = onChange.mock.calls[0][0];
    expect(payload.selectedRefs).toHaveLength(0);
    // Critical: userResponse MUST be re-emitted with the empty
    // selectedRefs encoded — NOT left stale at the previous JSON.
    expect(typeof payload.userResponse).toBe("string");
    const decoded = JSON.parse(payload.userResponse);
    expect(decoded.selectedRefs).toEqual([]);
    expect(decoded.slotId).toBe("offeringContext");
    expect(decoded.resolutionMode).toBe("accumulate");
  });
});

describe("ContextSelectorRenderer — disabled state", () => {
  it("clicks are no-op when disabled=true", () => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="offeringContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER],
          selectedRefs: [],
          slotMeta: {
            slotId: "offeringContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={onChange}
        disabled={true}
        context={{ connectedApps: [] }}
      />,
    );
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("ContextSelectorRenderer — humanized title (cinatra#2411)", () => {
  // Regression coverage for the #815 humanization gap: the card title must
  // route through humanizeFieldName like the sibling setup/HITL renderers
  // (schema-field-renderer.tsx, grouped-setup-form-renderer.tsx), not print
  // the raw camelCase slotId/fieldName verbatim.
  it("humanizes a camelCase slotMeta.slotId in the main (populated) branch", () => {
    render(
      <ContextSelectorRenderer
        fieldName="draftContext"
        schema={{} as never}
        value={{
          candidates: [CANDIDATE_USER],
          selectedRefs: [],
          slotMeta: {
            slotId: "draftContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText("Draft Context")).toBeTruthy();
    expect(screen.queryByText("draftContext")).toBeNull();
  });

  it("humanizes a camelCase slotMeta.slotId in the no-eligible-artifacts branch", () => {
    render(
      <ContextSelectorRenderer
        fieldName="draftContext"
        schema={{} as never}
        value={{
          candidates: [],
          selectedRefs: [],
          slotMeta: {
            slotId: "draftContext",
            resolutionMode: "accumulate",
            selectionMode: "interactive",
            acceptedArtifactExtensions: [
              "@cinatra-ai/marketing-icp-artifact",
            ],
          },
        }}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    // Title humanizes...
    expect(screen.getByText("Draft Context")).toBeTruthy();
    // ...but the explanatory inline <code> copy legitimately keeps the raw id.
    expect(screen.getByText("draftContext")).toBeTruthy();
  });

  it("falls back to the humanized fieldName when slotMeta is absent", () => {
    render(
      <ContextSelectorRenderer
        fieldName="referenceContent"
        schema={{} as never}
        value={{ candidates: [], selectedRefs: [] } satisfies ContextSelectorValue}
        onChange={vi.fn()}
        context={{ connectedApps: [] }}
      />,
    );
    expect(screen.getByText("Reference Content")).toBeTruthy();
  });
});

describe("an item the run cannot use (cinatra#7126)", () => {
  const BROCHURE: ContextSelectorCandidate = {
    ...CANDIDATE_ORG,
    artifactId: "art-pdf",
    displayName: "Brochure",
    description: "Cannot be used here: this is a PDF, not text.",
  };
  const slotMeta = {
    slotId: "voice",
    resolutionMode: "accumulate" as const,
    selectionMode: "interactive" as const,
    acceptedArtifactExtensions: [CANDIDATE_ORG.extension],
    unusableItems: [BROCHURE],
  };
  const draw = (value: ContextSelectorValue) => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="voice"
        schema={{} as never}
        value={value}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    return onChange;
  };

  // red-first-expect: Brochure
  it("is a row with its name and the reason that cannot be picked, beside the ones that can", () => {
    const onChange = draw({ candidates: [CANDIDATE_ORG], selectedRefs: [], slotMeta });
    expect(screen.getByText("Brochure")).toBeTruthy();
    expect(screen.getByText("Cannot be used here: this is a PDF, not text.")).toBeTruthy();
    const box = screen.getByRole("checkbox", { name: "Select Brochure" });
    expect(box.hasAttribute("disabled")).toBe(true);
    fireEvent.click(box);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Default ICP" }));
    expect(onChange.mock.calls[0]![0].selectedRefs).toEqual([CANDIDATE_ORG]);
  });

  // red-first-expect: Brochure
  it("is named even where nothing else can be picked", () => {
    draw({ candidates: [], selectedRefs: [], slotMeta });
    expect(screen.getByText("Brochure")).toBeTruthy();
  });
});

describe("an item that is offered and not picked to begin with (cinatra#7126)", () => {
  const SECOND: ContextSelectorCandidate = { ...CANDIDATE_ORG, artifactId: "art-second", displayName: "Second voice" };
  const slotMeta = {
    slotId: "voice",
    resolutionMode: "accumulate" as const,
    selectionMode: "interactive" as const,
    acceptedArtifactExtensions: [CANDIDATE_ORG.extension],
    moreItems: [SECOND],
  };
  const draw = (value: ContextSelectorValue) => {
    const onChange = vi.fn();
    render(
      <ContextSelectorRenderer
        fieldName="voice"
        schema={{} as never}
        value={value}
        onChange={onChange}
        context={{ connectedApps: [] }}
      />,
    );
    return onChange;
  };

  const first = { ...CANDIDATE_ORG, textBytes: 6 };
  const second = { ...SECOND, textBytes: 5 };
  const exact = { ...CANDIDATE_PROJECT, textBytes: 4 };
  const limited = {
    candidates: [first, second, exact],
    selectedRefs: [first],
    // Every row is a candidate here: none is handed over a second time.
    slotMeta: { ...slotMeta, moreItems: [], textRoomBytes: 10 },
  };
  const reason = "Cannot be used here: no room left beside the selected items.";
  const boxFor = (row: ContextSelectorCandidate) =>
    screen.getByRole("checkbox", { name: `Select ${row.displayName}` });

  // red-first-expect: the longer row is disabled until space is freed
  it.each(["unpick", "Clear"])("frees the longer row after %s", (action) => {
    const change = draw(limited);
    expect(boxFor(second).hasAttribute("disabled"), "the longer row is disabled until space is freed").toBe(true);
    expect(screen.getByText(reason)).toBeTruthy();
    fireEvent.click(boxFor(second));
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(action === "Clear" ? screen.getByRole("button", { name: "Clear" }) : boxFor(first));
    cleanup();
    draw(change.mock.calls[0]![0]);
    expect(boxFor(second).hasAttribute("disabled")).toBe(false);
    expect(screen.queryByText(reason)).toBeNull();
  });

  // red-first-pin: an exact fit can be picked
  it("an exact fit can be picked", () => {
    const change = draw(limited);
    fireEvent.click(boxFor(exact));
    expect(change.mock.calls[0]![0].selectedRefs).toEqual([first, exact]);
  });

  // red-first-pin: single pick replaces the longer selection
  it("single pick replaces the longer selection", () => {
    const change = draw({ ...limited, slotMeta: { ...limited.slotMeta, resolutionMode: "override" } });
    fireEvent.click(boxFor(second));
    expect(change.mock.calls[0]![0].selectedRefs).toEqual([second]);
    expect(screen.queryByText(reason)).toBeNull();
  });

  // red-first-pin: the count cap keeps its existing description
  it("the count cap keeps its existing description", () => {
    draw({ ...limited, slotMeta: { ...limited.slotMeta, maxItems: 1 } });
    expect(boxFor(second).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText(reason)).toBeNull();
  });

  const short = [1, 2, 3].map((id) => ({
    ...first, artifactId: `short-${id}`, displayName: `Short ${id}`, textBytes: 2,
  }));
  const minimum = { ...slotMeta, minItems: 5, moreItems: short, textRoomBytes: 16 };
  const footer = () => screen.getByText(/need at least/).textContent;
  const countOnly = "— need at least 5";

  // red-first-pin: one pick leaves room for shorter rows
  it("one pick leaves room for shorter rows", () => {
    draw({ ...limited, slotMeta: { ...minimum, textRoomBytes: 17 } });
    expect(footer(), "one pick leaves room for shorter rows").toBe(countOnly);
  });

  // red-first-pin: the smallest free rows fit exactly
  it("the smallest free rows fit exactly", () => {
    draw({ ...limited, slotMeta: minimum });
    expect(footer(), "the smallest free rows fit exactly").toBe(countOnly);
  });

  // red-first-expect: the three shortest free rows exceed the remaining five bytes
  it.each(["unpick", "Clear"])("explains the shortage until %s frees room", (action) => {
    const pick = draw({ ...limited, slotMeta: minimum });
    fireEvent.click(boxFor(second));
    cleanup();
    const change = draw(pick.mock.calls[0]![0]);
    expect(footer(), "the three shortest free rows exceed the remaining five bytes")
      .toBe("— need at least 5. The items are too long together: one step takes at most 1 MB of text. Choose shorter items.");
    fireEvent.click(action === "Clear" ? screen.getByRole("button", { name: "Clear" }) : boxFor(second));
    cleanup();
    draw(change.mock.calls[0]![0]);
    expect(footer()).toBe(countOnly);
  });

  // red-first-expect: nothing is picked and no five rows fit together
  it("says it with nothing picked too", () => {
    draw({ ...limited, selectedRefs: [], slotMeta: { ...minimum, textRoomBytes: 9 } });
    expect(footer(), "nothing is picked and no five rows fit together")
      .toBe("— need at least 5. The items are too long together: one step takes at most 1 MB of text. Choose shorter items.");
  });

  // red-first-pin: too few usable rows show only the minimum
  it("too few usable rows show only the minimum", () => {
    draw({ ...limited, slotMeta: { ...minimum, moreItems: short.slice(1), unusableItems: [exact] } });
    expect(footer(), "too few usable rows show only the minimum").toBe(countOnly);
  });

  // red-first-pin: single pick shows only the minimum
  it("single pick shows only the minimum", () => {
    draw({ ...limited, selectedRefs: [], slotMeta: { ...minimum, resolutionMode: "override", minItems: 1, textRoomBytes: 1 } });
    expect(footer(), "single pick shows only the minimum").toBe("— need at least 1");
  });

  // red-first-pin: without a byte limit only the minimum appears
  it("without a byte limit only the minimum appears", () => {
    draw({ ...limited, selectedRefs: [first, second], slotMeta: { ...minimum, textRoomBytes: undefined } });
    expect(footer(), "without a byte limit only the minimum appears").toBe(countOnly);
  });

  // red-first-expect: Second voice
  it("is a row like any other, not checked, that can be picked", () => {
    const onChange = draw({ candidates: [CANDIDATE_ORG], selectedRefs: [CANDIDATE_ORG], slotMeta });
    const box = screen.getByRole("checkbox", { name: "Select Second voice" });
    expect([box.getAttribute("aria-checked"), box.hasAttribute("disabled")]).toEqual(["false", false]);
    fireEvent.click(box);
    expect(onChange.mock.calls[0]![0].selectedRefs).toEqual([CANDIDATE_ORG, SECOND]);
  });

  // red-first-pin: is one row where the flow hands it over as a candidate too
  it("is one row where the flow hands it over as a candidate too", () => {
    draw({ candidates: [CANDIDATE_ORG, SECOND], selectedRefs: [], slotMeta });
    expect(screen.getAllByRole("checkbox", { name: "Select Second voice" })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// §I INPUT HIERARCHY — `PromptField`'s PRIMARY variant is OPT-IN (#2865).
// ---------------------------------------------------------------------------
// Design: `specs/shadcn-neutral/app-lifecycle-cards.html` §I: `.composer` is a
// filled field with a transparent edge, the 2xl radius and no shadow. That is
// the field primitive (`src/components/ui/input.tsx`), and so is its focus
// (cinatra#7076). The retro pack keeps the raised ground and the strong edge of
// its own drawing (`specs/app-lifecycle-cards.html`): `retro.css` holds them.
//
// `PromptField` backs TWO surfaces: the conversation's chat box, which §I makes
// the one primary input, and the run panel's field-assist input, which §I does
// not promote. So the variant is opt-in, and a field that says nothing keeps the
// ordinary `line` edge byte-for-byte. This file pins that asymmetry at the
// source, which is the only place it can be pinned in this package: the sdk-ui
// tier runs in the ROOT vitest project under the `node` environment (no DOM), so
// its tests are source-text contracts by construction — the rendered halves are
// asserted where a DOM exists (packages/chat's DOM-shape suite for the promoted
// composer, packages/agents' HITL suite for the unpromoted one).
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(
  path.join(__dirname, "..", "prompt-field.tsx"),
  "utf8",
);
const ROOT = path.join(__dirname, "..", "..", "..", "..");
const INPUT = readFileSync(path.join(ROOT, "src/components/ui/input.tsx"), "utf8");
const RETRO = readFileSync(path.join(ROOT, "packages/design/src/retro.css"), "utf8");

describe("PromptField §I primary variant (#2865)", () => {
  it("declares the variant as an optional boolean, defaulted OFF", () => {
    expect(SOURCE).toMatch(/\n\s*primary\?: boolean;/);
    expect(SOURCE).toMatch(/\n\s*primary = false,/);
  });

  /** The one class list of the field container, for each form. */
  const container = /`relative flex items-end gap-1 \$\{primary \? "([^"]*)" : "([^"]*)"\} /.exec(SOURCE);
  it("opts into the run window only outside chat", () => {
    expect(SOURCE).toContain("runWindow?: boolean;");
    expect(SOURCE).toContain("runWindow = false,");
    expect(SOURCE).toContain('runWindow ? { "data-slot": "prompt-field-run-window" }');
    const box = SOURCE.match(/className=\{runWindow\s*\? "([^"]+)"/)?.[1]?.split(" ");
    expect(box).toEqual(expect.arrayContaining([
      "relative", "flex", "items-center", "gap-2.5", "rounded-2xl", "border", "border-border", "bg-surface-strong",
      ...["outline-2", "outline-offset-2", "outline-primary"].map(value => `has-[[role=textbox]:focus-visible]:${value}`),
    ]));
    expect(box?.filter(token => /(^|:)shadow-/.test(token))).toEqual([]);
    expect(SOURCE).toContain("disabled:opacity-100");
    expect(SOURCE).toContain("runWindow && (pending || !canSubmit || disabled)");
  });

  const promoted = (container?.[1] ?? "").split(" ");

  it("draws the promoted field as the field primitive: filled, no visible edge, the 2xl radius, no shadow", () => {
    expect(container, "the container decides its look in one place").not.toBeNull();
    for (const stock of ["rounded-2xl", "border", "border-transparent", "bg-input/50"]) {
      expect(promoted, stock).toContain(stock);
      expect(INPUT.split(/[\s"]+/), `the field primitive holds ${stock}`).toContain(stock);
    }
    expect(promoted.filter((name) => /(^|:)shadow-/.test(name))).toEqual([]);
    expect(SOURCE).not.toContain("border-line-strong");
  });

  it("draws the focus of the text box as the field primitive does: the ring colour and a 3px ring at 30%", () => {
    for (const value of ["border-ring", "ring-3", "ring-ring/30"]) {
      expect(promoted, value).toContain(`has-[[role=textbox]:focus-visible]:${value}`);
      expect(INPUT.split(/[\s"]+/), `the field primitive holds ${value}`).toContain(`focus-visible:${value}`);
    }
    // The focus of the plus or the send button is not the focus of the field.
    expect(promoted.filter((name) => name.startsWith("focus-within:"))).toEqual([]);
  });

  it("keeps the plain field as it was: the box, the raised ground, the ordinary edge and the shadow", () => {
    expect(container?.[2]).toBe(
      "rounded-control border border-line bg-surface-strong shadow-sm focus-within:border-border focus-within:shadow-md",
    );
    expect(SOURCE).toContain("aria-label={pending ? stopAriaLabel : submitAriaLabel}");
  });

  it("keeps the retro look of the promoted field: the 8px corner, the strong edge, the raised ground, the shadow", () => {
    // The slot is on the promoted field alone, so the rules reach no other field.
    expect(SOURCE).toContain('{...(primary ? { "data-slot": "prompt-field-primary" } : {})}');
    const rule = (state: string) =>
      new RegExp(
        String.raw`\n:where\(\[data-theme="retro"\]\) \[data-slot="prompt-field-primary"\]${state} \{([^}]*)\}`,
      ).exec(RETRO)?.[1].replace(/\s+/g, " ").trim();
    expect(rule("")).toBe(
      "border-color: var(--line-strong); border-radius: var(--r-chip); background-color: var(--surface-strong); box-shadow: var(--shadow-sm);",
    );
    expect(rule(":focus-within")).toBe("border-color: var(--border); box-shadow: var(--shadow-md);");
  });

  it("emits a conformance id only when the host asks for one", () => {
    expect(SOURCE).toMatch(/\n\s*conformanceId\?: string;/);
    expect(SOURCE).toContain(
      '{...(conformanceId ? { "data-conformance-id": conformanceId } : {})}',
    );
  });
});

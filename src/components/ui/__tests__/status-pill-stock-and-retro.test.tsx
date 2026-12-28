// @vitest-environment jsdom
//
// StatusPill: a composite of the stock badge (cinatra#5902).
//
//   pnpm exec vitest run src/components/ui/__tests__/status-pill-stock-and-retro.test.tsx
//
// Two things are held here. The stock form: each state is the stock badge in
// one stock variant, with a lucide icon or a dot, and with no class of the
// application. The retro form: the roster of the retro drawing (tint, border
// and ink of each state, the capsule, the 11.5px semibold label, the 10px
// icon, the 7px dot) is a set of rules of the retro stylesheet on the stock
// classes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { Badge } from "@/components/ui/badge";
import { StatusPill, type StatusPillStatus } from "@/components/ui/status-pill";
import { retroAdditive, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

afterEach(cleanup);

const VARIANT: Record<StatusPillStatus, string> = {
  running: "outline",
  approved: "secondary",
  hold: "outline",
  "needs-review": "outline",
  scheduled: "outline",
  queued: "outline",
  idle: "outline",
  archived: "outline",
  withdrawn: "outline",
  reset: "outline",
  failed: "destructive",
  declined: "destructive",
};
const ICON: Record<StatusPillStatus, string> = {
  running: "lucide-play",
  approved: "lucide-check",
  hold: "lucide-pause",
  "needs-review": "lucide-circle-alert",
  scheduled: "lucide-calendar-days",
  queued: "lucide-clock",
  idle: "lucide-circle",
  archived: "lucide-archive",
  withdrawn: "lucide-undo-2",
  reset: "lucide-rotate-ccw",
  failed: "lucide-x",
  declined: "lucide-trash-2",
};
const STATES = Object.keys(VARIANT) as StatusPillStatus[];
const AT_REST: StatusPillStatus[] = ["idle", "archived", "withdrawn", "reset"];

function pill(status: StatusPillStatus, glyph?: "icon" | "dot"): HTMLElement {
  const { container } = render(<StatusPill status={status} glyph={glyph} />);
  return container.querySelector('[data-slot="status-pill"]') as HTMLElement;
}
const tokens = (el: Element) => el.getAttribute("class")!.split(/\s+/).filter(Boolean);
const mix = (token: string, percent: number) => `color-mix(in oklab, var(--${token}) ${percent}%, transparent)`;
const key = (status: string) => `[data-slot="status-pill"]:is([data-status="${status}"])`;

describe("the stock form", () => {
  it.each(STATES)("draws %s as the stock badge in its variant, with its icon before the label", (status) => {
    // Running draws the dot by default; its icon is drawn when a caller asks.
    const el = pill(status, status === "running" ? "icon" : undefined);
    expect(el.getAttribute("data-variant")).toBe(VARIANT[status]);
    expect(el.getAttribute("data-status")).toBe(status);
    expect(el.getAttribute("data-glyph")).toBe("icon");
    expect(tokens(el)).toContain("group/badge");
    const icon = el.firstElementChild!;
    expect(icon.tagName.toLowerCase()).toBe("svg");
    expect(tokens(icon)).toContain(ICON[status]);
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(el.textContent!.trim().length).toBeGreaterThan(0);
  });

  it("adds no class to the stock badge, apart from the muted ink of a state at rest", () => {
    for (const status of STATES) {
      const badge = render(<Badge variant={VARIANT[status] as never} />).container.firstElementChild!;
      const stock = new Set(tokens(badge));
      const own = tokens(pill(status)).filter((token) => !stock.has(token));
      expect(own, status).toEqual(
        status === "archived" ? ["text-muted-foreground", "opacity-70"] : AT_REST.includes(status) ? ["text-muted-foreground"] : [],
      );
      cleanup();
    }
  });

  it("mutes the states at rest, and fades the archived one", () => {
    for (const status of AT_REST) {
      expect(tokens(pill(status)), status).toContain("text-muted-foreground");
      cleanup();
    }
    expect(tokens(pill("archived"))).toContain("opacity-70");
  });

  it("draws the dot in place of the icon when the caller asks for it", () => {
    const el = pill("hold", "dot");
    expect(el.getAttribute("data-glyph")).toBe("dot");
    expect(el.querySelector("svg")).toBeNull();
    const dot = el.querySelector('[data-slot="status-pill-dot"]')!;
    expect(tokens(dot)).toEqual(["size-1.5", "shrink-0", "rounded-full", "bg-current"]);
    expect(dot.getAttribute("aria-hidden")).toBe("true");
  });

  it("draws Running as an outline pill with a primary dot and no primary fill", () => {
    const el = pill("running");
    expect(el.getAttribute("data-variant")).toBe("outline");
    expect(el.getAttribute("data-glyph")).toBe("dot");
    expect(el.querySelector("svg")).toBeNull();
    expect(tokens(el)).toEqual(expect.arrayContaining(["border-border", "text-foreground"]));
    expect(tokens(el)).not.toContain("bg-primary");
    expect(tokens(el)).not.toContain("text-primary-foreground");
    const dot = el.querySelector('[data-slot="status-pill-dot"]')!;
    expect(tokens(dot)).toContain("bg-primary");
    expect(tokens(dot)).not.toContain("bg-current");
  });

  it("takes the label of the caller and a class of the caller", () => {
    const { container } = render(<StatusPill status="hold" className="shrink-0">Awaiting you</StatusPill>);
    const el = container.querySelector('[data-slot="status-pill"]')!;
    expect(el.textContent).toBe("Awaiting you");
    expect(tokens(el)).toContain("shrink-0");
  });
});

describe("a plain label", () => {
  // The design draws a label chip muted, never filled in the primary colour.
  // The stock badge fills when a call site names no variant.
  it.each([
    ["src/components/nav-group.tsx", "{children}"],
    ["src/app/configuration/environment/page.tsx", "Editable"],
    ["src/app/design-fixtures/conformance/component-surface-fixtures.tsx", "Beta"],
    ["src/app/design-fixtures/fixtures-core.tsx", "New"],
  ])("is not filled in %s", (file, label) => {
    const source = readFileSync(join(process.cwd(), file), "utf8");
    const end = source.indexOf(`>${label}</Badge>`);
    expect(end, `no <Badge> draws ${label}`).toBeGreaterThan(-1);
    expect(source.slice(source.lastIndexOf("<Badge", end), end)).toContain('variant="secondary"');
  });
});

describe("the retro form: the roster of the retro drawing, in the retro stylesheet", () => {
  it("draws the capsule, the padding, the gap and the label of the retro pill", () => {
    expect(retroRemap("status-pill", "h-5")).toBe("height: auto;");
    expect(retroRemap("status-pill", "rounded-2xl")).toBe("border-radius: var(--radius-4xl);");
    expect(retroRemap("status-pill", "px-2")).toBe("padding-inline: calc(var(--spacing) * 2.5);");
    expect(retroRemap("status-pill", "gap-1")).toBe("gap: calc(var(--spacing) * 1.5);");
    expect(retroRemap("status-pill", "text-xs")).toBe("font-size: 11.5px; line-height: var(--tw-leading, inherit);");
    expect(retroRemap("status-pill", "font-medium")).toContain("font-weight: var(--font-weight-semibold);");
    expect(retroAdditive("status-pill")).toContain("font-family: var(--font-display);");
    expect(retroRemap("status-pill-dot", "size-1.5")).toBe("width: 7px; height: 7px;");
  });

  it.each([
    ["running", "border-border", "text-foreground", mix("primary", 30), mix("primary", 10), "var(--primary)"],
    ["approved", "bg-secondary", "text-secondary-foreground", mix("success", 30), mix("success", 10), "var(--success)"],
    ["hold", "border-border", "text-foreground", mix("warning", 42), mix("warning", 16), "var(--mustard-ink)"],
    ["needs-review", "border-border", "text-foreground", mix("warning", 40), mix("warning", 15), "var(--warning)"],
    ["scheduled", "border-border", "text-foreground", mix("success", 30), mix("success", 6), "var(--success)"],
    ["queued", "border-border", "text-foreground", mix("primary", 30), mix("primary", 8), "var(--primary)"],
  ])("draws %s as a tint of its status colour, with its border and its ink", (status, ground, ink, border, tint, colour) => {
    // The rule sits on a class that the stock form of the state holds.
    expect(tokens(pill(status as StatusPillStatus))).toEqual(expect.arrayContaining([ground, ink]));
    expect(retroRemapOn(key(status), ground)).toBe(`border-color: ${border}; background-color: ${tint};`);
    expect(retroRemapOn(key(status), ink)).toBe(`color: ${colour};`);
  });

  it("draws the states at rest with the strong line, no ground and the muted ink", () => {
    const rest = '[data-slot="status-pill"]:is([data-status="idle"], [data-status="archived"], [data-status="withdrawn"], [data-status="reset"])';
    expect(retroRemapOn(rest, "border-border")).toBe("border-color: var(--line-strong);");
  });

  it("keeps the bad ends solid: the destructive ground with its foreground ink", () => {
    const bad = '[data-slot="status-pill"]:is([data-status="failed"], [data-status="declined"])';
    expect(tokens(pill("failed"))).toEqual(expect.arrayContaining(["bg-destructive/10", "text-destructive"]));
    expect(retroRemapOn(bad, "bg-destructive/10")).toBe("border-color: var(--destructive); background-color: var(--destructive);");
    expect(retroRemapOn(bad, "text-destructive")).toBe("color: var(--destructive-foreground);");
  });

  it("draws the dot of the hold pill in the mustard, not in the ink of its label", () => {
    expect(retroRemapOn('[data-slot="status-pill-dot"]:is([data-status="hold"] *)', "bg-current")).toBe("background-color: var(--warning);");
  });
});

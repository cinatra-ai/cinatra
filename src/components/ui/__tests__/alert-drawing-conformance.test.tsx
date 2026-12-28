// @vitest-environment jsdom
//
// Alert — the graded checklist for the components drawing's
// "Alert / Alert dialog" section (cinatra#3189, shared-primitives wave, leg 1).
//
//   pnpm exec vitest run src/components/ui/__tests__/alert-drawing-conformance.test.tsx
//
// The browser checks both themes in primitive-wave-leg1.spec.ts.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";

import { RETRO_RULES, retroAdditiveOn, retroRemap, retroRemapOn } from "./retro-stylesheet-rules";

const STATUS_TONES = ["warning", "success", "info"] as const;
const DESTRUCTIVE = '[data-slot="alert"]:is(.text-destructive)';

afterEach(cleanup);

type Variant = "default" | "destructive" | "warning" | "success" | "info";

function renderAlert(variant?: Variant, withIcon = true) {
  const { container } = render(
    <StatusAlert tone={variant}>
      {withIcon ? (
        <svg aria-hidden="true" data-testid="alert-icon" viewBox="0 0 24 24" />
      ) : null}
      <AlertTitle>Approval expired.</AlertTitle>
      <AlertDescription>The hold window closed at 15:30.</AlertDescription>
    </StatusAlert>,
  );
  const alert = container.querySelector('[data-slot="alert"]') as HTMLElement;
  return { container, alert };
}

describe("alert colours", () => {
  it.each(["default", "destructive", ...STATUS_TONES] as const)(
    "uses the card and the stock border for %s by default",
    (variant) => {
      const { alert } = renderAlert(variant);
      const classes = alert.className.split(/\s+/);
      expect(classes).toContain("bg-card");
      expect(classes).toContain("border");
      expect(alert.className).not.toMatch(/\bborder-|warning|success|info/);
      if (variant === "destructive") return;
      expect(classes).toContain("text-card-foreground");
      expect(alert.querySelector('[data-slot="alert-description"]')?.className).toContain("text-muted-foreground");
      if (variant !== "default") expect(alert.getAttribute("data-tone")).toBe(variant);
    },
  );

  it.each(["destructive", ...STATUS_TONES] as const)("tints %s in retro", (tone) => {
    const key = tone === "destructive" ? DESTRUCTIVE : `[data-slot="alert"]:is([data-tone="${tone}"])`;
    expect(retroRemapOn(key, "bg-card")).toBe(
      `background-color: color-mix(in oklab, var(--${tone}) 10%, transparent);`,
    );
    expect(retroRemapOn(`${key}:not([class*=" border-"])`, "border")).toBe(
      `border-color: color-mix(in oklab, var(--${tone}) 30%, transparent);`,
    );
    if (tone === "destructive") return;
    expect(retroRemapOn(key, "text-card-foreground")).toBe(`color: var(--${tone});`);
    const description = `[data-slot="alert-description"]:is([data-slot="alert"][data-tone="${tone}"] > *)`;
    expect(retroRemapOn(description, "text-muted-foreground")).toBe(
      `color: color-mix(in oklab, var(--${tone}) 90%, transparent);`,
    );
  });

  it("keeps caller colours in place of the stock classes", () => {
    const { container } = render(
      <StatusAlert tone="info" className="bg-background border-primary text-foreground">
        <AlertDescription className="text-primary" />
      </StatusAlert>,
    );
    const alert = container.querySelector('[data-slot="alert"]')!;
    expect(alert.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["bg-background", "border-primary", "text-foreground"]),
    );
    expect(alert.className).not.toMatch(/bg-card|text-card-foreground/);
    const description = alert.querySelector('[data-slot="alert-description"]')!;
    expect(description.className).toContain("text-primary");
    expect(description.className).not.toContain("text-muted-foreground");
  });
});

describe('clause: "12–14px text"', () => {
  it("sets the alert body at the 14px step, the top of the stated band", () => {
    const { alert } = renderAlert();
    expect(alert.className).toContain("text-sm");
  });

  it("keeps the description on the same step rather than stepping it down", () => {
    const { container } = renderAlert();
    const description = container.querySelector(
      '[data-slot="alert-description"]',
    ) as HTMLElement;
    expect(description.className).toContain("text-sm");
  });

  it("leaves the title on the inherited step so it cannot leave the band", () => {
    const { container } = renderAlert();
    const title = container.querySelector(
      '[data-slot="alert-title"]',
    ) as HTMLElement;
    // No `text-*` step of its own — the title inherits the root's 14px. The
    // measured px value is read on the boot.
    expect(/(^|\s)text-(xs|sm|base|lg|xl)(\s|$)/.test(title.className)).toBe(false);
  });
});

describe('clause: "icon-led"', () => {
  it("opens an icon column the moment an icon is present", () => {
    const { alert } = renderAlert("info", true);
    expect(alert.querySelector('[data-testid="alert-icon"]')).not.toBeNull();
    // The stock column is as wide as the icon. The retro stylesheet states
    // the 16px of the section.
    expect(alert.className.split(/\s+/)).toContain("has-[>svg]:grid-cols-[auto_1fr]");
    expect(retroRemap("alert", "has-[>svg]:grid-cols-[auto_1fr]", ":has(> svg)")).toBe(
      "grid-template-columns: calc(var(--spacing) * 4) 1fr;",
    );
  });

  it("collapses the icon column to zero when the caller leads with text", () => {
    const { getByRole } = render(
      <Alert>
        <AlertTitle>Approval expired.</AlertTitle>
        <AlertDescription>The hold window closed at 15:30.</AlertDescription>
      </Alert>,
    );
    const alert = getByRole("alert");
    expect(alert.querySelector("svg")).toBeNull();
    // Without an icon the stock alert has one column: no class opens a second one.
    expect(alert.className).not.toMatch(/(^|\s)grid-cols-/);
    // The retro stylesheet states the first column without a width.
    expect(retroAdditiveOn('[data-slot="alert"]:not(:has(> svg))')).toBe("grid-template-columns: 0 1fr;");
  });

  it.each([
    ["default", "info"],
    ["info", "info"],
    ["success", "circle-check"],
    ["warning", "triangle-alert"],
    ["destructive", "octagon-x"],
  ] as const)("draws the %s icon", (tone, glyph) => {
    const { alert } = renderAlert(tone, false);
    expect(alert.querySelectorAll("svg")).toHaveLength(1);
    const icon = alert.firstElementChild!;
    expect(icon.matches(`svg.lucide-${glyph}[data-slot="alert-icon"]`)).toBe(true);
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.classList.contains("size-4")).toBe(true);
    expect(icon.getAttribute("stroke")).toBe("currentColor");
  });

  it("hides the first icon when a caller supplies a sibling svg", () => {
    const { alert } = renderAlert();
    const fallback = alert.firstElementChild!;
    expect(fallback.matches('svg[data-slot="alert-icon"]')).toBe(true);
    expect(fallback.classList.contains("has-[~svg]:hidden")).toBe(true);
    expect(fallback.nextElementSibling?.getAttribute("data-testid")).toBe("alert-icon");
  });

  it("puts the title and the description in the text column, beside the icon", () => {
    const { container } = renderAlert();
    const title = container.querySelector('[data-slot="alert-title"]') as HTMLElement;
    const description = container.querySelector(
      '[data-slot="alert-description"]',
    ) as HTMLElement;
    // The stock title names the second column when an icon is present. The
    // stock description follows the icon because the icon spans two rows; the
    // retro stylesheet names the column and gives the icon one row.
    expect(title.className.split(/\s+/)).toContain("group-has-[>svg]/alert:col-start-2");
    expect(description.className).not.toContain("col-start-2");
    const column = RETRO_RULES.find((rule) =>
      rule.selector.includes('[data-slot="alert"] > [data-slot="alert-description"]'),
    );
    expect(column?.selector).toContain('[data-slot="alert"] > [data-slot="alert-title"]');
    expect(column?.declarations).toBe("grid-column-start: 2;");
    const icon = RETRO_RULES.find((rule) => rule.selector.endsWith(".\\*\\:\\[svg\\]\\:row-span-2 > svg"));
    expect(icon?.declarations).toBe("grid-row: auto;");
  });
});

describe('clause: "destructive = red"', () => {
  it("colours the destructive alert's type, icon and stroke from the destructive token", () => {
    const { alert } = renderAlert("destructive");
    const cls = alert.className;
    // The icon takes the colour of the text (`*:[svg]:text-current`), and the
    // retro stylesheet draws the stroke from the destructive token.
    expect(cls.split(/\s+/)).toContain("text-destructive");
    expect(cls.split(/\s+/)).toContain("*:[svg]:text-current");
    expect(retroRemapOn(`${DESTRUCTIVE}:not([class*=" border-"])`, "border")).toContain("var(--destructive) 30%");
  });
});

describe("accessibility", () => {
  it("announces itself to assistive technology as an alert", () => {
    const { alert } = renderAlert("warning");
    expect(alert.getAttribute("role")).toBe("alert");
  });
});

// The corner and the ground belong to the alert itself; a page may place an
// alert (margin, width) but not redraw it.
it("draws the red border that a page asks for at 30% in retro", () => {
  expect(retroRemapOn('[data-slot="alert"]:is(.text-destructive.border-destructive)', "border")).toBe(
    "border-color: color-mix(in oklab, var(--destructive) 30%, transparent);",
  );
});

it("no place gives an alert a corner or a ground of its own", () => {
  const files = execFileSync("git", ["grep", "-lE", "<(Status)?Alert( |$|>)", "--", "src/**/*.tsx", "packages/**/*.tsx"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !file.includes("__tests__"));
  expect(files.length).toBeGreaterThan(20);
  const redrawn = files.flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/<(?:Status)?Alert\s[^<]*?className="([^"]*)"/g)]
      .filter(([, classes]) => /(^|\s)(rounded|bg)-/.test(classes!))
      .map(([, classes]) => `${file}: ${classes}`),
  );
  expect(redrawn).toEqual([]);
});

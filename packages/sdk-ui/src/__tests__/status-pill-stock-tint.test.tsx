// @vitest-environment jsdom
//
// The SDK's StatusPill draws each status in the stock shadcn badge tint:
//
//   - a soft ground is the tone at 10% in light mode and 20% in dark mode,
//     with no border. The mode axis is `--status-tint-alpha` (tokens.css), so
//     the pill needs no `dark:` utility;
//   - Hold and Needs review take the warning ink on the muted ground (the
//     warning token is the foreground ink, the soft warning ground is muted);
//   - Failed and Declined take the destructive tint tokens (theme.css), the
//     tokens of the connector badge;
//   - Idle and Archived keep the outline at rest.
//
//   pnpm exec vitest run packages/sdk-ui/src/__tests__/status-pill-stock-tint.test.tsx
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { StatusPill, type StatusPillStatus } from "../status-pill";

afterEach(cleanup);

function classes(status: StatusPillStatus): string[] {
  const { container } = render(<StatusPill status={status}>Label</StatusPill>);
  const el = container.querySelector(`[data-status="${status}"]`);
  if (!el) throw new Error(`no [data-status="${status}"] pill rendered`);
  return el.className.split(/\s+/).filter(Boolean);
}

const PRIMARY_TINT = "bg-[color-mix(in_oklab,var(--primary)_var(--status-tint-alpha),transparent)]";
const SUCCESS_TINT = "bg-[color-mix(in_oklab,var(--success)_var(--status-tint-alpha),transparent)]";

const TINTED: Array<[StatusPillStatus, string[]]> = [
  ["running", [PRIMARY_TINT, "text-primary"]],
  ["queued", [PRIMARY_TINT, "text-primary"]],
  ["approved", [SUCCESS_TINT, "text-success"]],
  ["scheduled", [SUCCESS_TINT, "text-success"]],
  ["hold", ["bg-muted", "text-warning"]],
  ["needs-review", ["bg-muted", "text-warning"]],
  ["failed", ["bg-destructive-tint", "text-destructive-tint-foreground"]],
  ["declined", ["bg-destructive-tint", "text-destructive-tint-foreground"]],
];

describe("the SDK's StatusPill: the stock badge tint", () => {
  it.each(TINTED)("draws '%s' on its soft ground with its ink", (status, expected) => {
    expect(classes(status)).toEqual(expect.arrayContaining(expected));
  });

  it.each(TINTED)("draws '%s' with no border", (status) => {
    const c = classes(status);
    expect(c).toContain("border-transparent");
    expect(c.filter((x) => /^border-(primary|success|warning|destructive)/.test(x))).toEqual([]);
  });

  it.each(TINTED)("draws '%s' with no fixed alpha ground and no `dark:` utility", (status) => {
    const c = classes(status);
    expect(c.filter((x) => /^bg-(primary|success|warning|destructive)\/\d+$/.test(x))).toEqual([]);
    expect(c.filter((x) => x.includes("dark:"))).toEqual([]);
  });

  it.each(["idle", "archived"] as const)("keeps '%s' on the outline at rest", (status) => {
    expect(classes(status)).toEqual(
      expect.arrayContaining(["border-line", "bg-transparent", "text-muted-foreground"]),
    );
  });

  it("names no gold, amber, mustard or orange class in any state", () => {
    const all: StatusPillStatus[] = [
      "running", "approved", "hold", "needs-review", "scheduled",
      "queued", "idle", "archived", "failed", "declined",
    ];
    for (const status of all) {
      expect(classes(status).filter((x) => /gold|amber|mustard|orange/.test(x))).toEqual([]);
    }
  });
});

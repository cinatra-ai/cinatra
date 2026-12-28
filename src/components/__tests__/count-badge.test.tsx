// @vitest-environment jsdom
//
// The digits of a count stand in the middle of their pill (cinatra#7940).
//
//   pnpm exec vitest run src/components/__tests__/count-badge.test.tsx
//
// jsdom lays nothing out. So this test calculates where the browser paints the
// digits. It takes the height, the line height and the font size from the
// compiled stylesheet of the application, for the classes of the real rendered
// bell and of the real filters on the notifications page, and the metrics of the
// font from the font file. It does not look for a count in another place.

import { readFileSync } from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/chat" }));
// The page of the filters without its server actions.
vi.mock("@/app/notifications/feed-actions", () => ({ fetchFeedWindow: vi.fn() }));
vi.mock("@/app/notifications/approval-inline-actions", () => ({ ApprovalInlineActions: () => null }));

import {
  NotificationsBellTrigger,
  NotificationsProvider,
} from "../../../packages/notifications/src/notifications-provider";
import { NotificationsFeed } from "@/app/notifications/notifications-feed";
import { Badge } from "@/components/ui/badge";

import { classesThatSet, compileStylesheet, ruleOf, stylesheetWith, stylesThatSet } from "./compiled-stylesheet";

const ROOT = process.cwd();

beforeAll(compileStylesheet);
// The provider polls the server and opens an event stream.
beforeAll(() => {
  vi.stubGlobal("fetch", async () => new Response("[]", { status: 503 }));
  vi.stubGlobal("EventSource", class {
    addEventListener() {}
    removeEventListener() {}
    close() {}
  });
});
afterEach(cleanup);

// ---------------------------------------------------------------------------
// The font
// ---------------------------------------------------------------------------

type Metrics = { ascent: number; descent: number; digit: number };

/** The ascent, the descent and the height of a digit (the cap height), as shares of the font size. */
function metricsOf(file: string): Metrics {
  const woff = readFileSync(path.join(ROOT, file));
  // The table directory of WOFF 2.0: a flag byte, a tag when the flag names no
  // known one, the length, and the length in the stream when it differs.
  const known: Record<number, string> = { 1: "head", 2: "hhea", 6: "OS/2" };
  let at = 48;
  const number = () => {
    for (let value = 0; ; ) {
      const byte = woff[at++]!;
      value = value * 128 + (byte & 127);
      if (byte < 128) return value;
    }
  };
  const start: Record<string, number> = {};
  let offset = 0;
  for (let left = woff.readUInt16BE(12); left > 0; left -= 1) {
    const flag = woff[at++]!;
    const tag = flag & 63;
    if (tag === 63) at += 4;
    const isOutline = tag === 10 || tag === 11; // glyf and loca
    const length = number();
    const transformed = isOutline ? flag >> 6 !== 3 : flag >> 6 !== 0;
    if (known[tag]) start[known[tag]!] = offset;
    offset += transformed ? number() : length;
  }
  const tables = brotliDecompressSync(woff.subarray(at, at + woff.readUInt32BE(20)));
  const unitsPerEm = tables.readUInt16BE(start.head! + 18);
  return {
    ascent: tables.readInt16BE(start.hhea! + 4) / unitsPerEm,
    descent: -tables.readInt16BE(start.hhea! + 6) / unitsPerEm,
    digit: tables.readInt16BE(start["OS/2"]! + 88) / unitsPerEm,
  };
}

/** The face of `font-mono` in each pack (packages/design/src/fonts.css). */
const MONO = {
  neutral: "src/app/fonts/geist/GeistMono-Variable.woff2",
  retro: "src/app/fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2",
};

// ---------------------------------------------------------------------------
// The stylesheet
// ---------------------------------------------------------------------------

/** The value that one class sets on the element itself, without a condition. */
function declared(className: string, property: string): string | undefined {
  const own = /^[^{]*\{([^{}]*)/.exec(ruleOf(className))?.[1];
  return own?.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`))?.[1];
}

/**
 * What gives the pill or the digits a size, or moves the digits inside the
 * pill. A margin or a shift of the whole pill takes the digits with it.
 */
const LAYOUT = /^((min-|max-)?(height|width|block-size|inline-size)|padding.*|font-size|line-height|border(-[a-z]+)*-width|align-(items|content)|justify-.*|place-(items|content)|display|box-sizing|flex-(direction|wrap)|zoom|scale|transform|letter-spacing|text-indent|text-box.*)$/;

/** A length in px: numbers in px or rem, a unitless factor, var() and calc(). */
function resolve(value: string): number {
  const css = stylesheetWith([]);
  let text = value;
  for (let step = 0; text.includes("var("); step += 1) {
    if (step > 20) throw new Error(`Unresolved: ${value}`);
    text = text.replace(/var\((--[\w-]+)(?:,\s*((?:[^()]|\([^()]*\))*))?\)/, (_, name: string, fallback?: string) => {
      const own = css.match(new RegExp(`\\n\\s*${name}:\\s*([^;]+);`))?.[1];
      if (own === undefined && fallback === undefined) throw new Error(`No value for ${name}`);
      return `(${own ?? fallback})`;
    });
  }
  text = text.replace(/calc/g, "").replace(/([\d.]+)rem/g, (_, n: string) => String(Number(n) * 16)).replace(/px/g, "");
  if (!/^[\d.\s()+*/-]+$/.test(text)) throw new Error(`Unsupported length: ${value}`);
  return Number(new Function(`return ${text}`)());
}

/** The box and the line of a rendered pill, with the inherited line height. */
function layoutOf(pill: Element) {
  const own = (el: Element, property: string, only = /./) => {
    // The last class that sets the property; the merge leaves one of each kind.
    const values = [...el.classList].filter((c) => only.test(c)).map((c) => declared(c, property));
    return values.filter((v): v is string => v !== undefined).at(-1);
  };
  const px = (value: string | undefined) => resolve(value ?? "0px");
  const fontSize = px(own(pill, "font-size"));
  let line: string | undefined;
  for (let el: Element | null = pill; el && line === undefined; el = el.parentElement) {
    // A `leading-*` class wins over the line height that a `text-*` size brings.
    line = own(el, "line-height", /^leading-/) ?? own(el, "line-height")?.replace("var(--tw-leading, ", "(").trim();
  }
  if (line === undefined) throw new Error("No line height on the pill or above it");
  const value = resolve(line);
  return {
    height: px(own(pill, "height")),
    fontSize,
    // Without a unit the value is a factor of the font size of the pill.
    lineHeight: value < 4 ? value * fontSize : value,
  };
}

/**
 * The middle of the digits minus the middle of the pill, in CSS px, on a
 * screen of the given scale. The flex box centres the line, and the line may
 * be higher than the box. The browser rounds the ascent and the descent to
 * whole pixels and half of the space around them down to a whole pixel. It
 * paints the baseline and the height of the digit on whole screen pixels.
 */
function offMiddle(layout: ReturnType<typeof layoutOf>, font: Metrics, scale: number): number {
  const ascent = Math.round(font.ascent * layout.fontSize);
  const descent = Math.round(font.descent * layout.fontSize);
  const above = Math.floor((layout.lineHeight - ascent - descent) / 2);
  const baseline = (layout.height - layout.lineHeight) / 2 + above + ascent;
  const bottom = Math.round(baseline * scale);
  const rows = Math.round(font.digit * layout.fontSize * scale);
  return (bottom - rows / 2) / scale - layout.height / 2;
}

function renderBell(count: number): Element {
  const { container } = render(
    <NotificationsProvider approvalsNeedsActionCount={count}>
      <NotificationsBellTrigger />
    </NotificationsProvider>,
  );
  return container.querySelector('[data-slot="badge"]')!;
}

/** The counts of the three filters on the notifications page. */
function renderFilters(): Element[] {
  const { container } = render(
    <NotificationsFeed
      initialWindow={{
        pageItems: [],
        page: 1,
        pageCount: 1,
        total: 0,
        needsActionCount: 2,
        unreadCount: 12,
        inProgressCount: 120,
        feedIsEmpty: true,
        degraded: false,
        capped: false,
        newestNotification: null,
      }}
    />,
  );
  return [...container.querySelectorAll('[role="toolbar"] [data-slot="badge"]')];
}

/** The classes of CountBadge that give the pill its size and the digits their place. */
const SHARED = [
  // The pill of 16px, a circle for one digit.
  "h-4", "min-w-4", "w-fit", "border-0", "px-1", "py-0",
  // The digits: the line is as high as the pill and stands in its middle.
  "inline-flex", "items-center", "justify-center", "text-micro", "leading-4",
];

/** The text of the pill itself, without a text for a screen reader in an element of its own. */
const textOf = (pill: Element) => [...pill.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("");

it.each([
  [2, "2"],
  [12, "12"],
  [120, "99+"],
])("a count of %i draws %s on the bell", (count, text) => {
  expect(textOf(renderBell(count))).toBe(text);
});

it("each filter with a count draws its label and then its number", () => {
  const pills = renderFilters();
  expect(pills.map(textOf)).toEqual(["2", "12", "120"]);
  for (const pill of pills) expect(pill.closest("button")!.textContent).toMatch(/^\D+\d+/);
});

describe.each([
  { name: "the count on the bell", pills: () => [2, 12, 120].map(renderBell) },
  { name: "the count of a filter", pills: renderFilters },
])("$name", ({ pills }) => {
  it("stands in a pill of 16px", () => {
    expect(pills().map((pill) => layoutOf(pill).height)).toEqual([16, 16, 16]);
  });

  it("has mono digits", () => {
    for (const pill of pills()) expect([...pill.classList]).toContain("font-mono");
  });

  it("has only these classes for its size and for the place of the digits", () => {
    // The calculation below reads the height, the font size and the line
    // height. So a padding, a border or another alignment, which would also
    // move the digits, has to be in this list.
    // The stock Badge has more of them for an icon, and a count has no icon.
    for (const pill of pills()) {
      const classes = [...pill.classList].filter((c) => !/svg|data-\[icon=/.test(c));
      expect(classesThatSet(classes, LAYOUT).sort()).toEqual([...SHARED].sort());
      expect(stylesThatSet(pill, LAYOUT)).toEqual([]);
    }
  });

  it("has no other element around the number, which could have a line of its own", () => {
    // A text for a screen reader has no place in the line.
    for (const pill of pills()) expect(pill.querySelectorAll(":scope > :not(.sr-only)")).toHaveLength(0);
  });

  it("keeps the line as high as the pill, so that no part of a pixel can lift the digits", () => {
    for (const layout of pills().map(layoutOf)) expect(layout.lineHeight).toBe(layout.height);
  });

  // The calculation takes a digit as high as its cap height. The round top of a
  // digit can paint one more row: in the retro pack at scale 2 that is 0.25px
  // above the middle. In the other three cases the painted digits are exact.
  for (const [pack, file] of Object.entries(MONO)) {
    it.each([1, 2])(`has the cap height in the middle of the pill, ${pack} pack, on a screen of scale %i`, (scale) => {
      for (const pill of pills()) expect(offMiddle(layoutOf(pill), metricsOf(file), scale)).toBeCloseTo(0, 5);
    });
  }
});

it("draws the digits on the bell bold", () => {
  expect([...renderBell(2).classList]).toContain("font-bold");
});

describe("the calculation", () => {
  it("sees the old error: 10px digits on the line of the button around them", () => {
    // Painted pixels gave -0.50 and -0.75 (the round top of a digit adds a
    // part of a pixel that the cap height does not hold).
    const old = { height: 16, fontSize: 10, lineHeight: 10 * (1.25 / 0.875) };
    expect(offMiddle(old, metricsOf(MONO.neutral), 1)).toBeCloseTo(-0.5, 5);
    expect(offMiddle(old, metricsOf(MONO.neutral), 2)).toBeLessThan(-0.45);
  });
});

it("a badge with a label is no count, also with a number in its text and a height of its own", () => {
  const { container } = render(<Badge className="h-4">{`${12} results`}</Badge>);
  const label = [...container.querySelector('[data-slot="badge"]')!.classList];
  expect(label).toContain("h-4");
  // These stand in CountBadge and not in the stock Badge.
  for (const value of ["min-w-4", "text-micro", "leading-4"]) expect(label).not.toContain(value);
});

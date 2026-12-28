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
// font from the font file. The last part reads the source of the components. It
// knows the two shapes of a count that the application had, not each possible
// one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";

import { cleanup, render } from "@testing-library/react";
import { compile } from "tailwindcss";
import ts from "typescript";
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

const ROOT = process.cwd();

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

let compiled: Awaited<ReturnType<typeof compile>>;

beforeAll(async () => {
  const stylesheet = path.join(ROOT, "src/app/globals.css");
  const require = createRequire(path.join(ROOT, "package.json"));
  compiled = await compile(readFileSync(stylesheet, "utf8"), {
    base: path.dirname(stylesheet),
    loadStylesheet: async (id, base) => {
      if (!id.startsWith(".") && id !== "tailwindcss") return { path: id, base, content: "" };
      const file = id.startsWith(".") ? path.resolve(base, id) : require.resolve(id, { paths: [base] });
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
  });
});

/** The value of `property` that one class sets on the element itself, or undefined. */
function declared(css: string, className: string, property: string): string | undefined {
  const rule = css.match(new RegExp(`\\n\\s*\\.${className.replace(/[^\w-]/g, "\\\\\\$&")} \\{([^{}]*)\\}`))?.[1];
  return rule?.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`))?.[1];
}

/** Every property that one class sets, with its variants. */
function propertiesOf(css: string, className: string): string[] {
  const start = css.indexOf(`.${className.replace(/[^\w-]/g, "\\$&")} {`);
  if (start < 0) return [];
  let end = css.indexOf("{", start) + 1;
  for (let depth = 1; depth > 0; end += 1) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
  return [...css.slice(start, end).matchAll(/[{;}\s]([\w-]+):\s[^;{}]+;/g)].map((m) => m[1]!);
}

/** What moves the digits in the pill, or gives the pill or the digits a size. */
const LAYOUT = /^(?:(?:min-|max-)?(?:height|width|block-size|inline-size)|padding.*|font-size|line-height|border(?:-[a-z]+)?-width|align-.*|justify-.*|place-.*|display|box-sizing|flex-direction|zoom|transform|translate|scale|rotate|position|inset.*|top|bottom|margin(?:-top|-bottom|-block.*)?|letter-spacing|text-indent|text-box.*)$/;

/** The classes of a list that set one of these properties. */
function layoutClasses(classes: string[]): string[] {
  const css = compiled.build(classes);
  return classes.filter((c) => propertiesOf(css, c).some((property) => LAYOUT.test(property)));
}

/** A length in px: numbers in px or rem, a unitless factor, var() and calc(). */
function resolve(css: string, value: string): number {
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
  const all = [...pill.ownerDocument.querySelectorAll("*")].flatMap((el) => [...el.classList]);
  const css = compiled.build(all);
  const own = (el: Element, property: string, only = /./) => {
    // The last class that sets the property; the merge leaves one of each kind.
    const values = [...el.classList].filter((c) => only.test(c)).map((c) => declared(css, c, property));
    return values.filter((v): v is string => v !== undefined).at(-1);
  };
  const px = (value: string | undefined) => resolve(css, value ?? "0px");
  const fontSize = px(own(pill, "font-size"));
  let line: string | undefined;
  for (let el: Element | null = pill; el && line === undefined; el = el.parentElement) {
    // A `leading-*` class wins over the line height that a `text-*` size brings.
    line = own(el, "line-height", /^leading-/) ?? own(el, "line-height")?.replace("var(--tw-leading, ", "(").trim();
  }
  if (line === undefined) throw new Error("No line height on the pill or above it");
  const value = resolve(css, line);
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

it.each([
  [2, "2"],
  [12, "12"],
  [120, "99+"],
])("a count of %i draws %s on the bell", (count, text) => {
  expect(renderBell(count).textContent).toBe(text);
});

it("each filter with a count draws its number", () => {
  expect(renderFilters().map((pill) => pill.textContent)).toEqual(["2", "12", "120"]);
});

describe.each([
  // The place of the whole pill on the bell.
  { name: "the count on the bell", pills: () => [2, 12, 120].map(renderBell), place: ["absolute", "-top-1"] },
  { name: "the count of a filter", pills: renderFilters, place: [] },
])("$name", ({ pills, place }) => {
  it("stands in a pill of 16px", () => {
    expect(pills().map((pill) => layoutOf(pill).height)).toEqual([16, 16, 16]);
  });

  it("has mono digits", () => {
    for (const pill of pills()) expect([...pill.classList]).toContain("font-mono");
  });

  it("has only these classes for its place, its size and the place of the digits", () => {
    // The calculation below reads the height, the font size and the line
    // height. So a padding, a border, a shift or another alignment, which
    // would also move the digits, has to be in this list.
    // The stock Badge has more of them for an icon, and a count has no icon.
    for (const pill of pills()) {
      const classes = [...pill.classList].filter((c) => !/svg|data-\[icon=/.test(c));
      expect(layoutClasses(classes).sort()).toEqual([...SHARED, ...place].sort());
    }
  });

  it("holds the number alone and no style, which could also move the digits", () => {
    for (const pill of pills()) {
      expect(pill.getAttribute("style")).toBeNull();
      expect(pill.children).toHaveLength(0);
    }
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

describe("each count of the application", () => {
  /** The name of a number: `count`, `unreadCount`, `row.runCount`, `items.length`. */
  const NUMBER_NAME = /^(count|total|length|size|unread)$|(Count|Total|Length|Size|Unread)$/;
  const NUMBER_TEXT = /^\s*\d+\+?\s*$/;

  function findingsIn(file: string, text: string): { findings: string[]; counts: number } {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const findings: string[] = [];
    let counts = 0;

    /** The value of a name that a `const` of the same file holds. */
    const constants = new Map<string, ts.Node>();
    const collect = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
      ts.forEachChild(node, collect);
    };
    collect(source);

    /** The static class names of an element, also those that a `const` holds. */
    function classesOf(element: ts.JsxOpeningLikeElement): string[] {
      const classes: string[] = [];
      const seen = new Set<ts.Node>();
      const strings = (part: ts.Node) => {
        if (seen.has(part)) return;
        seen.add(part);
        if (ts.isStringLiteralLike(part)) classes.push(...part.text.split(/\s+/));
        const value = ts.isIdentifier(part) ? constants.get(part.text) : undefined;
        if (value) strings(value);
        ts.forEachChild(part, strings);
      };
      for (const attribute of element.attributes.properties) {
        if (ts.isJsxAttribute(attribute) && attribute.name.getText() === "className" && attribute.initializer) strings(attribute.initializer);
      }
      return classes;
    }

    /** True for an expression that gives a number, or a number with a plus sign. */
    function isNumber(value: ts.Expression, seen = new Set<ts.Node>()): boolean {
      if (seen.has(value)) return false;
      seen.add(value);
      if (ts.isNumericLiteral(value)) return true;
      if (ts.isStringLiteralLike(value)) return NUMBER_TEXT.test(value.text);
      if (ts.isParenthesizedExpression(value)) return isNumber(value.expression, seen);
      if (ts.isConditionalExpression(value)) return isNumber(value.whenTrue, seen) || isNumber(value.whenFalse, seen);
      if (ts.isBinaryExpression(value)) return isNumber(value.left, seen) || isNumber(value.right, seen);
      if (ts.isCallExpression(value)) {
        return ts.isPropertyAccessExpression(value.expression) && /^to(Locale)?String$/.test(value.expression.name.text)
          ? isNumber(value.expression.expression, seen)
          : value.expression.getText() === "String" && value.arguments.some((a) => isNumber(a, seen));
      }
      if (ts.isPropertyAccessExpression(value)) return NUMBER_NAME.test(value.name.text);
      if (!ts.isIdentifier(value)) return false;
      const constant = constants.get(value.text);
      return (
        NUMBER_NAME.test(value.text)
        || new RegExp(`\\b${value.text}\\??:\\s*number\\b`).test(text)
        || (constant !== undefined && ts.isExpression(constant) && isNumber(constant, seen))
      );
    }

    /** True for an element that shows a number and nothing else. A label is not a count. */
    function showsNumber(element: ts.JsxElement): boolean {
      const parts = element.children.filter((part) => !(ts.isJsxText(part) && !part.text.trim()));
      return parts.length > 0 && parts.every((part) =>
        ts.isJsxText(part) ? NUMBER_TEXT.test(part.text) : ts.isJsxExpression(part) && part.expression !== undefined && isNumber(part.expression));
    }

    const holdsElement = (node: ts.Node): boolean =>
      ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)
      || (ts.forEachChild(node, (child) => holdsElement(child) || undefined) ?? false);

    const visit = (node: ts.Node) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = opening.tagName.getText();
        const classes = classesOf(opening);
        const report = (message: string) =>
          findings.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} <${tag} ${classes.join(" ")}> ${message}`);
        if (tag === "CountBadge") {
          counts += 1;
          // The place of the whole pill is the one thing that a call site gives.
          const own = layoutClasses(classes).filter((c) => !(classes.includes("absolute") && /^(absolute|-?(top|bottom)-.*)$/.test(c)));
          if (own.length > 0) report(`gives a CountBadge its own size or moves its digits: ${own.join(" ")}`);
          if (opening.attributes.properties.some((a) => ts.isJsxSpreadAttribute(a) || a.name.getText() === "style")) {
            report("gives a CountBadge a style or properties that this test cannot read");
          }
          if (ts.isJsxElement(node) && node.children.some(holdsElement)) report("puts an element around the number of a CountBadge");
        } else if (ts.isJsxElement(node) && showsNumber(node)) {
          const badge = tag === "Badge" && classes.some((c) => /^(h|size)-/.test(c));
          const pill = ["rounded-full", "font-mono", "leading-none"].every((c) => classes.includes(c));
          if (badge || pill) report("builds the pill of a number: use CountBadge");
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return { findings, counts };
  }

  it("is a CountBadge that gets no size and no shift, and not one of the two shapes that were wrong before", () => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src/*.tsx", "packages/*.tsx"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => file && !/__tests__|\.test\.tsx$/.test(file) && file !== "src/components/count-badge.tsx");
    expect(files.length).toBeGreaterThan(100);

    const findings: string[] = [];
    const places: string[] = [];
    for (const file of files) {
      const text = readFileSync(path.join(ROOT, file), "utf8");
      if (!/<(CountBadge|Badge)\b|rounded-full/.test(text)) continue;
      const result = findingsIn(file, text);
      findings.push(...result.findings);
      if (result.counts > 0) places.push(file);
    }
    expect(findings).toEqual([]);
    expect(places).toEqual(expect.arrayContaining([
      "packages/notifications/src/notifications-provider.tsx",
      "src/app/notifications/notifications-feed.tsx",
    ]));
  });

  const count = (jsx: string, before = "") => findingsIn("x.tsx", `${before}; const x = ${jsx};`).findings.length;

  it.each([
    ["the old bell", '<Badge className="absolute h-4 min-w-4 px-1 font-mono text-badge-xs">{total > 99 ? "99+" : total}</Badge>'],
    ["the old bell of the test page", '<Badge className="absolute h-4 min-w-4 px-1 font-mono text-badge-xs">2</Badge>'],
    ["the old filter", '<span className={cn("ml-1.5 rounded-full px-1.5 py-px font-mono text-badge-xs leading-none", tone)}>{value}</span>', "type Props = { value: number }"],
    ["a badge with a fixed height and the length of a list", '<Badge className="h-4">{rows.length}</Badge>'],
    ["a badge with a fixed height and a number behind a name", '<Badge className="h-4">{shown}</Badge>', "const shown = Math.random() > 1 ? 1 : 2"],
  ])("is found when it is built by hand: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(1);
  });

  it.each([
    ["a padding", '<CountBadge className="pt-px">{count}</CountBadge>'],
    ["a height", '<CountBadge className={cn("ml-1", wide && "h-5")}>{count}</CountBadge>'],
    ["a class behind a name", "<CountBadge className={CLASS}>{count}</CountBadge>", 'const CLASS = "translate-y-px"'],
    ["a style", "<CountBadge style={{ paddingTop: 2 }}>{count}</CountBadge>"],
    ["properties of another object", "<CountBadge {...props}>{count}</CountBadge>"],
    ["an element around the number", '<CountBadge><span className="relative top-px">{count}</span></CountBadge>'],
  ])("is found when a call site moves its digits: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(1);
  });

  it.each([
    ["the place, the colours and the weight", '<CountBadge className="absolute -top-1 ml-1.5 bg-muted font-medium">{count}</CountBadge>'],
    ["a label with a fixed height", '<Badge variant="outline" className="h-4 font-mono text-badge-2xs">{mode}</Badge>', "const modes: string[] = []"],
    ["a label with a smallest width", '<Badge className="h-4 min-w-4 font-mono">{row.label}</Badge>'],
    ["a label in a round pill", '<span className="rounded-full font-mono leading-none">{status}</span>'],
    ["a number in a sentence", '<Badge className="h-4">{count} results</Badge>'],
    ["a number in the stock badge", "<Badge>{count}</Badge>"],
  ])("is not found by mistake: %s", (_, jsx, before?: string) => {
    expect(count(jsx, before)).toBe(0);
  });
});

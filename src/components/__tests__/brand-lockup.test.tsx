// @vitest-environment jsdom
//
// The Cinatra lockup: the space between the mark and the word, and the size of
// the word beside the mark (cinatra#7934).
//
//   pnpm exec vitest run src/components/__tests__/brand-lockup.test.tsx
//
// The lockup was wrong once because its numbers were placed by hand: 0.328 of
// the mark height stood between the INK of the two parts. The rule puts it
// between two BOXES of the same height, and the box of the word has a clear
// space around its letters. So this test does not repeat the numbers of
// CINATRA_LOCKUP. It calculates the painted ink from the path data, and the
// placement from the rule.

import { readFileSync } from "node:fs";
import path from "node:path";

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { BrandMark } from "@/components/brand-mark";
import { CINATRA_LOCKUP, CINATRA_LOGO, CINATRA_WORDMARK } from "@/lib/cinatra-brand";

import { classesThatSet, compileStylesheet, RESIZE, TINT } from "./compiled-stylesheet";

beforeAll(compileStylesheet);
afterEach(cleanup);

const ROOT = process.cwd();

type Ink = { left: number; top: number; right: number; bottom: number };

/** The ink box of a path. The logo paths hold absolute M, L and Z only. */
function inkOf(d: string): Ink {
  expect(d.replace(/[MLZ\d\s.-]/g, "")).toBe("");
  const points = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  const xs = points.map((p) => p[0]!);
  const ys = points.map((p) => p[1]!);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/** The C: the part of the word that starts furthest to the left. */
function inkOfC(word: string): Ink {
  const parts = word.split("M").slice(1).map((part) => inkOf(`M${part}`));
  return parts.reduce((first, part) => (part.left < first.left ? part : first));
}

function boxOf(viewBox: string) {
  const [x, y, width, height] = viewBox.split(" ").map(Number) as [number, number, number, number];
  return { x, y, width, height };
}

function scaleOf(transform: string): number {
  return Number(/^scale\(([\d.]+)\)$/.exec(transform)?.[1]);
}

function translateOf(transform: string) {
  const m = /^translate\((-?[\d.]+) (-?[\d.]+)\)$/.exec(transform);
  return { x: Number(m?.[1]), y: Number(m?.[2]) };
}

/** What a person sees of a drawn lockup, as shares of the height of the mark. */
function paintedShares(lockup: { mark: string; markTransform: string; word: string; wordTransform: string }) {
  const scale = scaleOf(lockup.markTransform);
  const move = translateOf(lockup.wordTransform);
  const mark = inkOf(lockup.mark);
  const word = inkOf(lockup.word);
  const c = inkOfC(lockup.word);
  const height = (mark.bottom - mark.top) * scale;
  return {
    height,
    gap: (word.left + move.x - mark.right * scale) / height,
    c: (c.bottom - c.top) / height,
    word: (word.right - word.left) / height,
    /** The middle of the C minus the middle of the mark. */
    middle: ((c.top + c.bottom) / 2 + move.y - ((mark.top + mark.bottom) / 2) * scale) / height,
  };
}

/**
 * The painted shares of the decided logo, calculated from its master drawings
 * (0.4388, 0.7723, 3.7426). The masters are not in this repository, so the
 * shares stand here as numbers.
 */
const DECIDED = { gap: 0.439, c: 0.772, word: 3.743 };

function expectDecidedShares(shares: ReturnType<typeof paintedShares>) {
  expect(shares.gap).toBeCloseTo(DECIDED.gap, 2);
  expect(shares.c).toBeCloseTo(DECIDED.c, 2);
  expect(shares.word).toBeCloseTo(DECIDED.word, 2);
  expect(Math.abs(shares.middle)).toBeLessThan(0.005);
}

describe("the lockup data (packages/design/src/brand/logo.ts)", () => {
  it("paints the word at the decided distance and size", () => {
    expectDecidedShares(
      paintedShares({
        mark: CINATRA_LOGO.mark,
        markTransform: CINATRA_LOCKUP.markTransform,
        word: CINATRA_WORDMARK.path,
        wordTransform: CINATRA_LOCKUP.wordmarkTransform,
      }),
    );
  });

  it("is the result of the rule: two boxes of the same height, 0.328 of it apart", () => {
    expect(CINATRA_LOCKUP.boxGap).toBe(0.328);
    const mark = boxOf(CINATRA_LOGO.viewBox);
    const word = boxOf(CINATRA_WORDMARK.box);
    const ink = inkOf(CINATRA_WORDMARK.path);
    const move = translateOf(CINATRA_LOCKUP.wordmarkTransform);
    expect(scaleOf(CINATRA_LOCKUP.markTransform)).toBeCloseTo(word.height / mark.height, 4);
    expect(move.x).toBeCloseTo(word.height * (1 + CINATRA_LOCKUP.boxGap) - word.x, 1);
    expect(move.y).toBeCloseTo(-word.y, 5);
    expect(CINATRA_LOCKUP.height).toBe(word.height);
    expect(CINATRA_LOCKUP.width).toBeCloseTo(move.x + ink.right, 1);
    expect(CINATRA_LOCKUP.viewBox).toBe(`0 0 ${CINATRA_LOCKUP.width} ${CINATRA_LOCKUP.height}`);
    // The clear space of the word box is the same on each side.
    const right = word.x + word.width;
    const bottom = word.y + word.height;
    for (const space of [ink.left - word.x, ink.top - word.y, right - ink.right, bottom - ink.bottom]) {
      expect(space).toBeCloseTo(10, 1);
    }
  });

  it("names the top and the height of the C that the path draws", () => {
    const c = inkOfC(CINATRA_WORDMARK.path);
    expect(CINATRA_LOCKUP.capTop).toBeCloseTo(c.top + translateOf(CINATRA_LOCKUP.wordmarkTransform).y, 5);
    expect(CINATRA_LOCKUP.cap).toBeCloseTo(c.bottom - c.top, 5);
  });
});

/** The svg that the component drew. */
function svgOf(node: React.ReactElement): SVGSVGElement {
  return render(node).container.querySelector("svg")!;
}

/** The shape that an svg draws: its box, and each path with the transforms and the fill rule that reach it. */
function shapeOf(svg: Element) {
  return {
    viewBox: svg.getAttribute("viewBox"),
    paths: [...svg.querySelectorAll("path")].map((part) => {
      const chain: Element[] = [];
      for (let el: Element | null = part; el && el !== svg.parentElement; el = el.parentElement) chain.push(el);
      return {
        d: part.getAttribute("d"),
        transforms: chain.map((el) => el.getAttribute("transform")).filter(Boolean),
        fillRule: chain.map((el) => el.getAttribute("fill-rule")).find(Boolean),
      };
    }),
  };
}

describe("BrandMark", () => {
  /**
   * The attributes that change the drawing. The others name the svg for a
   * person or for a tool, and the fill rule has a test of its own.
   */
  function drawingAttributes(element: Element): string[] {
    return [...element.attributes].map((a) => a.name).filter((name) => !/^(aria-.*|data-.*|id|role|focusable|xmlns|fill-rule)$/.test(name)).sort();
  }

  /** What the component drew: the painted shares, and the height of the mark in CSS px. */
  function drawn(node: React.ReactElement) {
    const svg = svgOf(node);
    const parts = [...svg.children].filter((child) => !["title", "desc"].includes(child.tagName));
    expect(parts.map((part) => part.tagName)).toEqual(["path", "path"]);
    // The calculation reads these attributes. Another one (a style, a
    // transform, an opacity) or a class could change the size or the look.
    expect(drawingAttributes(svg)).toEqual(["class", "fill", "height", "viewBox", "width"]);
    for (const part of parts) expect(drawingAttributes(part)).toEqual(["d", "transform"]);
    for (const list of [RESIZE, TINT, /^(width|height)$/]) expect(classesThatSet(svg.classList, list)).toEqual([]);
    expect(svg.getAttribute("viewBox")).toBe(CINATRA_LOCKUP.viewBox);
    const [mark, word] = parts as [Element, Element];
    const shares = paintedShares({
      mark: mark.getAttribute("d")!,
      markTransform: mark.getAttribute("transform")!,
      word: word.getAttribute("d")!,
      wordTransform: word.getAttribute("transform")!,
    });
    const box = boxOf(svg.getAttribute("viewBox")!);
    const pxPerUnit = Number(svg.getAttribute("width")) / box.width;
    // The svg has the proportions of its viewBox, so the lockup is not squeezed.
    expect(Number(svg.getAttribute("height")) / box.height).toBeCloseTo(pxPerUnit, 5);
    return { shares, markPx: shares.height * pxPerUnit };
  }

  it("draws the decided lockup", () => {
    expectDecidedShares(drawn(<BrandMark />).shares);
  });

  it.each([
    ["ink", "text-foreground"],
    ["paper", "text-background"],
  ] as const)("draws the tone %s in one colour, %s", (tone, color) => {
    const svg = svgOf(<BrandMark tone={tone} />);
    expect(classesThatSet(svg.classList, /^color$/)).toEqual([color]);
    expect(svg.getAttribute("fill")).toBe("currentColor");
  });

  it("cuts the hat out of the disc and the holes out of the letters", () => {
    expect(shapeOf(svgOf(<BrandMark />)).paths.map((part) => part.fillRule)).toEqual(["evenodd", "evenodd"]);
  });

  it("does not cut the last letter, which ends at the edge of the svg", () => {
    expect([...svgOf(<BrandMark />).classList]).toContain("overflow-visible");
  });

  // 28 is the size in the sidebar, 30 the one above a form.
  it.each([
    [undefined, 26.3],
    [28, 26.3],
    [30, 28.2],
  ])("size %s sets the height of the mark, %spx, and not the size of the word", (size, markPx) => {
    expect(drawn(<BrandMark size={size} />).markPx).toBeCloseTo(markPx, 1);
  });
});

// Each of these files has a colour of its own, so the test compares the shape.
describe("the copies that cannot import the data", () => {
  /** True when one svg of the file draws exactly this shape. A boolean, so that a failure does not print the paths. */
  function holds(file: string, shape: ReturnType<typeof shapeOf>): boolean {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    const svgs = new DOMParser().parseFromString(text, "image/svg+xml").querySelectorAll("svg");
    return [...svgs].some((svg) => JSON.stringify(shapeOf(svg)) === JSON.stringify(shape));
  }

  it.each(["assets/architecture.svg", "assets/logo.svg"])("%s holds the shape of the lockup that BrandMark draws", (file) => {
    expect(holds(file, shapeOf(svgOf(<BrandMark />)))).toBe(true);
  });

  it.each(["packages/design/src/brand/icon.svg", "src/app/icon.svg"])("%s holds the shape of the mark", (file) => {
    const mark = { d: CINATRA_LOGO.mark, transforms: [], fillRule: CINATRA_LOGO.fillRule };
    expect(holds(file, { viewBox: CINATRA_LOGO.viewBox, paths: [mark] })).toBe(true);
  });
});

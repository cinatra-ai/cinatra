// The shared data of the Cinatra lockup, the markup of BrandMark and the text
// of the four SVG copies (cinatra#7934).
//
// This test compares numbers and text. It does not measure what a browser draws.

import { readFileSync } from "node:fs";
import path from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BrandMark } from "@/components/brand-mark";
import { CINATRA_LOCKUP, CINATRA_LOGO, CINATRA_WORDMARK } from "@/lib/cinatra-brand";

/** The text with a short name in place of the two long paths of the shared data. */
const short = (text: string) => text.replace(CINATRA_LOGO.mark, "MARK").replace(CINATRA_WORDMARK.path, "WORD");

describe("the shared logo data", () => {
  it("has exactly these numbers for the lockup, and these boxes for the mark and the word", () => {
    expect(CINATRA_LOCKUP).toEqual({
      viewBox: "0 0 467.36 90.2",
      width: 467.36,
      height: 90.2,
      boxGap: 0.328,
      markTransform: "scale(0.46979)",
      wordmarkTransform: "translate(125.69 79)",
      capTop: 10.5,
      cap: 69.66,
    });
    expect(CINATRA_LOGO.viewBox).toBe("0 0 192 192");
    expect(CINATRA_WORDMARK.viewBox).toBe("4.09 -68.99 337.58 70.15");
    expect(CINATRA_WORDMARK.box).toBe("-5.9 -79 357.6 90.2");
  });

  it("has the transforms that follow from two boxes of the same height with a gap of 0.328 of it", () => {
    const height = 90.2;
    expect(CINATRA_LOCKUP.markTransform).toBe(`scale(${(height / 192).toFixed(5)})`);
    expect(CINATRA_LOCKUP.wordmarkTransform).toBe(`translate(${(height + 0.328 * height + 5.9).toFixed(2)} 79)`);
  });
});

describe("BrandMark", () => {
  it("renders exactly this markup: the viewBox, and the two paths with their transforms", () => {
    expect(short(renderToStaticMarkup(<BrandMark />))).toBe(
      '<svg role="img" aria-label="Cinatra" width="136.37378270509979" height="26.32" viewBox="0 0 467.36 90.2"'
        + ' fill="currentColor" fill-rule="evenodd" class="inline-block overflow-visible align-middle text-foreground">'
        + '<path d="MARK" transform="scale(0.46979)"></path><path d="WORD" transform="translate(125.69 79)"></path></svg>',
    );
  });

  it("has the height 28.2 for the size 30", () => {
    expect(renderToStaticMarkup(<BrandMark size={30} />)).toContain(' height="28.2" ');
  });
});

describe("the text of the SVG copies", () => {
  const read = (file: string) => short(readFileSync(path.join(process.cwd(), file), "utf8"));

  it.each(["assets/architecture.svg", "assets/logo.svg"])("%s contains the viewBox and the two paths with their transforms", (file) => {
    expect(read(file)).toContain('viewBox="0 0 467.36 90.2"');
    expect(read(file)).toContain('<path transform="scale(0.46979)" d="MARK"/>');
    expect(read(file)).toContain('<path transform="translate(125.69 79)" d="WORD"/>');
  });

  it.each(["packages/design/src/brand/icon.svg", "src/app/icon.svg"])("%s contains the viewBox and the path of the mark", (file) => {
    expect(read(file)).toContain('viewBox="0 0 192 192"');
    expect(read(file)).toContain('<path fill-rule="evenodd" d="MARK"/>');
  });
});

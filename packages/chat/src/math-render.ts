// KaTeX is imported statically because it's small (~60KB min+gzip including the
// core renderer, without the full font set which is served via CSS). If this
// turns into a perf issue we can switch to dynamic import later.
import katex from "katex";

import { escapeHtml } from "@cinatra-ai/agents/markdown-render-core";

/** The formulas taken out of a text: how each is drawn and how it was written. */
export type KeptMath = { mark: string; formulas: { html: string; source: string }[] };

const DISPLAY_RE = /\$\$([\s\S]+?)\$\$/g;
// Conservative inline pattern: requires a boundary char before $, non-space
// inner content containing at least one LaTeX-ish char, and a boundary char after.
const INLINE_RE = /(^|[\s(\[{,>])\$(?=\S)([^\n$]{1,500}?[\\_^{}][^\n$]{0,500}?)(?<=\S)\$(?=$|[\s)\].,!?:;<])/g;

function renderMath(src: string, displayMode: boolean): string {
  try {
    return katex.renderToString(src, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      output: "html",
    });
  } catch {
    // Last-resort fallback: escape and return original source
    const escaped = src.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return displayMode
      ? `<pre class="my-3 rounded-lg border border-line bg-surface-muted p-3 text-xs font-mono text-foreground">${escaped}</pre>`
      : `<code class="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-mono text-foreground">${escaped}</code>`;
  }
}

/**
 * A name that the text does not hold, so nothing a person writes is taken for a
 * placeholder. The renderer drops characters from some values (spaces from an
 * address, all but letters, digits and hyphens from a language), so the name may
 * not come about that way either.
 */
export function unusedMark(name: string, text: string): string {
  const letters = text.replace(/[^a-zA-Z0-9-]/g, "");
  let n = 0;
  while (letters.includes(`${name}${n}`)) n += 1;
  return `${name}${n}`;
}

/**
 * Preprocess text by replacing math fragments with placeholders and returning
 * what they stand for. Intended to run BEFORE marked parses the text.
 * `restoreKept` puts back what the caller took out of the text, for a formula
 * that holds such a part.
 */
export function preprocessMath(
  text: string,
  mark = unusedMark("MATH", text),
  restoreKept: (src: string) => string = (src) => src,
): { text: string; math: KeptMath } {
  const math: KeptMath = { mark, formulas: [] };
  const keep = (written: string, src: string, displayMode: boolean) => {
    const drawn = renderMath(restoreKept(src).trim(), displayMode);
    const html = displayMode ? `<div class="my-3 overflow-x-auto">${drawn}</div>` : drawn;
    // An inline formula can hold a display formula that is already taken out.
    const source = restoreKept(written).replace(placeholderRe(mark), (_m, _d, index: string) => math.formulas[Number(index)]!.source);
    math.formulas.push({ html, source });
    return `%%${mark}_${math.formulas.length - 1}_E%%`;
  };

  // Display math first (greedier marker), so $$ does not interfere with $ inline.
  let result = text.replace(DISPLAY_RE, (written: string, src: string) => keep(written, src, true));

  result = result.replace(
    INLINE_RE,
    (written: string, pre: string, src: string) => `${pre}${keep(written.slice(pre.length), src, false)}`,
  );

  return { text: result, math };
}

/**
 * A placeholder as it stands in the HTML: as it is, URL-encoded (the source of a
 * code block), or cut down to letters, digits and hyphens (its language).
 */
function placeholderRe(mark: string): RegExp {
  return new RegExp(`(%%|%25%25|)${mark}_?(\\d+)_?E\\1`, "g");
}

/**
 * Puts the formulas into the finished HTML, in one pass. A formula is drawn only
 * where the renderer wrote TEXT. Inside a tag, so in the value of any attribute,
 * its source stands as it was written, in the encoding of the value. A tag ends at
 * its first `>`: the renderer escapes `<`, `>` and quotes in every value.
 */
export function restoreMath(html: string, { mark, formulas }: KeptMath): string {
  if (formulas.length === 0) return html;
  const inAttribute = placeholderRe(mark);
  return html.replace(new RegExp(`<[^<>]*>|%%${mark}_(\\d+)_E%%`, "g"), (part: string, index?: string) => {
    if (index !== undefined) return formulas[Number(index)]!.html;
    return part.replace(inAttribute, (_m, delimiter: string, i: string) => {
      const { source } = formulas[Number(i)]!;
      if (delimiter === "%%") return escapeHtml(source);
      // Half of a character pair has no URL encoding.
      return delimiter ? encodeURIComponent(source.replace(/\p{Surrogate}/gu, "\ufffd")) : source.replace(/[^a-zA-Z0-9-]/g, "");
    });
  });
}

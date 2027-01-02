// KaTeX is imported statically because it's small (~60KB min+gzip including the
// core renderer, without the full font set which is served via CSS). If this
// turns into a perf issue we can switch to dynamic import later.
import katex from "katex";

/** Puts a marker in the place of `match`. `draw` gets the match as it was written. */
type Mark = (match: string, offset: number, source: string, draw: (written: string) => { html: string }) => string;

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
 * Put a marker in the place of each formula. Intended to run BEFORE marked
 * parses the text.
 */
export function preprocessMath(text: string, mark: Mark): string {
  // Display math first (greedier marker), so $$ does not interfere with $ inline.
  return text
    .replace(DISPLAY_RE, (match: string, _src: string, offset: number, source: string) =>
      mark(match, offset, source, (written) => ({
        html: `<div class="my-3 overflow-x-auto">${renderMath(written.slice(2, -2).trim(), true)}</div>`,
      })),
    )
    .replace(INLINE_RE, (match: string, pre: string, _src: string, offset: number, source: string) =>
      pre + mark(match.slice(pre.length), offset + pre.length, source, (written) => ({ html: renderMath(written.slice(1, -1).trim(), false) })),
    );
}

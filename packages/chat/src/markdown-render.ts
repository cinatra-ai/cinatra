// Markdown renderer for chat assistant/tool output.
//
// Extracted from chat-page.tsx so the renderer can be unit-tested in isolation
// (chat-page.tsx pulls in app-only `@/` aliases that a package-level test
// harness cannot resolve). The rendered HTML is injected via
// dangerouslySetInnerHTML and the source is UNTRUSTED — assistant output is
// prompt-injectable, tool output is remote-controlled, and stored/shared
// threads replay arbitrary past content — so every interpolation here must
// escape text and scheme-allowlist URLs.
import { Tokenizer, type Tokens } from "marked";
// THE RENDERER ITSELF MOVED (cinatra#2934, W5c). The per-run prompt window has
// to draw the same assistant prose /chat draws, and `@cinatra-ai/chat` depends
// on `@cinatra-ai/agents` — so the shared half lives one package DOWN, where
// both surfaces may reach it, and /chat supplies the parts only /chat has.
import {
  createCoreMarked,
  escapeHtml,
  normalizeCoreMarkdown,
  stripEmptyParagraphs,
} from "@cinatra-ai/agents/markdown-render-core";
// THE TABLE'S CELL GRAMMAR MOVED WITH THE RENDERER (cinatra#3230, forward merge
// of origin/main). The four names below are the deterministic reader that
// decides a column's alignment; they are defined beside the table renderer that
// is their only caller, and re-exported here so /chat's own suite reads them
// where it always has.
export {
  cellPlainText,
  isNumericCellText,
  isTimestampCellText,
  resolveColumnRightAligned,
} from "@cinatra-ai/agents/markdown-render-core";
import { getHighlightedSync, type ThemeName } from "./syntax-highlight";
import { preprocessMath, restoreMath, unusedMark } from "./math-render";
// The chart PAYLOAD schema + validator are host-owned and live in the shared
// protocol contract (epic #1620 AC2); the `chart` renderable-view COMPONENT is
// extension-provided (@cinatra-ai/chart-artifact via the generated cinatra.views
// map). This detector stays host-side and never imports the extension.
import { validateChart, type ChartSpec } from "@cinatra-ai/agent-ui-protocol/renderable-views/chart";

function createMarkedInstance(theme: ThemeName = "github-light", appLinksInNewTab = false) {
  return createCoreMarked({
    code({ text, lang }: Tokens.Code) {
      // Escape HTML to prevent XSS — text from LLM is untrusted.
      const escaped = escapeHtml(text);
      const safeLang = lang ? lang.replace(/[^a-zA-Z0-9-]/g, "") : "";

      // Copy button SVG — reused on both sync-hit and placeholder paths.
      // audit-allow: markdown-content
      const copyBtn = `<button type="button" data-action="copy-code" class="chat-code-copy absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity rounded p-1 text-muted-foreground hover:text-foreground hover:bg-surface-muted" title="Copy code"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" class="h-3.5 w-3.5"><rect x="5.5" y="5.5" width="7" height="7" rx="1"/><path d="M3.5 10.5V4a1 1 0 0 1 1-1h6.5"/></svg></button>`;

      // Sync cache hit — inject highlighted HTML directly.
      const cachedHtml = getHighlightedSync(text, safeLang || "text", theme);
      if (cachedHtml) {
        return `<div class="chat-code-block relative group my-3 rounded-lg overflow-hidden border border-line">${cachedHtml}${copyBtn}</div>`;
      }

      // Cache miss — emit fallback pre+code block and mark for async hydration.
      // URL-encode the raw source as the data attribute value (UTF-safe, no btoa needed).
      const encodedCode = encodeURIComponent(text);
      return `<div class="chat-code-block relative group my-3 rounded-lg overflow-hidden border border-line" data-shiki-code="${encodedCode}" data-shiki-lang="${safeLang}" data-shiki-theme="${theme}"><pre class="overflow-x-auto whitespace-pre bg-surface-muted p-4 text-reading leading-relaxed font-mono text-foreground"><code>${escaped}</code></pre>${copyBtn}</div>`;
    },
    // /chat pages a long table and listens for these buttons; the run window
    // draws neither, which is why the page size is surface-supplied and not
    // built in. The table's own header strip, copy and download controls are
    // GONE with cinatra#3230 — the drawing gives an assistant turn's table no
    // chrome of its own — so nothing is supplied for them any more.
    tablePageSize: 25,
    appLinksInNewTab,
  });
}

// The address of a link and its title, as markdown writes them: `(address "title")`,
// with round brackets in the address up to six deep.
const ADDRESS_CHAR = String.raw`\\[^\s]|[^\s()\\]`;
const ADDRESS = Array.from({ length: 6 }).reduce<string>(
  (inner) => String.raw`${ADDRESS_CHAR}|\((?:${inner})*\)`,
  ADDRESS_CHAR,
);
// A title ends at the paragraph's end at the latest.
const NO_BLANK_LINE = String.raw`(?!\n[ \t]*\n)`;
const TITLE = [`"(?:X[^"\\\\])*"`, `'(?:X[^'\\\\])*'`, String.raw`\((?:X[^()\\])*\)`]
  .join("|")
  .replaceAll("X", String.raw`\\[\s\S]|${NO_BLANK_LINE}`);
const TARGET = String.raw`(?:<(?:\\.|[^\n<>\\])*>|(?:${ADDRESS})+)(?:(?:[ \t]*\n)?[ \t]*(?<=\s)(?:${TITLE}))?`;
const LINK_TARGET = String.raw`(?<=\])\(\s*${TARGET}\s*\)`;
const LINK_TARGET_RE = new RegExp(LINK_TARGET, "g");
const WEB_OR_MAIL = String.raw`(?:https?:\/\/|mailto:)`;
// The target of a link or an image, the line of a reference, an address in <>.
// A line such as `[1]: $$x$$` is a labelled formula: a reference counts only when
// an address the renderer links (`safeHref`) follows.
const KEPT_RE = new RegExp(
  [
    LINK_TARGET,
    String.raw`^[ >]*\[[^\]\n]+\]:[ \t]*(?=<?(?:[/#?]|\.\.?\/|${WEB_OR_MAIL}))${TARGET}(?=[ \t]*$)`,
    String.raw`(?<=<)${WEB_OR_MAIL}[^\s<>]*(?=>)`,
  ].join("|"),
  "gim",
);

/**
 * Takes the targets of links out of the text, so that no step between here and
 * the markdown parser rewrites them. They are not prose: a `$$` in an address is
 * no formula, and a bullet in a title starts no list. `restore` puts them back
 * as they were written, wherever they stand.
 */
function keepLinkTargets(text: string) {
  const mark = unusedMark("KEEP", text);
  const kept: string[] = [];
  const out = text.replace(KEPT_RE, (written) => {
    kept.push(written);
    // An inline formula is known by one of these characters: the mark shows
    // whether the part it stands for holds one.
    return `%%${mark}-${/[\\_^{}]/.test(written) ? "_" : ""}${kept.length - 1}%%`;
  });
  const markRe = new RegExp(`%%${mark}-_?(\\d+)%%`, "g");
  return { text: out, restore: (src: string) => src.replace(markRe, (_m, index: string) => kept[Number(index)]!) };
}

/**
 * The parser splits a table row at every bare pipe, one in a link's target too.
 * The pipe is escaped here, where the parser has found a table, and not before:
 * the same line in a code block is no row.
 */
function readTable(this: Tokenizer, src: string): Tokens.Table | undefined {
  const raw = this.rules.block.table.exec(src)?.[0];
  if (raw === undefined) return undefined;
  const escaped = raw.replace(LINK_TARGET_RE, (target) => target.replace(/(?<!\\)\|/g, "\\|"));
  const token = Tokenizer.prototype.table.call(this, escaped);
  // `raw` tells the parser how much of the text the table took.
  return token && { ...token, raw };
}

export function renderMarkdown(
  text: string,
  theme: ThemeName,
  /** The embedded conversation: an app page must not open inside the frame. */
  appLinksInNewTab = false,
) {
  const md = createMarkedInstance(theme, appLinksInNewTab);
  md.use({ tokenizer: { table: readTable } });

  // Strip mermaid fenced blocks so marked never sees them — they are rendered
  // separately as MermaidBlock React components beside the markdown HTML.
  // Also strip [chart:{...}] embeds and ```chart``` fenced blocks — rendered
  // separately as ChartEmbed components.
  const stripped = stripChartEmbeds(
    text
      .replace(/```mermaid\n[\s\S]*?```/g, "")
      .replace(/```chart\n[\s\S]*?```/g, ""),
  );

  // Pre-process: strip widget/confirm markers.
  let cleaned = stripped
    .replace(/\[widget:[a-z0-9.-]+:[a-f0-9-]{36}\]/gi, "")
    .replace(/\[confirm-[a-z_-]+:[a-f0-9-]{36}\]/gi, "");

  const kept = keepLinkTargets(cleaned);

  // Pre-process math: replace $$...$$ and $...$ with placeholders before marked
  // parses, so marked does not interfere with $ or \ escaping inside LaTeX.
  const { text: mathProcessed, placeholders: mathPlaceholders } = preprocessMath(
    kept.text,
    unusedMark("MATH", cleaned),
    kept.restore,
  );
  cleaned = mathProcessed;

  // The model-output shape fixes are the same on every surface, so they are
  // stated once beside the renderer.
  cleaned = kept.restore(normalizeCoreMarkdown(cleaned));

  let html = md.parse(cleaned, { async: false }) as string;

  // Restore math placeholders (KaTeX HTML) after marked processing.
  html = restoreMath(html, mathPlaceholders);

  // Remove empty paragraphs.
  html = stripEmptyParagraphs(html);

  return html;
}

// Maximum payload size (bytes) accepted from a single [chart:...] embed.
// Prevents the UI from freezing on a maliciously large JSON blob from the LLM.
const CHART_PAYLOAD_MAX_BYTES = 20_000;

export type DetectedChart = { spec: ChartSpec | null; raw: string };

/**
 * Balanced-bracket scan for [chart:{...}] embeds.
 *
 * Rationale: a simple regex like /\[chart:(.*?)\]/g would fail whenever the
 * JSON value itself contains a `]` character (e.g. arrays). Instead we walk
 * character-by-character, tracking the depth of `{` / `}` pairs so we know
 * exactly where the JSON object ends and can then expect the closing `]`.
 *
 * Security: untrusted LLM output — validateChart() is called on every result;
 * results are never passed to dangerouslySetInnerHTML.
 */
export function detectCharts(text: string): DetectedChart[] {
  const results: DetectedChart[] = [];

  // Also detect ```chart\n{...}\n``` fenced code blocks emitted by LLMs.
  const codeBlockRegex = /```chart\n([\s\S]*?)\n```/g;
  let codeMatch: RegExpExecArray | null;
  while ((codeMatch = codeBlockRegex.exec(text)) !== null) {
    const raw = codeMatch[0];
    const jsonPayload = codeMatch[1].trim();
    if (jsonPayload.length > CHART_PAYLOAD_MAX_BYTES) {
      results.push({ spec: null, raw });
    } else {
      let parsed: unknown = null;
      try { parsed = JSON.parse(jsonPayload); } catch { /* invalid json */ }
      results.push({ spec: parsed !== null ? validateChart(parsed) : null, raw });
    }
  }

  const PREFIX = "[chart:";
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const start = text.indexOf(PREFIX, searchFrom);
    if (start === -1) break;

    const jsonStart = start + PREFIX.length;
    if (text[jsonStart] !== "{") {
      searchFrom = start + 1;
      continue;
    }

    // Walk forward tracking brace depth.
    let depth = 0;
    let i = jsonStart;
    let jsonEnd = -1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          jsonEnd = i;
          break;
        }
      }
      i++;
    }

    if (jsonEnd === -1) {
      searchFrom = start + 1;
      continue;
    }

    // Expect ']' immediately after the closing '}'.
    if (text[jsonEnd + 1] !== "]") {
      searchFrom = jsonEnd + 1;
      continue;
    }

    const raw = text.slice(start, jsonEnd + 2); // includes "[chart:" ... "}]"
    const jsonPayload = text.slice(jsonStart, jsonEnd + 1);

    if (jsonPayload.length > CHART_PAYLOAD_MAX_BYTES) {
      results.push({ spec: null, raw });
    } else {
      let parsed: unknown = null;
      try { parsed = JSON.parse(jsonPayload); } catch { /* invalid json */ }
      results.push({ spec: parsed !== null ? validateChart(parsed) : null, raw });
    }

    searchFrom = jsonEnd + 2;
  }

  return results;
}

/**
 * Strips all [chart:{...}] embeds from a string using the same balanced-bracket
 * walker as detectCharts(). Used inside renderMarkdown() so the raw JSON never
 * appears in the HTML output.
 */
function stripChartEmbeds(text: string): string {
  const charts = detectCharts(text);
  let result = text;
  // Replace in reverse order so indices stay valid.
  for (let i = charts.length - 1; i >= 0; i--) {
    result = result.replace(charts[i].raw, "");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Mermaid block detection (moved unchanged from chat-page.tsx, cinatra#918 —
// beside detectCharts: both scan assistant content for renderable embeds and
// both are only needed behind the lazy message-view boundary)
// ---------------------------------------------------------------------------

export type MermaidSource = { source: string };

export function detectMermaidBlocks(text: string): MermaidSource[] {
  const blocks: MermaidSource[] = [];
  const re = /```mermaid\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    blocks.push({ source: m[1].trim() });
  }
  return blocks;
}


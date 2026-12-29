// Markdown renderer for chat assistant/tool output.
//
// Extracted from chat-page.tsx so the renderer can be unit-tested in isolation
// (chat-page.tsx pulls in app-only `@/` aliases that a package-level test
// harness cannot resolve). The rendered HTML is injected via
// dangerouslySetInnerHTML and the source is UNTRUSTED — assistant output is
// prompt-injectable, tool output is remote-controlled, and stored/shared
// threads replay arbitrary past content — so every interpolation here must
// escape text and scheme-allowlist URLs.
import type { Token, Tokens } from "marked";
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
import { preprocessMath, restoreMath } from "./math-render";
// The chart PAYLOAD schema + validator are host-owned and live in the shared
// protocol contract (epic #1620 AC2); the `chart` renderable-view COMPONENT is
// extension-provided (@cinatra-ai/chart-artifact via the generated cinatra.views
// map). This detector stays host-side and never imports the extension.
import { validateChart, type ChartSpec } from "@cinatra-ai/agent-ui-protocol/renderable-views/chart";
import type { DetectedWidget } from "./widget-runtime";

// A line that holds nothing but one address in the app ("/things/1", "#/things/1").
// Which addresses belong to a widget is what the live extensions' manifests declare
// as detectors; core keeps no list of route names. A line with a pipe is a table row.
const BARE_APP_ADDRESS_LINE = /^["']*#?\/?[\w-]+\/[^\s"'|]*["']?$/;

type LineTest = (line: string) => boolean;

/** The inline tokens of one paragraph cut at each line `isGone` names, that line left
 *  out; null when there is none. A line counts only when it is whole: nothing but text
 *  between two line ends. */
function cutAtLines(tokens: Token[], isGone: LineTest, keepFirst: boolean): Token[][] | null {
  const endsLine = (token: Token | undefined) => token === undefined || token.type === "br";
  const pieces: Token[][] = [[]];
  tokens.forEach((token, i) => {
    if (token.type !== "text") return void pieces[pieces.length - 1].push(token);
    const lines: string[] = token.text.split("\n");
    let kept: string[] = [];
    const keep = () => {
      const text = kept.join("\n");
      if (kept.length > 0) pieces[pieces.length - 1].push({ ...token, raw: text, text });
      kept = [];
    };
    lines.forEach((line, n) => {
      const whole = (n > 0 || endsLine(tokens[i - 1])) && (n < lines.length - 1 || endsLine(tokens[i + 1]));
      if (!whole || (keepFirst && i === 0 && n === 0) || !isGone(line.trim())) return void kept.push(line);
      keep();
      pieces.push([]);
    });
    keep();
  });
  if (pieces.length === 1) return null;
  // A hard line break beside a line that left has nothing to break any more.
  const shows = (token: Token) => token.type !== "br" && !(token.type === "text" && token.text.trim() === "");
  return pieces.filter((piece) => piece.some(shows)).map((piece) => {
    const last = piece.length - [...piece].reverse().findIndex(shows);
    return piece.slice(piece.findIndex(shows), last);
  });
}

/** The parsed text without the lines `isGone` names: in paragraphs, also inside a quote or
 *  a list item, and where markdown takes a line into the table above it or makes it the
 *  heading of a rule below it. Code and "#" headings stay. What stands before and after
 *  such a line stays apart. The first line of a list item stays, or its marker would stand
 *  alone. Tokens without such a line are returned as they are. */
function withoutLines(tokens: Token[], isGone: LineTest, inListItem = false): Token[] {
  let keepFirst = inListItem;
  const out = tokens.flatMap((token): Token[] => {
    const first = keepFirst;
    if (token.type !== "space" && token.type !== "checkbox") keepFirst = false;
    if (token.type === "blockquote") {
      const quote = token as Tokens.Blockquote;
      const inner = withoutLines(quote.tokens, isGone, first);
      if (inner === quote.tokens) return [token];
      return inner.some((t) => t.type !== "space") ? [{ ...quote, tokens: inner }] : [];
    }
    if (token.type === "list") {
      const list = token as Tokens.List;
      return [{ ...list, items: list.items.map((item) => ({ ...item, tokens: withoutLines(item.tokens, isGone, true) })) }];
    }
    if (token.type === "table") {
      // The rows stand below the header and the delimiter line, one line each. A line
      // without a pipe after the one that left is the text below the table, no row.
      const table = token as Tokens.Table;
      const lines = table.raw.split("\n").slice(2).map((line) => line.trim());
      const cut = lines.findIndex(isGone);
      if (cut < 0) return [token];
      const isText = (n: number) => n > cut && !lines[n].includes("|");
      const text = table.rows.flatMap((row, n): Token[] =>
        isText(n) && !isGone(lines[n]) ? [{ type: "text", raw: "\n", text: "\n" }, ...row[0].tokens] : [],
      );
      const rows = table.rows.filter((_, n) => !isText(n) && !isGone(lines[n]));
      return [{ ...table, rows }, ...(text.length > 0 ? [{ type: "paragraph", raw: "", text: "", tokens: text.slice(1) } as Token] : [])];
    }
    const underlined = token.type === "heading" && /\n {0,3}(?:=+|-+)[ \t]*\n*$/.test(token.raw);
    if ((token.type !== "paragraph" && token.type !== "text" && !underlined) || !token.tokens) return [token];
    const pieces = cutAtLines(token.tokens, isGone, first);
    if (pieces === null) return [token];
    const blocks = pieces.map((piece, n): Token => ({
      ...token,
      type: n === 0 && token.type === "text" ? "text" : "paragraph",
      tokens: piece,
    }));
    if (!underlined) return blocks;
    // The last line above the rule left: the rule is a rule again. Else it stays a heading.
    if (pieces.length === 0 || isGone(token.text.slice(token.text.lastIndexOf("\n") + 1).trim())) {
      return token.depth === 2 ? [...blocks, { type: "hr", raw: "---" }] : blocks;
    }
    return [...blocks.slice(0, -1), { ...token, tokens: pieces[pieces.length - 1] }];
  });
  return out.length === tokens.length && out.every((token, i) => token === tokens[i]) ? tokens : out;
}

// The start of a rendered link to "#/path", the hash form of an address in the app.
// The renderer escapes "<" in all text, so this reads rendered links only, and their
// hrefs have passed safeHref (no control characters). A second slash or backslash is
// left as it is: without the "#" the browser would read it as another host.
const HASH_APP_LINK = /<a href="#(?=\/(?![/\\]))/g;

function createMarkedInstance(theme: ThemeName = "github-light") {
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
  });
}

// `detectWidgets` is REQUIRED (no default): every caller must pass the live
// runtime's detector so a missing widget catalog is a compile error here, not
// a silently-dead widget surface. It must answer only with widgets that are drawn
// beside this text: a line that holds only an address leaves the text when the
// detector finds a widget for that whole address. A caller that draws one message in parts passes
// `detectorOfMountedWidgets` (widget-runtime.ts).
export function renderMarkdown(
  text: string,
  theme: ThemeName,
  detectWidgets: (content: string) => DetectedWidget[],
) {
  const md = createMarkedInstance(theme);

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

  // Pre-process math: replace $$...$$ and $...$ with placeholders before marked
  // parses, so marked does not interfere with $ or \ escaping inside LaTeX.
  const { text: mathProcessed, placeholders: mathPlaceholders } = preprocessMath(cleaned);
  cleaned = mathProcessed;

  // The model-output shape fixes are the same on every surface, so they are
  // stated once beside the renderer.
  cleaned = normalizeCoreMarkdown(cleaned);

  // A line that holds only an address gives way to the widget that stands for it. The
  // lines are read from the parsed text, so what markdown reads as code stays. The widget
  // must stand for the whole address: `href` is what its detector matched, without "#".
  const standsForWidget = (line: string) => {
    if (!BARE_APP_ADDRESS_LINE.test(line)) return false;
    const address = line.replace(/^["']+|["']+$/g, "");
    return detectWidgets(address).some((widget) => widget.href === address.replace(/^#/, ""));
  };
  let html = md.parser(withoutLines(md.lexer(cleaned), standsForWidget));

  // A link to the hash form of an app address opens the address itself.
  html = html.replace(HASH_APP_LINK, '<a href="');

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


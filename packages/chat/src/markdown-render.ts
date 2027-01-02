// Markdown renderer for chat assistant/tool output.
//
// Extracted from chat-page.tsx so the renderer can be unit-tested in isolation
// (chat-page.tsx pulls in app-only `@/` aliases that a package-level test
// harness cannot resolve). The rendered HTML is injected via
// dangerouslySetInnerHTML and the source is UNTRUSTED — assistant output is
// prompt-injectable, tool output is remote-controlled, and stored/shared
// threads replay arbitrary past content — so every interpolation here must
// escape text and scheme-allowlist URLs.
import { type Token, type Tokens } from "marked";
// THE RENDERER ITSELF MOVED (cinatra#2934, W5c). The per-run prompt window has
// to draw the same assistant prose /chat draws, and `@cinatra-ai/chat` depends
// on `@cinatra-ai/agents` — so the shared half lives one package DOWN, where
// both surfaces may reach it, and /chat supplies the parts only /chat has.
import {
  APP_LINK_NEW_TAB,
  LINK_CLASSES,
  createCoreMarked,
  escapeHtml,
  normalizeCoreMarkdown,
  safeHref,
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
import { LINE_START, NO_FENCE, preprocessMath } from "./math-render";
// The chart PAYLOAD schema + validator are host-owned and live in the shared
// protocol contract (epic #1620 AC2); the `chart` renderable-view COMPONENT is
// extension-provided (@cinatra-ai/chart-artifact via the generated cinatra.views
// map). This detector stays host-side and never imports the extension.
import { validateChart, type ChartSpec } from "@cinatra-ai/agent-ui-protocol/renderable-views/chart";
import type { DetectedWidget } from "./widget-runtime";

/**
 * The text of a message with one kind of line end. A line can end with CR LF or
 * CR; each reader of a message below looks for LF, so each of them calls this
 * first and all of them find the same blocks.
 */
function withLineFeeds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

const APP_ROUTES = "campaigns|content|sources|accounts|contacts|transcript-generators";

const LINE_START_RE = new RegExp(`^${LINE_START}`);

type Line = { start: string; added: number; text: string };

/** The column behind a character that stands at `column`. A tab goes to the next multiple of four. */
const columnBehind = (char: string, column: number) => (char === "\t" ? column + 4 - (column % 4) : column + 1);

/**
 * Cut a text into lines; `before` is what stands before it on its first line.
 * Each line after the first is split into its start and its own text. The start holds as many
 * `>` as the line has on which the text begins, and white space of no more
 * columns than that line has; the white space beyond that belongs to the text,
 * also a tab that reaches beyond. So no line is indented deeper than the first
 * one. Where the white space of a line stops short of that (an empty line, or
 * such a tab), spaces are added, so that a list item goes on; `added` is their
 * number.
 */
function cutLines(text: string, before: string): Line[] {
  const [first, ...rest] = text.split("\n");
  const lines: Line[] = [{ start: "", added: 0, text: first }];
  if (rest.length === 0) return lines;
  const lead = (LINE_START_RE.exec(before)?.[0] ?? "").replace(/[^>\s]/g, " ");
  // The columns of white space on the first line: before its `>`, behind the first one, and so on.
  const rooms = [0];
  let column = 0;
  for (const char of lead) {
    const behind = columnBehind(char, column);
    if (char === ">") rooms.push(0);
    else rooms[rooms.length - 1] += behind - column;
    column = behind;
  }
  const quotesRe = new RegExp(`^(?:[ \\t]*>){0,${rooms.length - 1}}`);
  for (const line of rest) {
    let end = quotesRe.exec(line)?.[0].length ?? 0;
    let at = 0;
    for (const char of line.slice(0, end)) at = columnBehind(char, at);
    const last = at + rooms[line.slice(0, end).split(">").length - 1];
    while ((line[end] === " " || line[end] === "\t") && columnBehind(line[end], at) <= last) {
      at = columnBehind(line[end], at);
      end += 1;
    }
    const own = line.slice(end);
    const added = own.startsWith("\t") || own.trim() === "" ? last - at : 0;
    lines.push({ start: line.slice(0, end) + " ".repeat(added), added, text: own });
  }
  return lines;
}

/** The columns of white space and `>` in `text`, counted from the start of a line. */
const columnsOf = (text: string) => [...text].reduce((column, char) => columnBehind(char, column), 0);

/** The start of a line without its first `count` columns. */
function withoutColumns(start: string, count: number): string {
  let column = 0;
  let from = 0;
  while (from < start.length && column < count) column = columnBehind(start[from++], column);
  return " ".repeat(Math.max(0, column - count)) + start.slice(from);
}

const leadOf = (line: string) => LINE_START_RE.exec(line)?.[0] ?? "";

const ownText = (lines: Line[]) => lines.map((line) => line.text).join("\n");

/** `text` without the last `count` characters, as far as they are white space. */
function withoutLastSpaces(text: string, count: number): string {
  let end = text.length;
  while (end > text.length - count && (text[end - 1] === " " || text[end - 1] === "\t")) end -= 1;
  return text.slice(0, end);
}

/**
 * The markers that stand for prepared markup (an app link, a formula) while
 * marked parses the text. A marker becomes markup only in element content; in
 * every other place it becomes plain text, and that place escapes it like any
 * other text. The name is random for each render, so text that looks like a
 * marker is ordinary text.
 *
 * A marker never hides a line break or the start of a line: a match over
 * several lines gets one marker for each line, behind the spaces and the `>` of
 * that line. So marked reads the same quotes, lists and code blocks as without
 * markers. The first marker holds the markup, the others hold text only. They
 * become nothing where the first one is drawn. Where it is not (it stands in a
 * code block that ends before them), each of them becomes its own text.
 *
 * A table row is one line in markdown. So a match without an empty line that
 * begins or ends on a line with a `|` outside it gets one marker for all its
 * lines, and the row stays whole. This marker keeps the starts of its lines too,
 * for a code block: what marked took off the first line there (a quote, the
 * indent of a list), comes off the others.
 */
function createMarkers() {
  const name = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const pattern = new RegExp(`%%M${name}x(\\d+)%%`, "g");
  type Mark = { html: string | null; first: number; label: string; added: number; lead: string; lines: { start: string; text: string }[] };
  const marks: Mark[] = [];

  /** What was written. `before` is what stands before the marker on its line in a code block. */
  function writtenOf({ lead, lines }: Mark, before?: string): string {
    let gone = 0;
    if (before !== undefined && lines.length > 1) {
      const kept = leadOf(before);
      gone = lead.endsWith(kept) ? columnsOf(lead.slice(0, lead.length - kept.length)) : columnsOf(lead) - columnsOf(kept);
    }
    return lines.map(({ start, text }, i) => (i === 0 ? text : withoutColumns(start, gone) + text)).join("\n");
  }

  /** Give each marker back in one form. */
  function replaced(text: string, form: "html" | "label" | "written" | "code"): string {
    let out = "";
    let from = 0;
    const drawn = new Set([...text.matchAll(pattern)].map((match) => Number(match[1])));
    for (const match of text.matchAll(pattern)) {
      const mark = marks[Number(match[1])];
      if (!mark) continue;
      const between = text.slice(from, match.index);
      if (form !== "html") {
        out += withoutLastSpaces(between, mark.added);
        out += form === "label" ? mark.label : writtenOf(mark, form === "code" ? out.slice(out.lastIndexOf("\n") + 1) : undefined);
      } else if (mark.html !== null) out += between + mark.html;
      // A further line of a drawn match: its line break goes too.
      else if (drawn.has(mark.first)) out += between.trimEnd();
      else out += between + escapeHtml(writtenOf(mark));
      from = match.index + match[0].length;
    }
    return out + text.slice(from);
  }

  const toLabel = (text: string) => replaced(text, "label");
  const toWritten = (text: string) => replaced(text, "written");
  const toCode = (text: string) => replaced(text, "code");

  /**
   * Put markers in the place of `match`, which stands at `offset` of `source`.
   * `prepare` gets the match as it was written, without the starts of its lines,
   * and a function that gives the plain text of a part of it.
   */
  function mark(
    match: string,
    offset: number,
    source: string,
    prepare: (written: string, plain: (part: string) => string) => { html: string; label: string },
  ): string {
    // A marker before the match can hold several lines; the last one of them counts.
    const written = toWritten(match);
    const ahead = written.includes("\n") ? source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset) : "";
    const before = toWritten(ahead).split("\n").pop() ?? "";
    const lines = cutLines(written, before);
    const { html, label } = prepare(ownText(lines), (part) => ownText(cutLines(toLabel(part), before)));
    const labels = label.split("\n");
    const first = marks.length;
    const end = offset + match.length;
    const around = before + source.slice(end).split("\n", 1)[0];
    if (around.includes("|") && lines.every((line) => line.text.trim() !== "")) {
      const starts = lines.map(({ start, added, text }) => ({ start: start.slice(0, start.length - added), text }));
      marks.push({ html, first, label, added: 0, lead: leadOf(before), lines: starts });
      return `%%M${name}x${first}%%`;
    }
    return lines
      .map(({ start, added, text }, i) => {
        marks.push({ html: i === 0 ? html : null, first, label: labels[i] ?? "", added, lead: "", lines: [{ start: "", text }] });
        return `${start}%%M${name}x${marks.length - 1}%%`;
      })
      .join("\n");
  }

  return { mark, toHtml: (text: string) => replaced(text, "html"), toLabel, toWritten, toCode };
}

function createMarkedInstance(theme: ThemeName = "github-light", appLinksInNewTab = false) {
  const markers = createMarkers();

  function appLink(href: string, label: string): { html: string; label: string } {
    // href/label are derived from untrusted markdown captures; scheme-allowlist
    // the href and escape both before writing into the anchor markup. (#269)
    const safe = safeHref(href);
    const safeLabel = escapeHtml(label);
    const html =
      safe === null
        ? `<span class="${LINK_CLASSES}">${safeLabel}</span>`
        : `<a href="${escapeHtml(safe)}"${appLinksInNewTab ? APP_LINK_NEW_TAB : ""} class="${LINK_CLASSES}">${safeLabel}</a>`;
    return { html, label };
  }

  const md = createCoreMarked({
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

  // Each value that a renderer writes into an attribute gets its markers back
  // as plain text BEFORE the renderer checks and escapes it. A code block also
  // keeps its source in an attribute, so it gets the text as it was written.
  md.use({
    walkTokens(token: Token) {
      if (token.type === "link" || token.type === "image") {
        token.href = markers.toLabel(token.href);
        if (token.title) token.title = markers.toLabel(token.title);
        if (token.type === "image") token.text = markers.toLabel(token.text);
      } else if (token.type === "code") {
        token.text = markers.toCode(token.text);
        // Empty lines at the end are no part of an indented block.
        if (token.codeBlockStyle === "indented") token.text = token.text.replace(/\n+$/, "");
        if (token.lang) token.lang = markers.toWritten(token.lang);
      }
    },
  });

  return { md, markers, appLink };
}

// `detectWidgets` is REQUIRED (no default): every caller must pass the live
// runtime's detector so a missing widget catalog is a compile error here, not
// a silently-dead widget surface.
export function renderMarkdown(
  text: string,
  theme: ThemeName,
  detectWidgets: (content: string) => DetectedWidget[],
  /** The embedded conversation: an app page must not open inside the frame. */
  appLinksInNewTab = false,
) {
  const { md, markers, appLink } = createMarkedInstance(theme, appLinksInNewTab);

  // Strip mermaid fenced blocks so marked never sees them — they are rendered
  // separately as MermaidBlock React components beside the markdown HTML.
  // Also strip [chart:{...}] embeds and ```chart``` fenced blocks — rendered
  // separately as ChartEmbed components.
  const stripped = stripChartEmbeds(
    withLineFeeds(text)
      .replace(/```mermaid\n[\s\S]*?```/g, "")
      .replace(/```chart\n[\s\S]*?```/g, ""),
  );

  // Pre-process: strip widget/confirm markers and extract app link placeholders.
  let cleaned = stripped
    .replace(/\[widget:[a-z0-9.-]+:[a-f0-9-]{36}\]/gi, "")
    .replace(/\[confirm-[a-z_-]+:[a-f0-9-]{36}\]/gi, "")
    // Strip bare URL lines only if they match a widget detector (rendered as embed).
    // Also handles lines inside blockquotes ("> /campaigns/...").
    .replace(new RegExp(`^(?:>\\s*)*[#"']*\\/?(?:${APP_ROUTES})\\/[^\\s"']*["']?$`, "gm"), (line: string, offset: number, source: string) => {
      const trimmed = line.replace(/^[>\s#"']+|["']+$/g, "").trim();
      const hasWidget = detectWidgets(trimmed).length > 0;
      if (hasWidget) return "";
      const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      const start = /^(?:>\s*)*/.exec(line)?.[0] ?? "";
      return start + markers.mark(line.slice(start.length), offset + start.length, source, () => appLink(path, path));
    })
    // Convert markdown links to app routes into placeholders.
    .replace(new RegExp(`\\[((?:${NO_FENCE}[^\\]])*)\\]\\(([#/]*(?:${APP_ROUTES})\\/(?:${NO_FENCE}[^)])+)\\)`, "g"), (match: string, label: string, address: string, offset: number, source: string) => {
      const href = address.replace(/^#/, "");
      return markers.mark(match, offset, source, (_written, plain) => appLink(plain(href), plain(label)));
    });

  // Pre-process math: replace $$...$$ and $...$ with placeholders before marked
  // parses, so marked does not interfere with $ or \ escaping inside LaTeX.
  cleaned = preprocessMath(cleaned, markers.mark);

  // The model-output shape fixes are the same on every surface, so they are
  // stated once beside the renderer.
  cleaned = normalizeCoreMarkdown(cleaned);

  let html = md.parse(cleaned, { async: false }) as string;

  // The markers that are left stand in element content: put the markup back.
  html = markers.toHtml(html);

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
export function detectCharts(message: string): DetectedChart[] {
  const text = withLineFeeds(message);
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

export function detectMermaidBlocks(message: string): MermaidSource[] {
  const text = withLineFeeds(message);
  const blocks: MermaidSource[] = [];
  const re = /```mermaid\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    blocks.push({ source: m[1].trim() });
  }
  return blocks;
}


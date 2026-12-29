// Is this HTML the approved Markdown and nothing else? (cinatra#7458)
//
// Core reads the HTML only to compare it. It never makes, changes, sends or stores HTML here: the text that goes to a
// website is written by the agent's own step, and a yes or no is all this module answers.
//
// Both sides become one list of elements and texts, and both may hold only the elements, attributes and addresses that
// `partsOf` allows: no script, style, frame, form, comment, event attribute or script address. They must be written in the
// strict form of `TOKEN` with every element closed where it was opened; anything a browser would repair is refused.
// A character that no page can show refuses the whole, wherever it stands.
import { Marked, type Token, type Tokens } from "marked";

/** A tag with lower-case names and double-quoted attributes, or text without a `<`. Inside a tag only the white space of
 *  HTML parts the names: any other sign belongs to a name for a browser. */
const TOKEN = /<(\/?)([a-z][a-z0-9]*)((?:[ \t\n\f]+[a-z]+="[^"<]*")*)[ \t\n\f]*\/?>|[^<]+/y;
const ATTRIBUTE = /([a-z]+)="([^"<]*)"/g;
const BLOCKS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "hr", "br",
  "table", "thead", "tbody", "tr", "th", "td"]);
/** The elements beside `BLOCKS`, and the attributes that an element may have. */
const INLINE = new Set(["a", "img", "em", "strong", "del", "code"]);
/** The elements that have no end tag. */
const VOID = new Set(["br", "hr", "img"]);
const ATTRIBUTES: Record<string, string[]> = { a: ["href", "title"], img: ["alt", "src", "title"], ol: ["start"] };
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Cs}]/u;
/** A character that no page can show: a control character other than white space, or half of a pair. */
const UNSHOWN = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\p{Cs}]/u;

const escaped = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One spelling for each character. A named reference that is not in `NAMED` stays as written. Null: not readable. */
function oneSpelling(raw: string): string | null {
  let readable = true;
  const text = raw.replace(/&(?:#(\d{1,7}|x[0-9a-f]{1,6});|([a-z][a-z0-9]*);)?|[<>"]/gi, (all, number?: string, name?: string) => {
    if (name !== undefined) return Object.hasOwn(NAMED, name) ? escaped(NAMED[name]!) : all;
    if (number === undefined) {
      if (all === "&") readable = false;
      return escaped(all);
    }
    const code = /^x/i.test(number) ? parseInt(number.slice(1), 16) : Number(number);
    const character = code <= 0x10ffff ? String.fromCodePoint(code) : "\u0000";
    if (CONTROL.test(character)) readable = false;
    return escaped(character);
  });
  return readable ? text : null;
}

/** `oneSpelling` of a value that Markdown read, where an `&` may stand alone. */
const spelled = (value: string) =>
  oneSpelling(value.replace(/&(?!(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]*);)/gi, "&amp;"));

type Part = { text: string } | { open: string; attributes: Record<string, string> } | { close: string };
const isText = (part: Part | undefined): part is { text: string } => part !== undefined && "text" in part;
const tagOf = (part: Part | undefined) => part === undefined || isText(part) ? "" : "open" in part ? part.open : part.close;

/** The elements and texts of an HTML text in one form. Null when it is not written in the strict form. */
function partsOf(html: string): Part[] | null {
  const parts: Part[] = [];
  const add = (text: string) => {
    const last = parts.at(-1);
    if (isText(last)) last.text += text;
    else parts.push({ text });
  };
  const open: string[] = [];
  let preformatted = 0;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < html.length) {
    const match = TOKEN.exec(html);
    if (!match) return null;
    const [all, slash, tag, written] = match;
    if (tag === undefined) {
      const text = oneSpelling(all);
      if (text === null) return null;
      add(preformatted ? text : text.replace(/[ \t\n\f]+/g, " "));
      continue;
    }
    if (!BLOCKS.has(tag) && !INLINE.has(tag)) return null;
    if (tag === "pre") preformatted += slash ? -1 : 1;
    if (slash) {
      if (written || open.pop() !== tag) return null;
      parts.push({ close: tag });
      continue;
    }
    // A browser ends a paragraph in front of a block, so no block stands inside one.
    if (BLOCKS.has(tag) && tag !== "br" && open.includes("p")) return null;
    if (!VOID.has(tag)) open.push(tag);
    const attributes: Record<string, string> = Object.create(null);
    for (const [, name, value] of written!.matchAll(ATTRIBUTE)) {
      const text = oneSpelling(value!);
      if (text === null || name! in attributes || !ATTRIBUTES[tag]?.includes(name!)) return null;
      if ((name === "href" || name === "src") && address(text) === null) return null;
      attributes[name!] = text;
    }
    if (tag === "img") attributes.alt ??= "";
    if (tag === "ol" && attributes.start === "1") delete attributes.start;
    parts.push({ open: tag, attributes: Object.fromEntries(Object.entries(attributes).sort(([a], [b]) => a < b ? -1 : 1)) });
  }
  return open.length ? null : withoutLayout(parts);
}

/** The address that a page makes a link of when the words stand alone: a web or mail address written as such. */
function ownAddress(words: string): string | null {
  if (/^(?:https?:\/\/|mailto:)\S+$/i.test(words)) return words;
  if (/^www\.\S+$/i.test(words)) return `http://${words}`;
  return /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(words) ? `mailto:${words}` : null;
}

/**
 * A link whose words are its own address says no more than the words. So the value may have plain text where the approved
 * Markdown has such a link: there it is read as text. A link of the value itself always counts.
 */
function readAsText(approved: Part[], value: Part[]): Part[] {
  const out: Part[] = [];
  for (let i = 0; i < approved.length; i += 1) {
    let part = approved[i]!;
    const words = approved[i + 1];
    const before = out.at(-1);
    const there = value[out.length - 1];
    // The value has a link at this place only when the text before it ends here too.
    const linked = tagOf(value[out.length]) === "a" && (!isText(before) || (isText(there) && there.text === before.text));
    if ("open" in part && part.open === "a" && isText(words) && tagOf(approved[i + 2]) === "a" && !linked &&
      Object.keys(part.attributes).join() === "href" && part.attributes.href === ownAddress(words.text)) {
      part = words;
      i += 2;
    }
    if (isText(part) && isText(before)) before.text += part.text;
    else out.push(isText(part) ? { ...part } : part);
  }
  return out;
}

/** Whether the paragraph that ends at `end` is all of the words of its list item: the item ends behind it, or a block
 *  follows. Where words or an inline element follow, the end of the paragraph parts them and is kept. */
function endsTheWords(parts: Part[], end: number): boolean {
  let next = end + 1;
  const between = parts[next];
  if (isText(between) && /^[ \t\n\f]*$/.test(between.text)) next += 1;
  const part = parts[next];
  if (part === undefined || isText(part)) return false;
  return "close" in part ? part.close === "li" : part.open !== "br" && BLOCKS.has(part.open);
}

/** Drops what a page does not show: white space beside a block, and the paragraph around the words that open a list item. */
function withoutLayout(parts: Part[]): Part[] {
  const out: Part[] = [];
  const dropped = new Set<number>();
  let preformatted = false;
  parts.forEach((part, i) => {
    if (isText(part)) {
      let { text } = part;
      if (preformatted) text = text.replace(/\n$/, "");
      else {
        if (i === 0 || BLOCKS.has(tagOf(parts[i - 1]))) text = text.replace(/^ /, "");
        if (i === parts.length - 1 || BLOCKS.has(tagOf(parts[i + 1]))) text = text.replace(/ $/, "");
      }
      if (text) out.push({ text });
      return;
    }
    if (tagOf(part) === "pre") preformatted = "open" in part;
    if ("open" in part && part.open === "p" && !Object.keys(part.attributes).length) {
      const before = out.at(-1);
      if (before && "open" in before && before.open === "li") {
        let end = i + 1;
        while (tagOf(parts[end]) !== "p") end += 1;
        if (endsTheWords(parts, end)) { dropped.add(end); return; }
      }
    }
    if (!dropped.has(i)) out.push(part);
  });
  return out;
}

/** The addresses that may become a link or a picture: web and mail addresses, and relative ones written as such. */
function address(written: string): string | null {
  const text = spelled(written);
  if (text === null || CONTROL.test(text) || text.includes("\\")) return null;
  return /^(?:https?:\/\/|mailto:|\.\.?\/|#|\/[\p{L}\p{N}])/iu.test(text) ? text : null;
}

/** The HTML of a Markdown text with plain elements only. Every word, title and address in it goes through `shown`, `escaped`
 *  or `address`. Null when the text itself has HTML in it, which the card does not draw, or a character no page can show. */
function plainHtml(markdown: string): string | null {
  let readable = true;
  const shown = (words: string): string => {
    const text = spelled(words);
    if (text === null) readable = false;
    return text ?? "";
  };
  // Read before an address is judged, so a part that is then left out was read too.
  const titled = (title?: string | null) => title ? ` title="${shown(title)}"` : "";
  /** The words of a picture's text: no element, and a tag or code in it stands as it is written. */
  const wordsOf = (tokens: Token[]): string => tokens.map((token) => {
    if (token.type === "br") return " ";
    if (token.type === "codespan" || token.type === "html") return escaped(token.text);
    return "tokens" in token && token.tokens ? wordsOf(token.tokens) : shown((token as Tokens.Text).text);
  }).join("");
  const marked = new Marked({
    gfm: true, breaks: false, pedantic: false,
    renderer: {
      html() { readable = false; return ""; },
      text(token: Tokens.Text | Tokens.Escape) {
        return "tokens" in token && token.tokens ? this.parser.parseInline(token.tokens) : shown(token.text);
      },
      code: ({ text }: Tokens.Code) => `<pre><code>${escaped(text)}\n</code></pre>`,
      codespan: ({ text }: Tokens.Codespan) => `<code>${escaped(text)}</code>`,
      checkbox: ({ raw }: Tokens.Checkbox) => `${escaped(raw.trim())} `,
      tablecell({ header, tokens }: Tokens.TableCell) {
        const tag = header ? "th" : "td";
        return `<${tag}>${this.parser.parseInline(tokens)}</${tag}>`;
      },
      link({ href, title, tokens }: Tokens.Link) {
        const words = this.parser.parseInline(tokens);
        const named = titled(title);
        const to = address(shown(href));
        return to === null ? words : `<a href="${to}"${named}>${words}</a>`;
      },
      image({ href, title, text, tokens }: Tokens.Image) {
        const words = tokens ? wordsOf(tokens) : escaped(text);
        const named = titled(title);
        const from = address(shown(href));
        return from === null ? words : `<img src="${from}" alt="${words}"${named}>`;
      },
    },
  });
  const html = marked.parse(markdown) as string;
  return readable ? html : null;
}

/** Whether `html` shows exactly the words, elements and addresses of the Markdown text, in the same order. */
export function isHtmlOfMarkdown(markdown: string, html: string): boolean {
  if (!html.includes("<") || UNSHOWN.test(html) || UNSHOWN.test(markdown)) return false;
  const value = partsOf(html.replace(/\r\n?/g, "\n"));
  if (!value?.length) return false;
  const expected = plainHtml(markdown);
  const approved = expected === null ? null : partsOf(expected);
  return approved !== null && JSON.stringify(readAsText(approved, value)) === JSON.stringify(value);
}

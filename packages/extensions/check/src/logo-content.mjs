// What the file of a declared `cinatra.logo` may hold. The only copy of these rules: the
// check of a package (`checkDeclaredLogo` in ./conformance-rules.mjs) and the reader that
// gives the picture to the host (scripts/extensions/lib/declared-logo.mjs) both call it.

// The file is untrusted, so it is read once from its first to its last sign, and whatever does not
// fit is refused. What fits is a small part of XML: one XML line, comments, start tags, end tags and
// text. A document type, CDATA, an instruction and a reference to a character are not part of it.
// Elements and attributes come from the two lists below, letter for letter. So a name outside ASCII
// is refused, although XML allows it. A value may name only a part of the logo itself, `url(#id)`.
export const MAX_LOGO_BYTES = 16 * 1024;
const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask",
  "symbol", "title", "desc", "metadata", "text", "tspan",
]);
const ALLOWED_SVG_ATTRS = new Set([
  "id", "class", "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "d", "points", "transform",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap",
  "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset",
  "stroke-opacity", "opacity", "clip-path", "clip-rule", "mask", "offset",
  "stop-color", "stop-opacity", "gradientUnits", "gradientTransform", "spreadMethod",
  "preserveAspectRatio", "version", "color", "vector-effect", "shape-rendering",
  "color-interpolation", "color-interpolation-filters", "role", "aria-hidden",
  "aria-label", "focusable",
]);
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
// A browser does not draw a file with a namespace that is no valid address, although it is valid XML.
const PLAIN_ADDRESS = /^https?:\/\/[\w.-]+(?:\/(?:[\w.~!$'()*+,;=:@/-]|%[0-9a-f]{2})*)?(?:#[\w.-]*)?$/i;
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const XML_LINE =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const COMMENT = /<!--(?:[^-]|-[^-])*-->/y;
const TEXT = /[^<]+/y;
const END_TAG = /<\/([^\s<>/]+)[ \t\r\n]*>/y;
const withoutSvg = (name) => name.replace(/^svg:/i, "");
const START_TAG = /<([A-Za-z_:\u0080-\uFFFF][^\s<>/!?=&"']*)/y;
const ATTRIBUTE = /[ \t\r\n]+([^\s<>/=&"']+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
const TAG_CLOSE = /[ \t\r\n]*(\/?)>/y;

const NOT_A_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos);)/;

/** What is wrong with the `&` signs of a text or a value, or null. */
function referenceProblem(text) {
  if (!NOT_A_REFERENCE.test(text)) return null;
  const wrong = text.slice(text.search(NOT_A_REFERENCE));
  const unfinished = /^&(?:amp|lt|gt|quot|apos)\b/.exec(wrong)?.[0];
  if (unfinished) return `write "${unfinished}" as "${unfinished};"`;
  return /^&(?:#\w+|[a-z]\w*);/i.test(wrong) ? "write the character itself instead of a reference such as &#65; or &nbsp;, and for a sign of the markup &amp;, &lt;, &gt;, &quot; or &apos;" : 'write "&" as "&amp;"';
}

/** A name that is not in its list: the way to write it, when only the letters differ. */
const listed = (list, name) => [...list].find((known) => known.toLowerCase() === name.toLowerCase());

/** What is wrong with an attribute, or null. */
function attributeProblem(name, value) {
  if (name === "xmlns") return value === SVG_NAMESPACE ? null : `xmlns has to be "${SVG_NAMESPACE}"`;
  if (name.startsWith("xmlns:")) {
    // A second namespace declares a name for its author only: no element and no attribute may use it.
    // XML ties `xml` to its own address, and nothing else may name that address or `xmlns`.
    const hasOwnAddress = (name === "xmlns:xml") === (value === XML_NAMESPACE) && name !== "xmlns:xmlns" && value !== "http://www.w3.org/2000/xmlns/";
    return hasOwnAddress && PLAIN_ADDRESS.test(value) && /^xmlns:[A-Za-z_][\w.-]*$/.test(name) ? null : `"${name}" may not stand in a logo with this value. Remove it`;
  }
  if (name !== "xml:space" && !ALLOWED_SVG_ATTRS.has(name)) {
    const known = listed(ALLOWED_SVG_ATTRS, name);
    return known ? `write the attribute "${name}" as "${known}"` : `a logo may not hold the attribute "${name}". Remove it`;
  }
  if (name === "aria-label") return referenceProblem(value); // words for a reader, which load nothing
  // A CSS escape such as `u\72l(` would hide a function from the next test.
  if (value.includes("\\")) return `the attribute "${name}" holds a backslash. Remove it`;
  if (/url\(\s*&(?:quot|apos);\s*#/i.test(value)) return `write url(#id) without quotes in the attribute "${name}"`;
  if (/:\/\/|(?:image-set|cross-fade|\bimage|\belement|\bpaint|\bsrc)\s*\(|-webkit-|url\((?!\s*['"]?\s*#)/i.test(value)) {
    return `the attribute "${name}" holds an address or a function that a logo may not hold. Take it out. To use a part of the logo, write url(#id)`;
  }
  return referenceProblem(value);
}

/** The text of a logo, given as text or as the bytes of its file; null when the bytes are not UTF-8. */
function textOf(logo) {
  if (typeof logo === "string") return logo;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(logo);
  } catch {
    return null;
  }
}

/**
 * Why the host does not show this logo, as a sentence for its author, or null when it does. A reader
 * of a file gives its bytes: a decoder that repairs them would hide that the file is broken.
 */
export function logoProblem(logo) {
  const size = typeof logo === "string" ? Buffer.byteLength(logo) : (logo?.byteLength ?? Infinity);
  if (size > MAX_LOGO_BYTES) return `The file is larger than ${MAX_LOGO_BYTES} bytes. Export the logo again as a smaller SVG.`;
  const svg = textOf(logo);
  const s = svg?.trim();
  // A file in UTF-16 without a mark is valid UTF-8 by its bytes, with a zero beside each letter.
  if (s === undefined || /^(?:<\0|\0<)/.test(s)) return "The file is not saved as UTF-8. Save it as UTF-8.";
  const above = svg.length - svg.trimStart().length;
  let at = 0;
  let from = 0; // the place that a sentence names
  const take = (piece) => {
    piece.lastIndex = at;
    const found = piece.exec(s);
    if (found) at = piece.lastIndex;
    return found;
  };
  const inLine = (problem) => `Line ${svg.slice(0, above + from).split(/\r\n?|\n/).length}: ${problem}.`;
  const strange = s.search(NOT_XML);
  if (strange >= 0) {
    from = strange;
    return inLine(`the file holds the character U+${s.charCodeAt(strange).toString(16).toUpperCase().padStart(4, "0")}, which XML does not allow. Remove it`);
  }
  if (!take(XML_LINE) && /^<\?xml\s/i.test(s)) return inLine('the XML line has to be <?xml version="1.0" encoding="UTF-8"?>, and the file has to be saved as UTF-8');

  const open = []; // the elements that have no end tag yet, each with its place
  let hasRoot = false;
  while (at < s.length) {
    from = at;
    if (take(COMMENT)) continue;
    const text = take(TEXT)?.[0];
    if (text !== undefined) {
      const textAt = from;
      const faultAt = (sign) => (from = textAt + text.search(sign)) >= textAt;
      if (!open.length && faultAt(/[^ \t\r\n]/)) return inLine("text stands outside of <svg>. Remove it");
      if (faultAt(/]]>/)) return inLine('write "]]>" as "]]&gt;"');
      if (faultAt(NOT_A_REFERENCE)) return inLine(referenceProblem(text));
      continue;
    }
    const end = take(END_TAG)?.[1];
    if (end !== undefined) {
      const last = open.pop();
      if (last && last.name !== end && listed([last.name], withoutSvg(end))) return inLine(`write </${end}> as </${last.name}>`);
      if (last?.name !== end && !open.some((element) => element.name === end)) return inLine(`</${end}> closes nothing. Remove it`);
      if (last.name !== end) return inLine(`</${end}> stands where </${last.name}> belongs. Close each element before the one around it`);
      continue;
    }
    const name = take(START_TAG)?.[1];
    if (name === undefined) {
      if (s.startsWith("<!--", at)) return inLine('a comment has no end or holds "--". Correct or remove it');
      if (s.startsWith("<!", at)) return inLine('remove the part that starts with "<!", such as a document type or CDATA');
      if (s.startsWith("<?", at)) return inLine('remove the instruction that starts with "<?"');
      const endTag = open.length ? `Write it as </${open.at(-1).name}> or remove it` : "Remove it";
      return inLine(s.startsWith("</", at) ? `an end tag is cut off or not written correctly. ${endTag}` : 'write "<" as "&lt;" when it is part of a text, otherwise remove the space after it');
    }
    if (!ALLOWED_SVG_TAGS.has(name)) {
      const known = listed(ALLOWED_SVG_TAGS, withoutSvg(name));
      return inLine(known ? `write <${name}> as <${known}>, and its end tag too` : `a logo may not hold the element <${name}>. Remove it`);
    }
    if (!open.length && hasRoot) return inLine(name === "svg" ? "a second <svg> element starts here. Keep one <svg> element" : `<${name}> stands outside of <svg>. Move it into <svg> or remove it`);
    if (!hasRoot && name !== "svg") return inLine("the first element has to be <svg>");
    const names = new Set();
    let close;
    while (!(close = take(TAG_CLOSE))) {
      const attribute = take(ATTRIBUTE);
      if (!attribute) {
        from = at + Math.max(s.slice(at).search(/\S/), 0);
        return inLine(`the tag <${name}> is cut off or not written correctly. Each attribute needs a space before it, a name, "=" and a value in quotes, with "<" in the value written as "&lt;", and the tag ends with ">" or "/>"`);
      }
      const value = attribute[2] ?? attribute[3];
      const problem = names.has(attribute[1]) ? `<${name}> has the attribute "${attribute[1]}" twice. Keep one` : attributeProblem(attribute[1], value);
      if (problem) {
        // A wrong reference has its own place in the value; any other problem is one of the attribute.
        from = problem === referenceProblem(value) ? at - 1 - value.length + value.search(NOT_A_REFERENCE) : attribute.index + attribute[0].search(/\S/);
        return inLine(problem);
      }
      names.add(attribute[1]);
    }
    if (!hasRoot && !names.has("xmlns")) return inLine(`add xmlns="${SVG_NAMESPACE}" to <svg>`);
    hasRoot = true;
    if (!close[1]) open.push({ name, from });
  }
  if (open.length) {
    const last = open.pop();
    from = last.from;
    return inLine(`<${last.name}> has no end tag. Add </${last.name}>, or export the logo again when the file is cut off`);
  }
  return hasRoot ? null : "The file holds no <svg> element. Export the logo again as an SVG.";
}

/** The logo, given as `logoProblem` takes it, as a bounded inline data URI, as it is written without the white space around it, or null when it has a problem. */
export function sanitizeSvgToDataUri(logo) {
  if (logoProblem(logo) !== null) return null;
  return `data:image/svg+xml;base64,${Buffer.from(textOf(logo).trim(), "utf8").toString("base64")}`;
}

/** What a logo file must be, in the words an author reads. */
export const LOGO_FORM =
  `one <svg> document, valid as XML, of at most ${MAX_LOGO_BYTES} bytes using only the allowed element/attribute vocabulary, with no ` +
  `external reference (no script/style/use/image, no url() outside url(#id), no CDATA or doctype, no reference such as &nbsp; or &#65;)`;

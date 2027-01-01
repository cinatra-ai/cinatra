// What the file of a declared `cinatra.logo` may hold. The only copy of these rules: the
// check of a package (`checkDeclaredLogo` in ./conformance-rules.mjs) and the reader that
// gives the picture to the host (scripts/extensions/lib/declared-logo.mjs) both call it.

// The file is untrusted, so it is read once from its first to its last sign, and whatever does not
// fit is refused. What fits is a small part of XML: one XML line, comments, start tags, end tags and
// text. A document type, CDATA, an instruction and a reference to a character are not part of it.
// Elements and attributes come from the two lists below, letter for letter. So a name outside ASCII
// is refused, although XML allows it. A value may name only a part of the logo itself, `url(#id)`.
export const MAX_LOGO_BYTES = 16 * 1024;
const MAX_DEPTH = 32;
const MAX_REFERENCES = 200;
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
// The addresses that a second namespace may have, letter for letter: those that drawing programs write.
const OTHER_NAMESPACES = new Set([
  SVG_NAMESPACE, "http://www.w3.org/1999/xlink", "http://www.w3.org/1999/02/22-rdf-syntax-ns#", "http://purl.org/dc/elements/1.1/",
  "http://creativecommons.org/ns#", "http://web.resource.org/cc/", "http://www.inkscape.org/namespaces/inkscape",
  "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd", "http://inkscape.sourceforge.net/DTD/sodipodi-0.dtd", "http://www.serif.com/",
  "http://www.bohemiancoding.com/sketch/ns", "https://boxy-svg.com", "http://www.figma.com/figma/ns", "http://ns.adobe.com/AdobeIllustrator/10.0/",
  "http://ns.adobe.com/AdobeSVGViewerExtensions/3.0/", "http://ns.adobe.com/Extensibility/1.0/", "http://ns.adobe.com/Graphs/1.0/",
]);
// Words and names for a reader or an editor. They load nothing, so they may hold any text.
const FREE_ATTRS = new Set(["aria-label", "id", "class"]);
// Every other value is made of these signs, of references inside the logo and of the functions for a color or a place.
const VALUE =
  /^(?:[\w \t\r\n.,;%#+-]|(?<![\w-])(?:url\([ \t\r\n]*(?:#[\p{L}\p{N}_.:-]+|'#[\p{L}\p{N}_.:-]+'|"#[\p{L}\p{N}_.:-]+")[ \t\r\n]*\)|(?:rgba?|hsla?|matrix|translate|scale|rotate|skewX|skewY)\([\w \t\r\n.,%/+-]*\)))*$/u;
const REFERENCES = /url\([ \t\r\n]*["']?#([\p{L}\p{N}_.:-]+)/gu;
const NO_NAMESPACE = `an xmlns is missing or is not "${SVG_NAMESPACE}"`;
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const XML_LINE =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const COMMENT = /<!--(?:[^-]|-[^-])*-->/y;
const TEXT = /[^<]+/y;
const END_TAG = /<\/([^\s<>/]+)[ \t\r\n]*>/y;
const START_TAG = /<([A-Za-z_:\u0080-\uFFFF][^\s<>/!?=&"']*)/y;
const ATTRIBUTE = /[ \t\r\n]+([^\s<>/=&"']+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
const TAG_CLOSE = /[ \t\r\n]*(\/?)>/y;

const NOT_A_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos);)/;
const REFERENCE = 'an "&" starts none of &amp;, &lt;, &gt;, &quot; and &apos;';

/** What is wrong with an attribute, or null. */
function attributeProblem(name, value) {
  if (NOT_A_REFERENCE.test(value)) return REFERENCE;
  if (name === "xmlns") return value === SVG_NAMESPACE ? null : NO_NAMESPACE;
  if (name.startsWith("xmlns:")) {
    // A second namespace declares a name for its author only: no element and no attribute may use it.
    if (name === "xmlns:xmlns" || !/^xmlns:[A-Za-z_][\w.-]*$/.test(name)) return `"${name}" may not stand in a logo`;
    const isKnown = name === "xmlns:xml" ? value === XML_NAMESPACE : OTHER_NAMESPACES.has(value);
    return isKnown ? null : `"${name}" may not stand in a logo with this value`;
  }
  if (name !== "xml:space" && !ALLOWED_SVG_ATTRS.has(name)) return `a logo may not hold the attribute "${name}"`;
  return FREE_ATTRS.has(name) || VALUE.test(value) ? null : `the attribute "${name}" holds a value that a logo may not hold`;
}

/** How many other parts the logo refers to: a part that refers to others counts them again at each place that names it. */
function countOf(references, byPart) {
  const counts = new Map();
  const count = (id) => {
    if (!counts.has(id)) {
      counts.set(id, Infinity); // the count of a part that refers to itself
      counts.set(id, 1 + sum(byPart.get(id) ?? []));
    }
    return counts.get(id);
  };
  const sum = (ids) => ids.reduce((total, id) => total + count(id), 0);
  return sum(references);
}

/** The text of a logo, given as text or as the bytes of its file, or null when it is no text that XML allows. */
function textOf(logo) {
  try {
    const text = typeof logo === "string" ? logo : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(logo);
    return NOT_XML.test(text) ? null : text;
  } catch {
    return null;
  }
}

/** Where the document starts and ends in the text: behind a byte order mark and the white space of XML, and no other. */
function placeOf(text) {
  const isSpace = (sign) => sign === " " || sign === "\t" || sign === "\r" || sign === "\n";
  let start = text[0] === "\uFEFF" ? 1 : 0;
  let end = text.length;
  while (isSpace(text[start])) start++;
  while (end > start && isSpace(text[end - 1])) end--;
  return [start, end];
}

/**
 * Why the host does not show this logo, as a sentence for its author, or null when it does. A reader
 * of a file gives its bytes: a decoder that repairs them would hide that the file is broken.
 */
export function logoProblem(logo) {
  const size = typeof logo === "string" ? Buffer.byteLength(logo) : (logo?.byteLength ?? Infinity);
  if (size > MAX_LOGO_BYTES) return `The file is larger than ${MAX_LOGO_BYTES} bytes.`;
  const svg = textOf(logo);
  if (svg === null) return "The file is not text in UTF-8, or it holds a character that XML does not allow.";
  const [above, below] = placeOf(svg);
  const s = svg.slice(above, below);
  let at = 0;
  let from = 0; // the place that a sentence names
  const take = (piece) => {
    piece.lastIndex = at;
    const found = piece.exec(s);
    if (found) at = piece.lastIndex;
    return found;
  };
  const inLine = (problem) => `Line ${svg.slice(0, above + from).split(/\r\n?|\n/).length}: ${problem}.`;
  if (!take(XML_LINE) && /^<\?xml\s/i.test(s)) return inLine("the XML line is not one for XML 1.0 in UTF-8, or it is not written correctly");

  const open = []; // the elements that have no end tag yet, each with its place
  const references = []; // the parts that the logo names, once for each place
  const byPart = new Map(); // the same for each part with an id, with what stands inside it
  let hasRoot = false;
  while (at < s.length) {
    from = at;
    if (take(COMMENT)) continue;
    const text = take(TEXT)?.[0];
    if (text !== undefined) {
      const textAt = from;
      const faultAt = (sign) => (from = textAt + text.search(sign)) >= textAt;
      if (!open.length && faultAt(/[^ \t\r\n]/)) return inLine("text stands outside of <svg>");
      if (faultAt(/]]>/)) return inLine('a text holds "]]>"');
      if (faultAt(NOT_A_REFERENCE)) return inLine(REFERENCE);
      continue;
    }
    const end = take(END_TAG)?.[1];
    if (end !== undefined) {
      if (open.pop()?.name !== end) return inLine(`</${end}> is not the end of the last open element`);
      continue;
    }
    const name = take(START_TAG)?.[1];
    if (name === undefined) {
      if (s.startsWith("<!--", at)) return inLine("a comment is not written correctly");
      if (/^<[!?]/.test(s.slice(at, at + 2))) return inLine('a part that starts with "<!" or "<?" may stand in a logo only as a comment, or as the XML line at the start');
      return inLine(s.startsWith("</", at) ? "an end tag is not written correctly" : 'a "<" starts no tag');
    }
    if (!ALLOWED_SVG_TAGS.has(name)) return inLine(`a logo may not hold the element <${name}>`);
    if (!open.length && hasRoot) return inLine(`<${name}> stands outside of the first element`);
    if (!hasRoot && name !== "svg") return inLine("the first element is not <svg>");
    if (open.length >= MAX_DEPTH) return inLine(`a logo may hold at most ${MAX_DEPTH} levels of elements inside each other`);
    const names = new Map();
    let close;
    while (!(close = take(TAG_CLOSE))) {
      const attribute = take(ATTRIBUTE);
      if (!attribute) {
        from = at + Math.max(s.slice(at).search(/[^ \t\r\n]/), 0);
        return inLine(`the tag <${name}> is not written correctly`);
      }
      const value = attribute[2] ?? attribute[3];
      const problem = names.has(attribute[1]) ? `<${name}> has the attribute "${attribute[1]}" twice` : attributeProblem(attribute[1], value);
      if (problem) {
        // A wrong reference has its own place in the value; any other problem is one of the attribute.
        from = problem === REFERENCE ? at - 1 - value.length + value.search(NOT_A_REFERENCE) : attribute.index + attribute[0].search(/\S/);
        return inLine(problem);
      }
      names.set(attribute[1], value);
    }
    if (!hasRoot && !names.has("xmlns")) return inLine(NO_NAMESPACE);
    hasRoot = true;
    const element = { name, from, id: names.get("id") };
    for (const [attribute, value] of names) {
      for (const [, id] of FREE_ATTRS.has(attribute) ? [] : value.matchAll(REFERENCES)) {
        references.push(id);
        for (const part of [...open, element]) if (part.id !== undefined) byPart.set(part.id, byPart.get(part.id) ?? []).get(part.id).push(id);
      }
    }
    if (!close[1]) open.push(element);
  }
  if (open.length) {
    const last = open.pop();
    from = last.from;
    return inLine(`<${last.name}> has no end tag`);
  }
  if (!hasRoot) return "The file holds no <svg> element.";
  return countOf(references, byPart) > MAX_REFERENCES ? `A logo may refer to at most ${MAX_REFERENCES} other parts, counted at each place that needs them.` : null;
}

/** The logo, given as `logoProblem` takes it, as a bounded inline data URI, as it is written without the white space around it, or null when it has a problem. */
export function sanitizeSvgToDataUri(logo) {
  if (logoProblem(logo) !== null) return null;
  const text = textOf(logo);
  return `data:image/svg+xml;base64,${Buffer.from(text.slice(...placeOf(text)), "utf8").toString("base64")}`;
}

/** What a logo file must be, in the words an author reads. */
export const LOGO_FORM =
  `one <svg> document, valid as XML, of at most ${MAX_LOGO_BYTES} bytes using only the allowed element/attribute vocabulary, with no ` +
  `external reference (no script/style/use/image, no url() outside url(#id), no CDATA or doctype, no reference such as &nbsp; or &#65;)`;

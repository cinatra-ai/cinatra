// What the file of a declared `cinatra.logo` may hold. The only copy of these rules: the
// check of a package (`checkDeclaredLogo` in ./conformance-rules.mjs) and the reader that
// gives the picture to the host (scripts/extensions/lib/declared-logo.mjs) both call it.

// PURE SVG sanitizer — given raw SVG text, return a bounded inline data URI
// or null. Defends the host card surface from a hostile/marketplace logo asset. It
// reads names and values, not whether the document is complete.
// A logo icon needs only a tiny shape/group/gradient vocabulary, so this FAILS
// CLOSED via an ALLOWLIST of element + attribute names (rather than a fragile
// denylist that namespace-prefixes / CSS-escapes can slip past): every tag and
// attribute name must be in the safe set, no namespaced (`ns:tag`) elements, no
// backslashes (CSS escapes), no entities (encoding bypass), no doctype/entity/
// CDATA, and only INTERNAL `url(#id)` references (e.g. a gradient).
export const MAX_LOGO_BYTES = 16 * 1024;
const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "defs", "lineargradient", "radialgradient", "stop", "clippath", "mask",
  "symbol", "title", "desc", "metadata", "text", "tspan",
]);
const ALLOWED_SVG_ATTRS = new Set([
  "id", "class", "viewbox", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "d", "points", "transform",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap",
  "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset",
  "stroke-opacity", "opacity", "clip-path", "clip-rule", "mask", "offset",
  "stop-color", "stop-opacity", "gradientunits", "gradienttransform", "spreadmethod",
  "preserveaspectratio", "version", "color", "vector-effect", "shape-rendering",
  "color-interpolation", "color-interpolation-filters", "role", "aria-hidden",
  "aria-label", "focusable",
]);
export function sanitizeSvgToDataUri(svg) {
  if (typeof svg !== "string") return null;
  if (Buffer.byteLength(svg, "utf8") > MAX_LOGO_BYTES) return null;
  const s = svg.trim();
  // Bare SVG document (optional XML prolog) — nothing executable before the root.
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(s)) return null;
  // Reject numeric + non-XML-predefined named entities (entity-encoding bypass),
  // backslashes (CSS hex escapes like `u\72l(`), and DTD/CDATA constructs.
  if (/&#/.test(s) || /&(?!(?:amp|lt|gt|quot|apos);)[a-z0-9]+;/i.test(s)) return null;
  if (/\\/.test(s)) return null;
  if (/<!doctype|<!entity|<!\[cdata/i.test(s)) return null;
  // Element allowlist — every (possibly-namespaced) tag name must be safe; a
  // namespace prefix (`ns:script`) is rejected outright.
  for (const m of s.matchAll(/<\s*\/?\s*([a-zA-Z_][\w.:-]*)/g)) {
    const tag = m[1].toLowerCase();
    if (tag.includes(":") || !ALLOWED_SVG_TAGS.has(tag)) return null;
  }
  // Attribute allowlist — every attribute name must be safe; xmlns / xmlns:* and
  // the xml: namespace are the only permitted namespaced attrs (declarations
  // only — no xlink:href / data refs).
  for (const m of s.matchAll(/[\s"'\/]([a-zA-Z_][\w.:-]*)\s*=/g)) {
    const attr = m[1].toLowerCase();
    if (attr === "xmlns" || attr.startsWith("xmlns:") || attr === "xml:space") continue;
    if (!ALLOWED_SVG_ATTRS.has(attr)) return null;
  }
  // Attribute VALUES must carry no external-reference vector. xmlns/xmlns:* alone
  // legitimately hold the SVG namespace URI; every other quoted attribute value
  // is rejected if it contains a scheme (`://`), an external `url()` (anything
  // but an internal `url(#id)`), or any CSS function that can fetch a resource
  // (image-set / cross-fade / image() / element() / paint() / src() / -webkit-*).
  for (const m of s.matchAll(/([a-zA-Z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const name = m[1].toLowerCase();
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    const value = m[2] ?? m[3] ?? "";
    if (/:\/\//.test(value)) return null;
    if (/url\((?!\s*['"]?\s*#)/i.test(value)) return null;
    if (/(?:image-set|cross-fade|\bimage|\belement|\bpaint|\bsrc)\s*\(/i.test(value)) return null;
    if (/-webkit-/i.test(value)) return null;
  }
  // Belt-and-suspenders: no external url(...) anywhere (only internal url(#id)).
  if (/url\((?!\s*['"]?\s*#)/i.test(s)) return null;
  return `data:image/svg+xml;base64,${Buffer.from(s, "utf8").toString("base64")}`;
}

/** What a logo file must be, in the words an author reads. */
export const LOGO_FORM =
  `a bare <svg> document of at most ${MAX_LOGO_BYTES} bytes using only the allowed element/attribute vocabulary, with no ` +
  `external reference (no script/style/use/image, no url() outside url(#id), no entities/CDATA/doctype)`;

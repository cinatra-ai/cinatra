// The one reader of a declared `cinatra.logo`: a package-relative ".svg" path,
// read inside the package only and inlined as a sanitized data URI. Two callers
// share it, so both roads give the same picture for the same package:
//   - the manifest generator, for an extension that is in the image;
//   - the host (src/lib/extension-install-resolution.ts), for an extension that
//     is installed while the app runs, after its package passed the trust gate.
// Kind-neutral: `cinatra.logo` is a cross-kind key.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

// PURE SVG sanitizer — given raw SVG text, return a bounded inline data URI
// or null. Defends the host card surface from a hostile/marketplace logo asset.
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
    if (/url\(\s*['"]?\s*(?!#)/i.test(value)) return null;
    if (/(?:image-set|cross-fade|\bimage|\belement|\bpaint|\bsrc)\s*\(/i.test(value)) return null;
    if (/-webkit-/i.test(value)) return null;
  }
  // Belt-and-suspenders: no external url(...) anywhere (only internal url(#id)).
  if (/url\(\s*['"]?\s*(?!#)/i.test(s)) return null;
  return `data:image/svg+xml;base64,${Buffer.from(s, "utf8").toString("base64")}`;
}

/**
 * Resolve a DECLARED `cinatra.logo` to `{ dataUri, error }` (cinatra#1482).
 *
 * Containment first, then the sanitizer; and it REPORTS WHY a declared logo did
 * not resolve, so the per-connector `cinatra.logo` rollout cannot degrade
 * SILENTLY. The distinction that matters:
 *
 *   - ABSENT (`undefined` / `null`) → `{ dataUri: null, error: null }`. The
 *     documented default: the host falls back through its client icon map →
 *     catalog icon → vendor logo → kind emblem exactly as before. NOT an error.
 *   - DECLARED but unresolvable (wrong extension, missing file, escapes the
 *     package, unreadable, or REJECTED by the SVG sanitizer) →
 *     `{ dataUri: null, error: "<why>" }`. The author asked for a self-describing
 *     logo and would otherwise get the generic fallback with no signal at all;
 *     the generation gate turns that into a loud build failure.
 *
 * @param {string} packageRoot the directory that holds the package.json
 * @param {unknown} logoRel the raw `cinatra.logo` value
 * @returns {{ dataUri: string | null, error: string | null }}
 */
export function resolveDeclaredLogoInPackage(packageRoot, logoRel) {
  if (logoRel === undefined || logoRel === null) return { dataUri: null, error: null };
  if (typeof logoRel !== "string" || logoRel.trim().length === 0) {
    return {
      dataUri: null,
      error:
        `cinatra.logo must be a non-empty package-relative ".svg" path ` +
        `(got ${typeof logoRel === "string" ? "an empty/blank string" : typeof logoRel})`,
    };
  }
  // NOTE (codex round-1): resolution runs on the RAW value, exactly as before —
  // `trim()` is used only for the emptiness + ".svg" suffix checks, which is
  // what the pre-#1482 function did. Trimming the path before `resolve` would
  // silently START resolving `" ./logo.svg "` (a declaration that used to fail);
  // that stays a failure, now with a reason instead of a silent null.
  const rel = logoRel;
  if (!rel.trim().toLowerCase().endsWith(".svg")) {
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" is not a ".svg" path — the host inlines a sanitized SVG, no other format is read`,
    };
  }
  const pkgRoot = resolve(/* turbopackIgnore: true */ packageRoot);
  const abs = resolve(/* turbopackIgnore: true */ pkgRoot, rel);
  // Lexical containment first (cheap reject of `../` escapes).
  if (abs !== pkgRoot && !abs.startsWith(pkgRoot + sep)) {
    return { dataUri: null, error: `cinatra.logo "${rel}" escapes the package directory` };
  }
  let realRoot;
  let realAbs;
  try {
    realRoot = realpathSync(pkgRoot);
    realAbs = realpathSync(abs); // follows symlinks — then re-check containment
  } catch {
    // realpath fails for a missing path AND for an unreadable/permission-denied
    // one (codex round-2) — say both rather than assert the file is absent.
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" does not resolve to a readable file inside the package`,
    };
  }
  if (realAbs !== realRoot && !realAbs.startsWith(realRoot + sep)) {
    return {
      dataUri: null,
      error: `cinatra.logo "${rel}" resolves (through a symlink) outside the package directory`,
    };
  }
  let svg;
  try {
    // Size and file type are read before the content: an installed package is
    // untrusted, so an oversize file is never loaded and a pipe never opened.
    const stat = statSync(realAbs);
    if (!stat.isFile()) throw new Error("not a regular file");
    svg = stat.size > MAX_LOGO_BYTES ? null : readFileSync(realAbs, "utf8");
  } catch {
    return { dataUri: null, error: `cinatra.logo "${rel}" could not be read` };
  }
  const dataUri = sanitizeSvgToDataUri(svg);
  if (dataUri === null) {
    return {
      dataUri: null,
      error:
        `cinatra.logo "${rel}" was REJECTED by the SVG sanitizer — it must be a bare <svg> document ` +
        `of at most ${MAX_LOGO_BYTES} bytes using only the allowed element/attribute vocabulary, with no ` +
        `external reference (no script/style/use/image, no url() outside url(#id), no entities/CDATA/doctype)`,
    };
  }
  return { dataUri, error: null };
}

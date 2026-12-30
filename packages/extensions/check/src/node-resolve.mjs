// Which file of a finished package an import loads, by the rules of Node for `import`
// (https://nodejs.org/api/esm.html#resolution-algorithm-specification): the exact file, without
// a guess at an ending. The files of a repository are resolved by `packageFileOf` in
// ./conformance-rules.mjs, because there an import can name a file that the build still writes.

/** The conditions of `exports` that Node sets for `import`; `default` always fits. */
const CONDITIONS = Object.freeze(["node", "import", "module-sync", "node-addons", "default"]);
/** A target that Node refuses. In a list the next one is tried. */
const INVALID = Symbol("invalid target");
const BAD_SEGMENT = /(?:^|[\\/])(?:\.|%2e|\.\.|\.%2e|%2e\.|%2e%2e|node_modules)(?=[\\/]|$)/i;

/** The path that an address of `target`, seen from the file or folder `from`, names in the package; null outside of it. */
function pathOf(target, from) {
  try {
    const base = `file:///package/${from.split("/").map(encodeURIComponent).join("/")}`;
    const { pathname } = new URL(target, base);
    if (/%2f|%5c/i.test(pathname)) return null;
    const path = decodeURIComponent(pathname);
    return path.startsWith("/package/") ? path.slice("/package/".length) : null;
  } catch {
    return null;
  }
}

/** The target that a value of `exports` selects: a path, `null` (closed), `undefined` (no condition fits) or INVALID. */
function targetOf(value, star) {
  if (value === null) return null;
  if (typeof value === "string") {
    if (!value.startsWith("./") || BAD_SEGMENT.test(value.slice(2)) || (star !== null && BAD_SEGMENT.test(star))) return INVALID;
    return star === null ? value : value.replaceAll("*", () => star);
  }
  if (Array.isArray(value)) {
    let last = null;
    for (const item of value) {
      const target = targetOf(item, star);
      if (typeof target === "string") return target;
      if (target !== undefined) last = target;
    }
    return last;
  }
  if (typeof value !== "object" || Object.keys(value).some((key) => /^(?:0|[1-9]\d*)$/.test(key))) return INVALID;
  for (const [condition, inner] of Object.entries(value)) {
    if (!CONDITIONS.includes(condition)) continue;
    const target = targetOf(inner, star);
    if (target !== undefined) return target;
  }
  return undefined;
}

/** `exports` as a map from subpaths; null for one that Node refuses or that is not there. */
function subpathsOf(exports) {
  if (exports === undefined || exports === null) return null;
  if (typeof exports !== "object" || Array.isArray(exports)) return { ".": exports };
  const keys = Object.keys(exports);
  const dotted = keys.filter((key) => key.startsWith("."));
  if (dotted.length === 0) return { ".": exports };
  return dotted.length === keys.length ? exports : null;
}

/** The part of `subpath` that the star of the key `pattern` stands for, or null. */
function starOf(pattern, subpath) {
  const [head, tail, more] = pattern.split("*");
  if (tail === undefined || more !== undefined) return null;
  return subpath !== head && subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= pattern.length
    ? subpath.slice(head.length, subpath.length - tail.length)
    : null;
}

/** The target for `subpath` ("." or "./…"): the key of that name, or else the pattern with the longest head. */
function exportTarget(exports, subpath) {
  const map = subpathsOf(exports);
  if (map === null) return null;
  if (Object.hasOwn(map, subpath) && !subpath.includes("*") && !subpath.endsWith("/")) return targetOf(map[subpath], null);
  const [key] = Object.keys(map)
    .filter((pattern) => starOf(pattern, subpath) !== null)
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  return key === undefined ? null : targetOf(map[key], starOf(key, subpath));
}

/** The file of `files` that the import `spec` in the file `from` loads, or null: by a relative path, or by the package's own name through `exports`. */
export function importedFile(pkg, files, from, spec) {
  let path = null;
  if (/^\.\.?(?:\/|$)/.test(spec)) path = pathOf(spec, from);
  else if (typeof pkg.name === "string" && pkg.name !== "" && (spec === pkg.name || spec.startsWith(`${pkg.name}/`))) {
    const target = exportTarget(pkg.exports, `.${spec.slice(pkg.name.length)}`);
    path = typeof target === "string" ? pathOf(target, "") : null;
  }
  return path !== null && files.has(path) ? path : null;
}

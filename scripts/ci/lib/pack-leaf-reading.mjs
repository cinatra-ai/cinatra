// THE PACK LEAF READING, shared (cinatra#4531, cinatra#5362).
//
// How a value is judged to name an extension package: by the package's leaf
// (its name without the scope) when the leaf ends in a canonical kind suffix,
// found as a whole part of the value. scripts/ci/core-extension-border-gate.mjs
// reads core's source and JSON files this way (`pack-slug-in-core` and its
// stages); scripts/ci/boot-rows-absent-extensions.mjs reads the database rows a
// required-only boot writes the same way. One reading, so the two checks cannot
// derive a name differently.
//
// Node builtins only (none at all): the prod-boot e2e runs it on a runner that
// has no node_modules.

/** The canonical package suffixes of the extension kinds, as the naming rule accepts them
 *  (packages/extensions/src/__tests__/naming-conformance.test.ts, isAllowedDirShapeForKind):
 *  `-agent` or `-assistant`, `-connector`, `-artifact` or `-artifacts`, `-skill`, `-workflow`. */
export const KIND_SUFFIX_RE = /-(agent|assistant|connector|artifacts?|skill|workflow)$/;

/** `pack-slug-in-core` (cinatra#4531): the leaf of every pack (its package name without the
 *  scope), mapped to the package(s) that carry it. Derived from the pack universe, never
 *  hand-listed. Only a leaf that ends in a canonical kind suffix is read, so a one-word or
 *  generic leaf cannot make an ordinary word a finding. */
export function packLeafNames(packs) {
  const leaves = new Map();
  for (const p of packs) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    if (!KIND_SUFFIX_RE.test(leaf)) continue;
    leaves.set(leaf, [...(leaves.get(leaf) ?? []), String(p)].sort());
  }
  return leaves;
}

/** The leaves among the parts of one token value (cinatra#4531): the value split on the characters
 *  that separate the parts of a package reference as the product writes and parses it, each part
 *  trimmed: `/ ? # = &` of a path or URL, `@` before a version range (`@scope/<leaf>@^1.0.0`,
 *  packages/extensions/src/required-in-prod.ts), `:` before a type in a type id (`@scope/<leaf>:x`,
 *  packages/objects/src/claims.ts) and `,` in a list (src/lib/extension-auto-update.ts). The leaf
 *  of a scoped name (`@scope/<leaf>`) is a part too. */
export const PATH_PART_SEPARATORS = /[/?#=&@:,]/;
export function leafParts(value, leaves) {
  return value
    .split(PATH_PART_SEPARATORS)
    .map((part) => part.trim())
    .filter((part) => leaves.has(part));
}

/** The JSON Pointer (RFC 6901) of one token: `~` as `~0`, `/` as `~1`; the root is "". */
export function jsonPointer(path) {
  return path.map((p) => `/${String(p).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

/** The leaves one parsed JSON document names (cinatra#4531, stage 4): every string value (in an
 *  object or an array, at any depth) and every object key, split and judged by leafParts, in
 *  document order (a key before its value). Each occurrence is `{ leaf, path, isKey }`, `path` the
 *  token's path (keys and array indexes). An object member whose JSON Pointer is in `skip` is not
 *  read (its key nor its value). Numbers, booleans and null are not read. */
export function jsonLeafOccurrences(doc, leaves, { skip = new Set() } = {}) {
  const out = [];
  const report = (value, path, isKey) => {
    for (const leaf of leafParts(value, leaves)) out.push({ leaf, path, isKey });
  };
  const visit = (v, path) => {
    if (typeof v === "string") report(v, path, false);
    else if (Array.isArray(v)) v.forEach((x, i) => visit(x, [...path, i]));
    else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (skip.has(jsonPointer([...path, k]))) continue; // an exactly named excluded place
        report(k, [...path, k], true);
        visit(x, [...path, k]);
      }
    }
  };
  visit(doc, []);
  return out;
}

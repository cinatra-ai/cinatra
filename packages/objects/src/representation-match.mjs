// What a declared representation names: one form, every form of a type, or every
// form. The renderer registry, the registrar and the audits under `scripts/audit`
// (plain node, so this file is no TypeScript) read this one place.
//
// Only type and subtype make a wildcard. An asterisk in a parameter is text:
// `application/x-report; note="A * B"` and `application/x-report; profile=image/*`
// each name one form.

/**
 * Representation-pattern to mime match specificity (higher = more specific), or
 * -1 when the pattern does not match the mime. Exact(3) > type-wildcard(2) >
 * universal catch-all(1).
 *
 * @param {string} pattern
 * @param {string} mime
 * @returns {number}
 */
export function representationMatchSpecificity(pattern, mime) {
  if (pattern === mime) return 3;
  if (pattern === "*/*") return 1;
  if (/^[^/;]+\/\*$/.test(pattern) && mime.startsWith(pattern.slice(0, -1))) return 2;
  return -1;
}

/**
 * True iff `pattern` names one form (`type/subtype`), no wildcard and no catch-all.
 *
 * @param {string} pattern
 * @returns {boolean}
 */
export function isExactMimePattern(pattern) {
  const essence = pattern.split(";", 1)[0].trim();
  if (essence.includes("*")) return false;
  const slash = essence.indexOf("/");
  return slash > 0 && slash < essence.length - 1;
}

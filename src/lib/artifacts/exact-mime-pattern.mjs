/**
 * True iff `pattern` names one MIME (`type/subtype`), not a type wildcard and not
 * the catch-all. Only type and subtype decide: an asterisk in a parameter is text
 * (`application/x-report; note="A * B"`). The renderer registrar and the audits
 * under `scripts/audit` read this one function.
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

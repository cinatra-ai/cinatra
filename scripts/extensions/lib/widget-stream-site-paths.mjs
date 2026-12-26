// The manifest generator and the approval reader check the same site addresses.
// Keep the declared strings exact. Neither reader decodes or normalizes a path.

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function plainObject(value) {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function sitePath(value) {
  if (typeof value !== "string" || value.length > 200 || !value.startsWith("/") || value.includes("..")) {
    return false;
  }
  if (value === "/") return true;
  const segments = value.slice(1).split("/");
  if (segments.at(-1) === "") segments.pop();
  return segments.every((part) => part !== "." && /^[A-Za-z0-9._~-]+$/.test(part));
}

const pathAdvice =
  'write a path on the site\'s own origin, such as "/admin/chat", up to 200 characters long. ' +
  'Start with one "/" and use letters, digits, ".", "_", "~" and "-" between single slashes. ' +
  'Leave out hosts, schemes, "//", backslashes, "..", single "." segments, "%" encoding, "?", "#", spaces and control characters.';

/** @param {Record<string, unknown>} declaration @returns {string[]} */
export function widgetStreamSitePathProblems(declaration) {
  const problems = [];
  if (Object.hasOwn(declaration, "remoteChatPath") && !sitePath(declaration.remoteChatPath)) {
    problems.push(`remoteChatPath: ${pathAdvice}`);
  }
  if (!Object.hasOwn(declaration, "connectCallback")) return problems;
  const callback = declaration.connectCallback;
  if (!plainObject(callback) || Object.keys(callback).some((key) => key !== "path" && key !== "query")) {
    problems.push("connectCallback: write an object with only path and optional query.");
    return problems;
  }
  if (!Object.hasOwn(callback, "path") || !sitePath(callback.path)) {
    problems.push(`connectCallback.path: ${pathAdvice} Put query parameters in connectCallback.query.`);
  }
  if (Object.hasOwn(callback, "query")) {
    const entries = plainObject(callback.query) ? Object.entries(callback.query) : [];
    if (entries.length < 1 || entries.length > 8) {
      problems.push("connectCallback.query: write an object with 1 to 8 query parameters.");
    } else {
      for (const [key, value] of entries) {
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) {
          problems.push('connectCallback.query: write a name starting with a letter, using up to 64 letters, digits, "_" or "-".');
        } else if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,128}$/.test(value) || value.includes("..")) {
          problems.push(`connectCallback.query.${key}: write a string of 1 to 128 letters, digits, ".", "_", "~" or "-", without "..".`);
        }
      }
    }
  }
  return problems;
}

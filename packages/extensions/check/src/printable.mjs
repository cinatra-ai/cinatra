// A value out of a checked package (a file name, the package name, a manifest
// value, a parser message), made safe to print: it cannot start a new line or
// turn a line around, and it cannot be of any length.

/** Longest value, in characters, that is printed. */
export const PRINTABLE_LIMIT = 4096;
/** Control, format, line separator, paragraph separator and lone surrogate characters. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/** `value` as one line, unsafe characters written as `\u{xxxx}`. A second call changes nothing. */
export function printable(value) {
  const text = String(value);
  const escaped = text.slice(0, PRINTABLE_LIMIT).replace(UNSAFE, (char) => `\\u{${char.codePointAt(0).toString(16).padStart(4, "0")}}`);
  const cut = text.length > PRINTABLE_LIMIT || escaped.length > PRINTABLE_LIMIT;
  return cut ? `${escaped.slice(0, PRINTABLE_LIMIT)}...` : escaped;
}

/** `finding` with every text that can hold a value of the package made printable. */
export function printableFinding(finding) {
  const safe = { ...finding };
  for (const key of ["file", "detail", "item", "floorKey"]) {
    if (Object.hasOwn(safe, key)) safe[key] = printable(safe[key]);
  }
  return safe;
}

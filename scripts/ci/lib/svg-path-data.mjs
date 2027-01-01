// Reads SVG path data (the value of `d` of a `<path>`) by its grammar, for the rule
// `extension-picture-table-in-core` of scripts/ci/core-extension-border-gate.mjs (cinatra#4517).

/** How many numbers one step of each command takes. */
const NUMBERS = { m: 2, l: 2, t: 2, h: 1, v: 1, c: 6, s: 4, q: 4, a: 7, z: 0 };

const COMMAND = /\s*([a-z])/iy;
/** A number as SVG writes it; the next one may follow without a gap (`4.5-5`, `.5.5`). */
const NUMBER = /\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/iy;
/** The two flags of an arc are one digit each, also without a gap (`a1 1 0 011 1`). */
const FLAG = /\s*[01]/y;
const COMMA = /\s*,/y;

/** Whether a text is path data and nothing else: it starts with a move, every command has its count of numbers or a
 *  multiple of it, nothing is left over, and at least one line or curve is drawn. Further pairs of a move are lines. */
export function isPathData(text) {
  let at = 0;
  let draws = false;
  const take = (pattern) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found;
  };
  for (let first = true; text.slice(at).trim() !== ""; first = false) {
    const command = take(COMMAND)?.[1].toLowerCase();
    if (!(command in NUMBERS) || (first && command !== "m")) return false;
    const size = NUMBERS[command];
    let count = 0;
    while (size > 0) {
      const before = at;
      if (count > 0) take(COMMA);
      const isFlag = command === "a" && (count % 7 === 3 || count % 7 === 4);
      if (!take(isFlag ? FLAG : NUMBER)) {
        at = before;
        break;
      }
      count += 1;
    }
    if (size > 0 && (count === 0 || count % size !== 0)) return false;
    draws ||= command === "m" ? count > 2 : command !== "z";
  }
  return draws;
}

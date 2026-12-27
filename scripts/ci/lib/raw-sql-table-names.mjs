// cinatra#7326. The table names that raw SQL in core declares, read by the written form of the statement.
import typescript from "typescript";
import { writtenText } from "./address-short-names.mjs";

const ts = typescript;

const PART = String.raw`(?:"(?:[^"]|"")+"|[^\s"'().,;]+)`;
const NAME = String.raw`(?:${PART}\.)*(${PART})`;
const CREATE = String.raw`\bcreate\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?${NAME}`;
// What stands behind the name of a new table, so a sentence about a table is no statement.
const DEFINITION = String.raw`(?:\s*\(|\s+(?:\$\{…\}|as\s+(?:select|with|table|values|execute)\b|as\s*\(|partition\s+of\b|on\s+commit\b))`;
const RENAME = String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+rename\s+to\s+(${PART})`;
const STATEMENT_RE = new RegExp(`${CREATE}(?=${DEFINITION})|${RENAME}`, "gi");

/** Each declared table of a file once, as `{ name, plain, line }`. `plain` leaves out a word that a
 *  substitution (`${…}`) touches, because its value can continue the word. */
export function rawSqlTables(source) {
  const tables = new Map();
  function visit(node) {
    const text = writtenText(node);
    for (const match of text?.matchAll(STATEMENT_RE) ?? []) {
      const written = match[1] ?? match[3];
      const name = written.startsWith('"') ? written.slice(1, -1).replaceAll('""', '"') : written;
      if (tables.has(name)) continue;
      const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const above = ts.isStringLiteral(node) ? 0 : text.slice(0, match.index).split("\n").length - 1;
      const plain = name.replace(/[\p{L}\p{N}]*\$\{…\}[\p{L}\p{N}]*/gu, "_");
      tables.set(name, { name, plain, line: start + above });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...tables.values()];
}

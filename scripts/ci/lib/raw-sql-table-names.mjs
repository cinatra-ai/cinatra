// cinatra#7326. The table names that raw SQL in core declares, read by the written form of the statement.
import typescript from "typescript";
import { writtenText } from "./address-short-names.mjs";

const ts = typescript;

export const PART = String.raw`(?:"(?:[^"]|"")+"|[^\s"'().,;]+)`;
export const NAME = String.raw`(?:${PART}\.)*(${PART})`;
export const CREATE = String.raw`\bcreate\s+(?:(?:global|local)\s+)?(?:(?:temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?${NAME}`;
// What stands behind the name of a new table, so a sentence about a table is no statement.
const DEFINITION = String.raw`(?:\s*\(|\s+(?:\$\{…\}|as\s+(?:select|with|table|values|execute)\b|as\s*\(|partition\s+of\b|on\s+commit\b))`;
const RENAME = String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+rename\s+to\s+(${PART})`;
const WHOLE_NAME_RE = new RegExp(`^${NAME}$`);
const STATEMENT_RE = new RegExp(`${CREATE}(?=${DEFINITION})|${RENAME}`, "dgi");

/** Each declared table of a file once, as `{ name, known, line }`. A substitution in a name counts with the
 *  text that `valueOf` gives for its expression, if it gives one; else it stays `${…}`. A schema goes, also
 *  one in such a text. `known` lists the pieces of the name between the unknown substitutions, each without
 *  the word that touches one, because its value can continue the word. `unread` holds the nodes to leave out. */
export function rawSqlTables(source, valueOf, unread) {
  const tables = new Map();
  function visit(node) {
    if (unread.has(node)) return;
    const text = writtenText(node);
    for (const match of text?.matchAll(STATEMENT_RE) ?? []) {
      let place = text.slice(0, (match.indices[1] ?? match.indices[3])[0]).split("${…}").length - 1;
      const filled = (match[1] ?? match[3]).replaceAll("${…}", (unknown) => {
        const expression = node.templateSpans?.[place++]?.expression;
        return (expression && valueOf(expression)) ?? unknown;
      });
      const last = filled.match(WHOLE_NAME_RE)?.[1] ?? filled;
      const name = last.startsWith('"') ? last.slice(1, -1).replaceAll('""', '"') : last;
      if (tables.has(name)) continue;
      const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const above = ts.isStringLiteral(node) ? 0 : text.slice(0, match.index).split("\n").length - 1;
      const known = name.split(/[\p{L}\p{N}]*\$\{…\}[\p{L}\p{N}]*/u);
      tables.set(name, { name, known, line: start + above });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...tables.values()];
}

// cinatra#7326. The columns and indexes that raw SQL in core names, read by the written form of the statement.
import typescript from "typescript";
import { CREATE, NAME, PART } from "./raw-sql-table-names.mjs";

const ts = typescript;

// A block comment of SQL can hold block comments, here up to three deep.
const BLOCK_COMMENT = [1, 2, 3].reduce((inner) => String.raw`\/\*(?:${inner}(?!\/\*|\*\/)[^])*\*\/` + "|", "");
// The strings, quoted names and comments of a statement, and each other character. A statement that stands in
// a string, as in `EXECUTE '…'`, writes each quote of its own strings twice.
const tokensOf = (string) => new RegExp(String.raw`${string}|"(?:[^"]|"")*"|--[^\n]*|${BLOCK_COMMENT}[^]`, "g");
const ESCAPED_STRING = String.raw`\b[eE]'(?:\\[^]|[^'\\]|'')*'`;
const PLAIN_STRING = String.raw`'(?:[^']|'')*'`;
const INNER_STRING = String.raw`'{2}(?:[^']|'{4})*?'{2}`;
const DOLLAR_STRING = String.raw`\$(\w*)\$[^]*?\$\1\$`;
const TOKEN_RE = tokensOf(`${ESCAPED_STRING}|${PLAIN_STRING}`);
const INNER_TOKEN_RE = tokensOf(INNER_STRING);
// A dollar string in a list is a value. Anywhere else it can be the body of a block that holds statements.
const LIST_TOKEN_RE = tokensOf(`${ESCAPED_STRING}|${PLAIN_STRING}|${DOLLAR_STRING}`);
const INNER_LIST_TOKEN_RE = tokensOf(`${INNER_STRING}|${DOLLAR_STRING}`);
const NEW_TABLE_RE = new RegExp(String.raw`${CREATE}\s*\(`, "gi");
const TABLE_CHANGE_RE = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s`, "gi");
const INDEX_RE = new RegExp(
  String.raw`\bcreate\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(${PART})\s+on\b` +
    String.raw`|\balter\s+index\s+(?:if\s+exists\s+)?${NAME}\s+rename\s+to\s+(${PART})`, "dgi");
// What starts a part of a table that is no column.
const NO_COLUMN = String.raw`(?!(?:constraint|primary|unique|check|foreign|exclude|like)\b)`;
// A column of a new table has a type behind its name.
const NEW_COLUMN_RE = new RegExp(String.raw`^\s*${NO_COLUMN}(${PART})(?:\s+|(?<="))\S`, "di");
const CHANGED_COLUMN_RE = new RegExp(
  String.raw`^\s*(?:add\s+(?:column\s+|${NO_COLUMN})(?:if\s+not\s+exists\s+)?(${PART})|rename\s+(?:column\s+)?${PART}\s+to\s+(${PART}))`, "di");

const bare = (name) => (name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name);

/** The text of a string or a template and the line each place of it stands in. A substitution counts with the
 *  text `valueOf` gives for its expression, else as `${…}`. */
function sqlText(node, source, valueOf) {
  const lineOf = (n) => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  const parts = [];
  if (ts.isStringLiteral(node)) parts.push({ text: node.text, line: lineOf(node), flat: true });
  else if (ts.isNoSubstitutionTemplateLiteral(node)) parts.push({ text: node.text, line: lineOf(node) });
  else if (ts.isTemplateExpression(node)) {
    parts.push({ text: node.head.text, line: lineOf(node) });
    for (const { expression, literal } of node.templateSpans) {
      parts.push({ text: valueOf(expression) ?? "${…}", line: lineOf(expression), flat: true }, { text: literal.text, line: lineOf(literal) });
    }
  }
  const lineAt = (place) => {
    let start = 0;
    for (const { text, line, flat } of parts) {
      if (place < start + text.length) return flat ? line : line + text.slice(0, place - start).split("\n").length - 1;
      start += text.length;
    }
    return parts[0].line;
  };
  return { text: parts.map((part) => part.text).join(""), lineAt };
}

const withoutComment = (token) => (/^(?:--|\/\*)/.test(token) ? token.replace(/[^\n]/g, " ") : token);

/** The text with a space for each character of an SQL comment, also of one in a statement that stands in a
 *  string. `reading` gives the end of the text a place stands in, and how its parts are told apart. */
function readable(text) {
  const strings = [];
  const code = text.replace(TOKEN_RE, (token, start) => {
    if (token.length === 1 || token[0] !== "'") return withoutComment(token);
    strings.push([start + 1, start + token.length - 1]);
    return `'${token.slice(1, -1).replace(INNER_TOKEN_RE, withoutComment)}'`;
  });
  const reading = (place) => {
    const string = strings.find(([start, end]) => start <= place && place < end);
    return string ? { end: string[1], tokens: INNER_LIST_TOKEN_RE } : { end: code.length, tokens: LIST_TOKEN_RE };
  };
  return { code, reading };
}

/** The parts between the commas of a list that starts at `start`, as `{ text, start }`. The list ends at its
 *  closing bracket, at a semicolon or at `end`. */
function listParts(code, start, { end, tokens }) {
  const parts = [];
  let from = start;
  let depth = 0;
  const close = (to) => parts.push({ text: code.slice(from, to), start: from });
  for (const match of code.slice(start, end).matchAll(tokens)) {
    const place = start + match.index;
    if (match[0] === "(") depth += 1;
    else if (match[0] === ")") depth -= 1;
    if (depth < 0 || match[0] === ";") {
      end = place;
      break;
    }
    if (match[0] === "," && depth === 0) {
      close(place);
      from = place + 1;
    }
  }
  close(end);
  return parts;
}

/** Each column and index a file names in raw SQL once, as `{ label, known, line }`. `known` is as in rawSqlTables. */
export function rawSqlColumnsAndIndexes(source, valueOf) {
  const found = new Map();
  const visit = (node) => {
    ts.forEachChild(node, visit);
    const { text, lineAt } = sqlText(node, source, valueOf);
    if (!/\b(?:table|index)\b/i.test(text)) return;
    const { code, reading } = readable(text);
    const add = (written, place, labelOf) => {
      const name = bare(written);
      const label = labelOf(name);
      if (!found.has(label)) found.set(label, { label, known: name.split(/[\p{L}\p{N}]*\$\{…\}[\p{L}\p{N}]*/u), line: lineAt(place) });
    };
    for (const [statement, column] of [[NEW_TABLE_RE, NEW_COLUMN_RE], [TABLE_CHANGE_RE, CHANGED_COLUMN_RE]]) {
      for (const match of code.matchAll(statement)) {
        for (const part of listParts(code, match.index + match[0].length, reading(match.index))) {
          const at = part.text.match(column);
          if (at) add(at[1] ?? at[2], part.start + (at.indices[1] ?? at.indices[2])[0], (name) => `column ${name} of ${bare(match[1])}`);
        }
      }
    }
    for (const match of code.matchAll(INDEX_RE)) {
      add(match[1] ?? match[3], (match.indices[1] ?? match.indices[3])[0], (name) => `index ${name}`);
    }
  };
  visit(source);
  return [...found.values()];
}

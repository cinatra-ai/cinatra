// cinatra#7326. The columns and indexes that raw SQL in core names, read by the written form of the statement.
import typescript from "typescript";
import { CREATE, NAME, PART } from "./raw-sql-table-names.mjs";

const ts = typescript;

// What SQL text is made of: a string with escapes, a plain string, a quoted name, a dollar string, a line
// comment, the start of a block comment, and each other character.
const TOKEN_RE = new RegExp([
  String.raw`(?<!\w)[eE]'(?:\\[^]|''|[^'\\])*'`, String.raw`'(?:''|[^'])*'`, String.raw`"(?:""|[^"])*"`,
  String.raw`(?<![\w$])\$(?<tag>(?:[A-Za-z_]\w*)?)\$[^]*?\$\k<tag>\$`, String.raw`--[^\n]*`, String.raw`\/\*`, "[^]",
].join("|"), "y");
const ESCAPES = { n: "\n", r: "\r", t: "\t" };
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

const blank = (text) => text.replace(/[^\n]/g, " ");

/** The place behind a block comment, which can hold block comments, or null when it does not end. */
function commentEnd(text, start) {
  let depth = 0;
  for (const match of text.slice(start).matchAll(/\/\*|\*\//g)) {
    depth += match[0] === "/*" ? 1 : -1;
    if (depth === 0) return start + match.index + 2;
  }
  return null;
}

/** The SQL of a text, and the SQL in each of its strings as a text of its own, as in `EXECUTE '…'` and
 *  `DO $$ … $$`. Each is `{ code, at }`: `code` has spaces for the comments and for what its strings hold, and
 *  `at` gives the place of each character in the whole text. */
function sqlTexts(text, at = Array.from({ length: text.length }, (_, place) => place)) {
  const inner = [];
  let code = "";
  while (code.length < text.length) {
    const start = code.length;
    TOKEN_RE.lastIndex = start;
    const [token] = TOKEN_RE.exec(text);
    const open = token.match(/^(?:[eE]?'|\$\w*\$)(?=[^])/)?.[0];
    if (token === "/*") code += blank(text.slice(start, commentEnd(text, start) ?? start + 1));
    else if (token.startsWith("--")) code += blank(token);
    else if (!open) code += token;
    else {
      const dollar = open.startsWith("$");
      const content = token.slice(open.length, token.length - (dollar ? open.length : 1));
      const units = [...content.matchAll(dollar ? /[^]/g : open === "'" ? /''|[^]/g : /\\[^]|''|[^]/g)];
      const plain = units.map(([unit]) => (unit.length === 1 ? unit : unit === "''" ? "'" : ESCAPES[unit[1]] ?? unit[1])).join("");
      inner.push(...sqlTexts(plain, units.map((unit) => at[start + open.length + unit.index])));
      code += open + blank(content) + token.slice(open.length + content.length);
    }
  }
  return [{ code, at }, ...inner];
}

/** The parts between the commas of a list that starts at `start`, as `{ text, start }`. The list ends at its
 *  closing bracket, at a semicolon or at the end of the text. */
function listParts(code, start) {
  const parts = [];
  let from = start;
  let depth = 0;
  let end = code.length;
  const close = (to) => parts.push({ text: code.slice(from, to), start: from });
  for (const match of code.slice(start).matchAll(/"(?:""|[^"])*"|[(),;]/g)) {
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

/** Each column and index a file names in raw SQL once, at its first line, as `{ label, known, line }`. `known`
 *  and `unread` are as in rawSqlTables. */
export function rawSqlColumnsAndIndexes(source, valueOf, unread) {
  const found = new Map();
  const add = (written, line, labelOf) => {
    const name = bare(written);
    const label = labelOf(name);
    if (found.get(label)?.line <= line) return;
    found.set(label, { label, known: name.split(/[\p{L}\p{N}]*\$\{…\}[\p{L}\p{N}]*/u), line });
  };
  const visit = (node) => {
    if (unread.has(node)) return;
    const { text, lineAt } = sqlText(node, source, valueOf);
    for (const { code, at } of /\b(?:table|index)\b/i.test(text) ? sqlTexts(text) : []) {
      for (const [statement, column] of [[NEW_TABLE_RE, NEW_COLUMN_RE], [TABLE_CHANGE_RE, CHANGED_COLUMN_RE]]) {
        for (const match of code.matchAll(statement)) {
          for (const part of listParts(code, match.index + match[0].length)) {
            const name = part.text.match(column);
            if (!name) continue;
            const place = part.start + (name.indices[1] ?? name.indices[2])[0];
            add(name[1] ?? name[2], lineAt(at[place]), (own) => `column ${own} of ${bare(match[1])}`);
          }
        }
      }
      for (const match of code.matchAll(INDEX_RE)) {
        add(match[1] ?? match[3], lineAt(at[(match.indices[1] ?? match.indices[3])[0]]), (own) => `index ${own}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found.values()];
}

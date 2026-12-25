/**
 * The tools core itself states as acting outward (cinatra#6473).
 *
 * Whether a tool acts outward is stated by the tool's own registration, with
 * `outward` (packages/sdk-extensions/src/mcp-connector-contract.ts). Core holds
 * no list of such names. The checks that ask "does this tool act outward?" read
 * core's statements here, from the source of core's registrations:
 *
 *   - an entry of a tool table (a variable whose name holds `TOOL_META`, an
 *     object literal keyed by the tool's name) whose value writes `outward`;
 *   - a call `<server>.registerTool("<name>", { ... })` whose configuration
 *     writes `outward` in place.
 *
 * Files read: `.ts` under `src/` and `packages/<package>/src/`; tests, fixtures,
 * generated files and `.d.ts` are not. The value is read as the host's reader
 * `readOutwardStatement` reads it (packages/mcp-server/src/capability-plan.ts):
 * the text "none" states that the tool does not act outward, `undefined` and
 * `null` state nothing, and every other value states that it acts outward.
 *
 * WHAT HOLDS THE READING. src/lib/__tests__/extension-tools-state-outward.test.ts
 * runs the host's own registration pass and compares: a core tool whose real
 * registration states that it acts outward and that is not read here, or the
 * other way round, fails there by name. So a registration written in a form this
 * reader does not know is found, not missed. The tools of extensions are not read
 * here: their statements are read from the booted registration.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

import { ScannerError } from "../../extensions/lib/conformance-rules.mjs";

const SKIPPED_FOLDERS = new Set(["__tests__", "__fixtures__", "__mocks__", "__stubs__", "__generated__", "generated", "tests", "fixtures", "node_modules", "dist", ".next"]);
const isRead = (name) => /\.ts$/.test(name) && !/\.(d|test|spec)\.ts$/.test(name);

function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n))) n = n.expression;
  return n;
}

const keyOf = (name) => (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) ? name.text : null);

/** Whether a configuration object writes that its tool acts outward. */
function statesOutward(config) {
  const object = unwrap(config);
  if (!object || !ts.isObjectLiteralExpression(object)) return false;
  let states = false;
  for (const p of object.properties) {
    if (keyOf(p.name) !== "outward") continue;
    if (!ts.isPropertyAssignment(p)) { states = true; continue; }
    const value = unwrap(p.initializer);
    const nothing = value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined");
    states = !nothing && !(ts.isStringLiteralLike(value) && value.text === "none");
  }
  return states;
}

/** The names of the tools that the registrations written in `text` state as acting outward. */
export function readCoreOutwardToolsFromText(text, file = "core.ts") {
  const names = new Set();
  if (!text.includes("outward") || !/TOOL_META|registerTool/.test(text)) return names;
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text.includes("TOOL_META") && n.initializer) {
      const table = unwrap(n.initializer);
      if (ts.isObjectLiteralExpression(table)) {
        for (const p of table.properties) {
          if (ts.isPropertyAssignment(p) && keyOf(p.name) !== null && statesOutward(p.initializer)) names.add(keyOf(p.name));
        }
      }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "registerTool") {
      const name = n.arguments[0] && unwrap(n.arguments[0]);
      if (name && ts.isStringLiteralLike(name) && statesOutward(n.arguments[1])) names.add(name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  return names;
}

function* sourceFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIPPED_FOLDERS.has(e.name)) yield* sourceFiles(join(dir, e.name));
    } else if (e.isFile() && isRead(e.name)) yield join(dir, e.name);
  }
}

/** The names of core's tools that act outward, in the tree at `root`. Throws a ScannerError when it finds none. */
export function readCoreOutwardTools(root) {
  const names = new Set();
  let packages = [];
  try {
    packages = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, "packages", e.name, "src"));
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  for (const dir of [join(root, "src"), ...packages]) {
    for (const file of sourceFiles(dir)) for (const name of readCoreOutwardToolsFromText(readFileSync(file, "utf8"), file)) names.add(name);
  }
  if (names.size === 0) throw new ScannerError("no registration of core states that its tool acts outward; refusing to pass vacuously");
  return names;
}

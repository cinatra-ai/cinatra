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
 * THREE ANSWERS. The reader says "outward" only for a value written out in place
 * (an object, a list, a text, a number, true or false). A value that only the
 * running code yields (`options.outward ?? "none"`, a name, a call, a spread that
 * writes the field) is "unresolved": it is named apart (`unresolvedLine`) and is
 * never counted as outward here.
 *
 * WHAT JUDGES THE REST. src/lib/__tests__/extension-tools-state-outward.test.ts
 * runs the host's own registration pass and hands the names of the core tools
 * that really state it to each check that reads this module, so an unresolved
 * registration, and one in a form this reader does not see, is judged by what it
 * yields. It also fails when a name read here as outward is not one there. The
 * tools of extensions are not read here: their statements are read from the
 * booted registration.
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

/** What a written value states: "outward", "not-outward" (says so, or says nothing) or "unresolved" (only the running code yields it). */
function readValue(expression) {
  const value = unwrap(expression);
  if (value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined")) return "not-outward";
  if (ts.isStringLiteralLike(value)) return value.text === "none" ? "not-outward" : "outward";
  const written = ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) || ts.isNumericLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword;
  return written ? "outward" : "unresolved";
}

/** What a configuration object states about acting outward; the last member that writes the field counts. */
function readConfig(config) {
  const object = config && unwrap(config);
  if (!object) return "not-outward";
  const mentions = (n) => /\boutward\b/.test(n.getText());
  if (!ts.isObjectLiteralExpression(object)) return mentions(object) ? "unresolved" : "not-outward";
  let states = "not-outward";
  for (const p of object.properties) {
    if (ts.isSpreadAssignment(p)) {
      if (states !== "not-outward" || mentions(p)) states = "unresolved";
    } else if (keyOf(p.name) === "outward") {
      states = ts.isPropertyAssignment(p) ? readValue(p.initializer) : "unresolved";
    }
  }
  return states;
}

/** `{ outward, unresolved }`: the tool names whose registration in `text` states that they act outward, and those whose value only the running code yields. */
export function readCoreOutwardToolsFromText(text, file = "core.ts") {
  const read = { outward: new Set(), unresolved: new Set() };
  if (!text.includes("outward") || !/TOOL_META|registerTool/.test(text)) return read;
  const add = (name, config) => {
    const states = readConfig(config);
    if (states !== "not-outward") read[states].add(name);
  };
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text.includes("TOOL_META") && n.initializer) {
      const table = unwrap(n.initializer);
      if (ts.isObjectLiteralExpression(table)) {
        for (const p of table.properties) {
          if (ts.isPropertyAssignment(p) && keyOf(p.name) !== null) add(keyOf(p.name), p.initializer);
        }
      }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "registerTool") {
      const name = n.arguments[0] && unwrap(n.arguments[0]);
      if (name && ts.isStringLiteralLike(name)) add(name.text, n.arguments[1]);
    }
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  return read;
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

/**
 * `{ outward, unresolved }` over core's registrations in the tree at `root`. Throws a ScannerError when no registration
 * writes the statement at all.
 */
export function readCoreOutwardTools(root) {
  const read = { outward: new Set(), unresolved: new Set() };
  let packages = [];
  try {
    packages = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, "packages", e.name, "src"));
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  for (const dir of [join(root, "src"), ...packages]) {
    for (const file of sourceFiles(dir)) {
      const found = readCoreOutwardToolsFromText(readFileSync(file, "utf8"), file);
      for (const name of found.outward) read.outward.add(name);
      for (const name of found.unresolved) read.unresolved.add(name);
    }
  }
  if (read.outward.size + read.unresolved.size === 0) throw new ScannerError("no registration of core states that its tool acts outward; refusing to pass vacuously");
  return read;
}

/** The note a check prints for the tools it did not judge from the source, as an array of zero or one line. */
export function unresolvedLine(tag, unresolved) {
  if (!unresolved?.size) return [];
  return [`${tag} not judged from the source (the registration writes \`outward\` with a value only the running code yields; src/lib/__tests__/extension-tools-state-outward.test.ts judges it by the host's registration pass): ${[...unresolved].sort().join(", ")}`];
}

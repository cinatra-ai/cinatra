// Whether the start file of a package exports `register` (cinatra#7704). An installation imports
// the file and refuses the package when it finds no server entry in it (`normalizeServerModule`,
// packages/sdk-extensions/src/register.ts). The check runs nothing: it reads the export statements
// as text, and answers false only where they are certain.
//
// Read: a start file that Node loads as an ES module (`.mjs`, or `.js` in a package with
// "type": "module" and no package.json between the root and the file), its export statements, and
// the files of the package that it takes everything of (`export * from "./part.mjs"`). Not judged:
// a CommonJS file, `export *` from a library or from a file that is not there, and a default export
// that is anything but a function, a class, a text, a number, a list or an object with written keys.
// What the exported value is (a function or not) is not read.

const NAMES = ["register", "server"];

const isModule = (path, pkg, files) =>
  path.endsWith(".mjs") || (path.endsWith(".js") && pkg.type === "module" && path.split("/").slice(0, -1).every((_, at, folders) => !files.has(`${folders.slice(0, at + 1).join("/")}/package.json`)));

/** The names that a declaration binds: its name, or each name of a pattern. */
const boundNames = (ts, name) => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : boundNames(ts, element.name))));

/** The relative file that a specifier names, as a path of the package; null for a library or a path that leaves it. */
function relativeFile(from, specifier) {
  if (!/^\.\.?\//.test(specifier)) return null;
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

/**
 * What a module exports, as far as its text says: `names`, the default export (`fallback`: undefined
 * without one, null for one that is no object, else the expression or "unknown"), and `unknown` where
 * it can export more than the text names.
 */
function exportsOf(ts, path, pkg, files, seen) {
  const found = { names: new Set(), fallback: undefined, unknown: false };
  if (!files.has(path) || !isModule(path, pkg, files)) return { ...found, unknown: true };
  if (seen.has(path)) return found;
  seen.add(path);
  const source = ts.createSourceFile(path, new TextDecoder().decode(files.get(path)), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (source.parseDiagnostics?.length) return { ...found, unknown: true };
  const has = (statement, kind) => (ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined)?.some((modifier) => modifier.kind === kind) === true;
  const add = (name) => {
    if (name === "default") found.fallback = "unknown";
    else found.names.add(name);
  };
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) for (const element of clause.elements) add(element.name.text);
      else if (clause) add(clause.name.text);
      else {
        const target = relativeFile(path, statement.moduleSpecifier?.text ?? "");
        const taken = target === null ? { names: new Set(), unknown: true } : exportsOf(ts, target, pkg, files, seen);
        for (const name of taken.names) found.names.add(name);
        found.unknown ||= taken.unknown;
      }
    } else if (ts.isExportAssignment(statement)) {
      found.fallback = statement.isExportEquals ? "unknown" : statement.expression;
    } else if (has(statement, ts.SyntaxKind.ExportKeyword)) {
      if (has(statement, ts.SyntaxKind.DefaultKeyword)) found.fallback = null;
      else if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) for (const name of boundNames(ts, declaration.name)) add(name);
      else if (statement.name) add(statement.name.text);
    }
  }
  return found;
}

/** Whether a default export can bring a server entry: true, false, or null where the text does not say. */
function defaultBrings(ts, expression) {
  if (expression === undefined || expression === null) return false;
  if (expression === "unknown") return null;
  if (ts.isParenthesizedExpression(expression)) return defaultBrings(ts, expression.expression);
  if (ts.isObjectLiteralExpression(expression)) {
    let open = false;
    for (const property of expression.properties) {
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ? property.name.text : null;
      if (NAMES.includes(name)) return true;
      if (name === null && !(property.name && ts.isNumericLiteral(property.name))) open = true;
    }
    return open ? null : false;
  }
  const noObject = [ts.isArrowFunction, ts.isFunctionExpression, ts.isClassExpression, ts.isStringLiteralLike, ts.isNumericLiteral, ts.isArrayLiteralExpression];
  return noObject.some((is) => is(expression)) ? false : null;
}

/**
 * Whether the start file at `path` can bring a server entry. `files` maps each path of the package
 * to its bytes, `ts` is the TypeScript parser. False only where the exports are certain.
 */
export function startFileCanRegister(ts, path, pkg, files) {
  const { names, fallback, unknown } = exportsOf(ts, path, pkg, files, new Set());
  if (NAMES.some((name) => names.has(name))) return true;
  return defaultBrings(ts, fallback) !== false || unknown;
}

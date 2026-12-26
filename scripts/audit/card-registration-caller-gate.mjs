/**
 * cinatra#7512. Read exported register[A-Z] functions and function-valued
 * declarations in src/lib/{lifecycle,artifacts} and packages/agents/src.
 * Count static value references outside the declaration in src and
 * packages/<package>/src (TS/TSX, excluding declarations, tests and fixtures).
 * Follow TypeScript bindings, including literal dynamic imports. Imports,
 * re-exports and types alone do not count. Does not prove runtime execution.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { compareFloorWithBase, newKeys, readFileAtBase } from "./lib/floor-base-guard.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const GATE = "card-registration-caller";
export const GATE_REL = `scripts/audit/${GATE}-gate.mjs`;
export const RECORDED_REL = `scripts/audit/${GATE}-gate.recorded.json`;
const registration = /^register[A-Z]/;
const key = ({ file, name }) => `${file} :: ${name}`;

function productProgram(root) {
  const files = ts.sys.readDirectory(root, [".ts", ".tsx"],
    ["**/node_modules", "**/__tests__", "**/tests", "**/test", "**/e2e", "**/__fixtures__", "**/fixtures",
      "**/*.test.*", "**/*.spec.*", "**/*.d.ts"], ["src/**/*", "packages/*/src/**/*"]);
  const config = join(root, "tsconfig.json");
  const paths = ts.sys.fileExists(config) ? ts.readConfigFile(config, ts.sys.readFile).config.compilerOptions?.paths : {};
  const options = {
    baseUrl: root, paths: { "@/*": ["src/*"], ...paths },
    moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
    jsx: ts.JsxEmit.Preserve, types: [], lib: ["lib.es5.d.ts"],
  };
  // Bind the product tree without loading third-party declarations or checking diagnostics.
  const host = ts.createCompilerHost(options, true);
  const product = new Set(files);
  host.fileExists = (path) => product.has(path);
  const program = ts.createProgram(files, options, host);
  return { checker: program.getTypeChecker(), sources: files.map((file) => program.getSourceFile(file)) };
}

function isFunction(decl) {
  if (ts.isFunctionDeclaration(decl)) return !!decl.body;
  if (!ts.isVariableDeclaration(decl) || !decl.initializer) return false;
  const value = ts.skipOuterExpressions(decl.initializer);
  return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
}

export function scan(root = REPO_ROOT) {
  const { checker, sources } = productProgram(root);
  const unused = new Map();
  const names = new Set();
  function target(symbol) {
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return symbol;
    if (!checker.getTypeOnlyAliasDeclaration(symbol)) return checker.getAliasedSymbol(symbol);
  }

  for (const source of sources) {
    const file = relative(root, source.fileName).split(sep).join("/");
    if (!/^(src\/lib\/(lifecycle|artifacts)|packages\/agents\/src)\//.test(file)) continue;
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = target(exported);
      const decl = symbol?.valueDeclaration;
      if (!decl || decl.getSourceFile() !== source || !isFunction(decl)) continue;
      const local = decl.name?.text;
      const name = registration.test(local) ? local : exported.name;
      if (!registration.test(name)) continue;
      unused.set(decl, key({ file, name }));
      names.add(name);
      names.add(exported.name);
    }
  }

  function mark(symbol, node) {
    const decl = target(symbol)?.valueDeclaration;
    if (!unused.has(decl)) return;
    if (node.getSourceFile() === decl.getSourceFile() && decl.pos <= node.pos && node.end <= decl.end) return;
    unused.delete(decl);
  }

  // Barrel aliases can be referenced anywhere. Import aliases are local to one file.
  for (const source of sources) {
    for (const stmt of source.statements) {
      if (!ts.isExportDeclaration(stmt)) continue;
      for (const item of stmt.exportClause?.elements ?? []) if (item.propertyName) names.add(item.name.text);
    }
  }
  const aliases = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isTypeNode(node)) return;
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const prop = node.propertyName ?? node.name;
      const owner = node.parent.parent;
      if (names.has(prop.text) && ts.isVariableDeclaration(owner) && owner.initializer) {
        mark(checker.getTypeAtLocation(owner.initializer).getProperty(prop.text), node);
      }
    } else if (ts.isIdentifier(node) && (names.has(node.text) || aliases.has(node.text))) {
      const parent = node.parent;
      if (ts.isShorthandPropertyAssignment(parent)) mark(checker.getShorthandAssignmentValueSymbol(parent), node);
      else mark(checker.getSymbolAtLocation(node), node);
    }
    ts.forEachChild(node, visit);
  }
  for (const source of sources) {
    aliases.clear();
    for (const stmt of source.statements) {
      if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
      const { name, namedBindings } = stmt.importClause;
      if (name) aliases.add(name.text);
      for (const item of namedBindings?.elements ?? []) if (item.propertyName) aliases.add(item.name.text);
    }
    visit(source);
  }
  return [...unused.values()].sort();
}

function parse(text) {
  const { registrations } = JSON.parse(text);
  if (!Array.isArray(registrations) || registrations.some((r) =>
    !r?.file || typeof r.file !== "string" || typeof r.name !== "string" || !registration.test(r.name) || r.issue !== "cinatra#7512")) {
    throw new Error(`Invalid registrations in ${RECORDED_REL}`);
  }
  const keys = registrations.map(key);
  if (new Set(keys).size !== keys.length) throw new Error(`Duplicate registration in ${RECORDED_REL}`);
  return keys;
}

export function runCheck({ repoRoot = REPO_ROOT, env = process.env, recorded } = {}) {
  const lines = [];
  try {
    const listed = parse(recorded ?? readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
    const guard = compareFloorWithBase({
      gate: GATE, envVar: "CARD_REGISTRATION_CALLER_BASE", floorPath: RECORDED_REL,
      headFloor: listed, parse, grown: newKeys, repoRoot, env,
    });
    const introduced = guard.status === "unreadable" && guard.ref && [GATE_REL, RECORDED_REL].every((path) => {
      const read = readFileAtBase(repoRoot, guard.ref, path);
      return !read.ok && read.reason.includes("is not on the base");
    });
    if (introduced) lines.push(`[${GATE}] Gate and list absent on ${guard.ref}, initial list.`);
    else lines.push(...guard.lines);
    const unused = scan(repoRoot);
    const added = newKeys(listed, unused);
    const stale = newKeys(unused, listed);
    for (const item of added) lines.push(`[${GATE}] FAIL — no product caller for ${item}. Wire it or remove it.`);
    for (const item of stale) lines.push(`[${GATE}] FAIL — stale entry for ${item}. Remove it from ${RECORDED_REL}.`);
    const ok = (guard.ok || !!introduced) && !added.length && !stale.length;
    lines.push(`[${GATE}] ${ok ? "OK" : "FAILED"} — ${unused.length} unused, ${listed.length} recorded (cinatra#7512).`);
    return { ok, lines, unused };
  } catch (error) {
    return { ok: false, lines: [...lines, `[${GATE}] FAIL — ${error.message}`] };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = runCheck();
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  process.exitCode = result.ok ? 0 : 1;
}

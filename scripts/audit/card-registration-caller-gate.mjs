/**
 * cinatra#7512. Check exported register[A-Z] values in src/lib/{lifecycle,artifacts}
 * and packages/agents/src. For speed, limit the tsconfig program to product
 * TypeScript in src and packages/<package>/src, excluding tests and fixtures.
 * .cts files that the repository tsconfig does not include are not scanned.
 * Count calls, values passed to calls and object properties (the module descriptor
 * form), without proving that they run; a property nobody reads still counts.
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

function productService(root) {
  const path = join(root, "tsconfig.json");
  const config = ts.sys.fileExists(path) ? ts.readConfigFile(path, ts.sys.readFile).config : {};
  const { fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const files = fileNames.filter((file) => {
    const rel = relative(root, file).split(sep).join("/");
    return /^(src|packages\/[^/]+\/src)\/.*\.(tsx?|[mc]ts)$/.test(rel)
      && !/(^|\/)(node_modules|__tests__|tests?|e2e|__fixtures__|fixtures)\//.test(rel)
      && !/\.(test|spec)\.|\.d\.[mc]?ts$/.test(rel);
  });
  const allowed = new Set(files);
  const libDir = dirname(ts.getDefaultLibFilePath(options));
  const fileExists = (file) => allowed.has(file) || (dirname(file) === libDir && ts.sys.fileExists(file));
  const readFile = (file) => fileExists(file) ? ts.sys.readFile(file) : undefined;
  return ts.createLanguageService({
    getCompilationSettings: () => ({ ...options, types: [] }),
    getCurrentDirectory: () => root,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => files,
    getProjectVersion: () => "1",
    getScriptVersion: () => "1",
    fileExists,
    readFile,
    getScriptSnapshot(file) {
      const text = readFile(file);
      if (text !== undefined) return ts.ScriptSnapshot.fromString(text);
    },
  });
}

const logical = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);

function reachesCall(token, names) {
  for (let value = token; value.parent; value = value.parent) {
    const parent = value.parent;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      return parent.expression === value || parent.arguments?.includes(value);
    }
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)
      || ((ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) && parent.expression === value)
      || (ts.isPropertyAccessExpression(parent) && (parent.name === value || ["call", "apply", "bind"].includes(parent.name.text)))
      || (ts.isConditionalExpression(parent) && parent.condition !== value)
      || (ts.isBinaryExpression(parent) && logical.has(parent.operatorToken.kind))
      || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) continue;

    // The product's module descriptor, `{ registerCapabilities: registerX }`: its reader calls the property.
    if ((ts.isPropertyAssignment(parent) && parent.initializer === value) || ts.isShorthandPropertyAssignment(parent)) return true;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent))
      && (parent.initializer === value || (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)))
      && ts.isIdentifier(parent.name)) {
      names.add(parent.name);
    }
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === value) {
      names.add(ts.isPropertyAccessExpression(parent.left) ? parent.left.name : parent.left);
    }
    return false;
  }
  return false;
}

function hasUse(service, program, symbol) {
  // Set iteration also visits each local binding added during the search once.
  const names = new Set([symbol.valueDeclaration.name]);
  for (const name of names) {
    const groups = service.findReferences(name.getSourceFile().fileName, name.getStart()) ?? [];
    for (const { references } of groups) {
      for (const { fileName, textSpan } of references) {
        const source = program.getSourceFile(fileName);
        const pos = textSpan.start;
        if (symbol.declarations.some((d) => d.getSourceFile() === source && d.pos <= pos && pos < d.end)) continue;
        const token = ts.getTokenAtPosition(source, pos);
        if (token !== name && reachesCall(token, names)) return true;
      }
    }
  }
  return false;
}

export function scan(root = REPO_ROOT) {
  const service = productService(root);
  const program = service.getProgram();
  const checker = program.getTypeChecker();
  const unused = new Map();
  for (const source of program.getSourceFiles()) {
    const file = relative(root, source.fileName).split(sep).join("/");
    if (!/^(src\/lib\/(lifecycle|artifacts)|packages\/agents\/src)\//.test(file)) continue;
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const exported of checker.getExportsOfModule(module)) {
      let symbol = exported;
      if (exported.flags & ts.SymbolFlags.Alias) {
        if (checker.getTypeOnlyAliasDeclaration(exported)) continue;
        symbol = checker.getAliasedSymbol(exported);
      }
      const decl = symbol.valueDeclaration;
      if (!decl?.name || decl.getSourceFile() !== source) continue;
      const name = registration.test(decl.name.text) ? decl.name.text : exported.name;
      if (registration.test(name) && !hasUse(service, program, symbol)) unused.set(decl, key({ file, name }));
    }
  }
  service.dispose();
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

#!/usr/bin/env node
// See capability-lookup-gate.md for scope and limits.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  DECLARATION_FILE_RE, FIXTURE_OR_TEST_HELPER_MODULE_RE, FIXTURE_PATHS, PRODUCT_ROOTS,
  SKIP_DIRS, isProductFile, walkProductFiles,
} from "../ci/core-extension-border-gate.mjs";
import { packCheckout, packFiles, pinnedPacks } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readBaseFloor } from "./lib/floor-base-guard.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SDK = "packages/sdk-extensions/";
const LIST = "scripts/audit/capability-lookup-gate.recorded.json";
const GATE = "scripts/audit/capability-lookup-gate.mjs";
const STAGE = 1;
const excluded = new Set([...SKIP_DIRS, "test", "testing", "fixtures", "mocks", "test-support", "e2e"]);
// Where the product declares its lookups. Their names are read, never listed here.
const REGISTRY = "src/lib/extension-capabilities-registry.ts";
const PORT = `${SDK}src/host-context.ts`;
const PORT_TYPE = "HostCapabilitiesPort";
const read = (root, file) => readFileSync(join(root, file), "utf8");

function product(file) {
  const parts = file.split("/");
  return isProductFile(parts.pop()) && !parts.some((part) => excluded.has(part))
    && ![...FIXTURE_PATHS].some((path) => file.startsWith(`${path}/`))
    && !DECLARATION_FILE_RE.test(file) && !FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file);
}

function parse(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const error = source.parseDiagnostics[0];
  if (error) throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
  return source;
}

function unwrap(node) {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

export function declarations(sources) {
  const constants = new Map();
  for (const [file, text] of sources) {
    for (const statement of parse(file, text).statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const decl of statement.declarationList.declarations) {
        const name = decl.name.getText();
        if (!name.includes("CAPABILIT") || name.endsWith("_VERSION")) continue;
        const value = unwrap(decl.initializer);
        // This array enumerates feature keys in a provider declaration.
        if (name === "LLM_CAPABILITIES" && value && ts.isArrayLiteralExpression(value)) continue;
        const invalid = () => { throw new Error(`${file}: cannot read capability declaration ${name}`); };
        const add = (key, literal) => {
          if (!literal || !ts.isStringLiteralLike(literal) || !literal.text.trim() || constants.has(key)) invalid();
          constants.set(key, literal.text);
        };
        if (!ts.isIdentifier(decl.name)) invalid();
        if (value && ts.isObjectLiteralExpression(value)) {
          for (const prop of value.properties) {
            if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) invalid();
            add(`${name}.${prop.name.text}`, unwrap(prop.initializer));
          }
        } else add(name, value);
      }
    }
  }
  if (!constants.size) throw new Error("No SDK capability ids found");
  return constants;
}

/** The `resolve*` functions the registry exports and the `resolve*` members of the capability port. */
export function lookupNames(registry, port) {
  const exported = parse(REGISTRY, registry).statements.filter((node) => ts.isFunctionDeclaration(node) &&
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
  const type = parse(PORT, port).statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === PORT_TYPE);
  const members = type && ts.isTypeLiteralNode(type.type) ? [...type.type.members] : [];
  const names = (nodes) => nodes.map((node) => node.name?.text).filter((name) => name?.startsWith("resolve"));
  const [own, ported] = [names(exported), names(members)];
  if (!own.length) throw new Error(`No lookup function found in ${REGISTRY}`);
  if (!ported.length) throw new Error(`No lookup member found in ${PORT_TYPE} of ${PORT}`);
  return new Set([...own, ...ported]);
}

/** The ids a source looks up. A mention counts only as the first argument of a lookup, or of a passing function. */
export function lookups(source, constants, names) {
  const ids = new Set(constants.values());
  const imported = new Map();
  const namespaces = new Set();
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else for (const spec of bindings.elements) imported.set(spec.name.text, (spec.propertyName ?? spec.name).text);
  }
  const member = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (!ts.isElementAccessExpression(node)) return undefined;
    const key = unwrap(node.argumentExpression);
    return ts.isStringLiteralLike(key) ? key.text : undefined;
  };
  // The imported name a node writes: a named import, or a member of a namespace import.
  const importedName = (node) => {
    if (ts.isIdentifier(node)) return imported.get(node.text);
    const name = member(node);
    const owner = name === undefined ? undefined : unwrap(node.expression);
    return owner && ts.isIdentifier(owner) && namespaces.has(owner.text) ? name : undefined;
  };
  const id = (argument) => {
    const node = unwrap(argument);
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node)) return ids.has(node.text) ? node.text : undefined;
    const whole = constants.get(importedName(node));
    if (whole) return whole;
    const name = member(node);
    return name === undefined ? undefined : constants.get(`${importedName(unwrap(node.expression))}.${name}`);
  };
  const isLookup = (call) => {
    const callee = unwrap(call.expression);
    return names.has(ts.isIdentifier(callee) ? imported.get(callee.text) : member(callee));
  };
  const calls = [];
  const collect = (node) => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, collect);
  };
  collect(source);

  // A function of this file that hands its own parameter, unchanged, straight to a lookup.
  const passing = [];
  for (const call of calls.filter(isLookup)) {
    const argument = call.arguments[0] && unwrap(call.arguments[0]);
    if (!argument || !ts.isIdentifier(argument)) continue;
    const position = (fn) => fn.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === argument.text);
    let fn = call.parent;
    while (fn && !(ts.isFunctionLike(fn) && position(fn) >= 0)) fn = fn.parent;
    if (!fn || changed(fn, argument.text)) continue;
    const declaration = ts.isFunctionDeclaration(fn) ? fn
      : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent : undefined;
    if (!declaration?.name) continue;
    const scope = ts.isFunctionDeclaration(declaration) ? declaration.parent : declaration.parent.parent.parent;
    passing.push({ name: declaration.name.text, index: position(fn), scope });
  }
  const within = (node, scope) => node === scope || (Boolean(node.parent) && within(node.parent, scope));

  const found = new Set();
  for (const call of calls) {
    if (isLookup(call)) found.add(id(call.arguments[0]));
    const callee = unwrap(call.expression);
    if (!ts.isIdentifier(callee)) continue;
    for (const fn of passing) {
      if (fn.name === callee.text && within(call, fn.scope)) found.add(id(call.arguments[fn.index]));
    }
  }
  found.delete(undefined);
  return found;
}

/** The function assigns the name anew, or declares it a second time. */
function changed(fn, name) {
  const is = (node) => Boolean(node) && ts.isIdentifier(node) && node.text === name;
  const visit = (node) =>
    (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && is(node.left)) ||
    (ts.isVariableDeclaration(node) && is(node.name)) ||
    Boolean(ts.forEachChild(node, visit));
  return Boolean(fn.body && visit(fn.body));
}

// One batch per pack. Git reports blob lengths in bytes.
function* packSources(root, name, sha) {
  const { dir, rel } = packCheckout(root, name, sha);
  const files = packFiles(dir, sha, rel).filter((f) => !f.link && product(f.rel));
  if (!files.length) return;
  const data = execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "--batch", "-z"], {
    input: files.map((f) => `${sha}:${f.rel}\0`).join(""), maxBuffer: 64 << 20,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" },
  });
  let offset = 0;
  for (const file of files) {
    const start = data.indexOf(10, offset) + 1;
    const header = /^\w+ blob (\d+)$/.exec(data.toString("utf8", offset, start - 1));
    if (!header) throw new Error(`Cannot read ${name} at ${sha}:${file.rel}`);
    offset = start + Number(header[1]) + 1;
    yield [`${rel}/${file.rel}`, data.toString("utf8", start, offset - 1)];
  }
}

function scan(root) {
  // Without the repository root the walk keeps core's generated folders: they are product code.
  const files = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir)))
    .map((path) => relative(root, path).split(sep).join("/")).filter(product);
  const constants = declarations(files.filter((file) => file.startsWith(SDK + "src/")).map((file) => [file, read(root, file)]));
  const ids = new Set(constants.values());
  const names = lookupNames(read(root, REGISTRY), read(root, PORT));
  const used = new Set();
  const collect = (file, text) => {
    for (const id of lookups(parse(file, text), constants, names)) used.add(id);
  };
  for (const file of files) if (!file.startsWith(SDK)) collect(file, read(root, file));
  const required = new Set(JSON.parse(read(root, "cinatra-required-extensions.lock.json")).packages.map((p) => p.packageName));
  const notRead = [];
  for (const { name, sha } of pinnedPacks(root)) {
    if (!required.has(name) && !existsSync(join(root, "extensions", name.slice(1)))) {
      notRead.push(name);
      continue;
    }
    for (const [file, text] of packSources(root, name, sha)) collect(file, text);
  }
  return { ids, used, notRead };
}

function recorded(text, base = false) {
  const { stage, entries } = JSON.parse(text);
  if (base && Number.isSafeInteger(stage) && stage >= 0 && stage < STAGE) return { stage };
  if (stage !== STAGE || !Array.isArray(entries)) throw new Error(`${LIST} needs stage ${STAGE} and entries`);
  const ids = new Set();
  for (const { id, issue, reason } of entries) {
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error(`Invalid or duplicate id: ${id}`);
    if (typeof issue !== "string" || !/^cinatra#\d+$/.test(issue)) throw new Error(`${id} needs an issue (cinatra#<digits>)`);
    if (!base && (typeof reason !== "string" || !reason.trim())) throw new Error(`${id} needs a reason`);
    ids.add(id);
  }
  return { stage, ids };
}

export function runCheck({ repoRoot = ROOT, env = process.env } = {}) {
  const lines = [];
  try {
    const head = recorded(read(repoRoot, LIST));
    const guard = compareFloorWithBase({
      gate: "capability-lookup", envVar: "CAPABILITY_LOOKUP_BASE", repoRoot, env,
      floorPath: LIST, headFloor: head, parse: (text) => recorded(text, true),
      grown: (base) => base.stage === STAGE ? [...head.ids].filter((id) => !base.ids.has(id)) : [],
    });
    const first = guard.status === "unreadable" && guard.ref &&
      [GATE, LIST].every((file) => readBaseFloor(repoRoot, guard.ref, file, "object").absent === true);
    lines.push(...(first ? ["Introducing the capability lookup gate and list"] : guard.lines));

    const { ids, used, notRead } = scan(repoRoot);
    if (notRead.length) lines.push(`Lookup coverage incomplete. Development packs not read: ${notRead.join(", ")}`);
    const problems = [];
    for (const id of head.ids) {
      if (!ids.has(id) || used.has(id)) problems.push(`Remove ${id} from ${LIST} (${ids.has(id) ? "lookup found" : "absent from SDK"})`);
    }
    if (!notRead.length) {
      for (const id of ids) if (!used.has(id) && !head.ids.has(id)) problems.push(`No lookup for ${id}`);
    }
    lines.push(...problems, `${ids.size} SDK ids, ${used.size} with lookups, ${head.ids.size} recorded`);
    return { ok: Boolean(first || guard.ok) && !problems.length, lines, notRead };
  } catch (error) {
    return { ok: false, lines: [...lines, error.message] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ok, lines } = runCheck();
  for (const line of lines) (ok ? console.log : console.error)(line.startsWith("[") ? line : `[capability-lookup] ${line}`);
  process.exitCode = ok ? 0 : 1;
}

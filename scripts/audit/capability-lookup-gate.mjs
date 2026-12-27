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
const registrations = new Set(["registerProvider", "registerCapabilityProvider"]);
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

export function lookups(source, constants, ids = new Set(constants.values())) {
  const found = new Set();
  const aliases = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.propertyName) aliases.set(spec.name.text, spec.propertyName.text);
      }
    }
  }
  const original = (name) => aliases.get(name) ?? name;
  // The member a node names as written: `a.b`, or `a["b"]` with a text in the brackets.
  const member = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (!ts.isElementAccessExpression(node)) return undefined;
    const key = unwrap(node.argumentExpression);
    return ts.isStringLiteralLike(key) ? key.text : undefined;
  };
  // The text that names a module is not a lookup.
  const namesModule = (node) => {
    const parent = node.parent;
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
    if (ts.isExternalModuleReference(parent)) return true;
    if (ts.isModuleDeclaration(parent)) return parent.name === node;
    return ts.isCallExpression(parent) && parent.arguments[0] === node &&
      (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(parent.expression) && parent.expression.text === "require"));
  };
  const reference = (node) => ts.isStringLiteralLike(node) || ts.isIdentifier(node) ||
    ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const registered = (node) => {
    let value = node;
    while (value.parent && unwrap(value.parent) === unwrap(value)) value = value.parent;
    const call = value.parent;
    if (!call || !ts.isCallExpression(call) || call.arguments[0] !== value) return false;
    const callee = unwrap(call.expression);
    // `register` counts as the host's own helper only when it is called by its bare name.
    if (ts.isIdentifier(callee)) return registrations.has(original(callee.text)) || original(callee.text) === "register";
    return registrations.has(member(callee));
  };
  function visit(node) {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
      ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) return;
    if (ts.isExportAssignment(node) && reference(unwrap(node.expression))) return;
    if (reference(node) && registered(node)) return;
    if (ts.isStringLiteralLike(node) && namesModule(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (ts.isIdentifier(init) && original(init.text).includes("CAPABILIT")) {
        aliases.set(node.name.text, original(init.text));
      }
    }
    if (ts.isStringLiteralLike(node) && ids.has(node.text)) found.add(node.text);
    if (ts.isIdentifier(node)) {
      const key = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
        ? node.text : original(node.text);
      if (constants.has(key)) found.add(constants.get(key));
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const owner = unwrap(node.expression);
      const object = ts.isIdentifier(owner) ? original(owner.text) : member(owner);
      const id = constants.get(`${object}.${member(node)}`);
      if (id) found.add(id);
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(source, visit);
  return found;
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
  const used = new Set();
  const collect = (file, text) => {
    for (const id of lookups(parse(file, text), constants, ids)) used.add(id);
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
  for (const { id, issue } of entries) {
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error(`Invalid or duplicate id: ${id}`);
    if (typeof issue !== "string" || !/^cinatra#\d+$/.test(issue)) throw new Error(`${id} needs an issue (cinatra#<digits>)`);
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

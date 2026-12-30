#!/usr/bin/env node
/**
 * Core talks to the marketplace only through a recorded list of names
 * (cinatra#7998). What it reads, what it refuses, what it does not read and what
 * to do when it fails: scripts/audit/marketplace-service-names-gate.md.
 *
 * It runs in the root vitest suite through its test of record
 * (scripts/audit/__tests__/marketplace-service-names-gate.test.mjs) and on its
 * own: `node scripts/audit/marketplace-service-names-gate.mjs`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { PRODUCT_ROOTS, routeEntryFiles, walkProductFiles } from "../ci/core-extension-border-gate.mjs";
import { coreProduct } from "./capability-lookup-gate.mjs";
import { compareFloorWithBase, introducesList, isPermitReason } from "./lib/floor-base-guard.mjs";

const GATE = "marketplace-service-names";
const GATE_REL = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED_REL = "scripts/audit/marketplace-service-names-gate.recorded.json";
const CLIENT_DIR = "packages/marketplace-mcp-client/";
const INTERFACE_REL = "packages/marketplace-mcp-client/src/client.ts";
const CALLS_REL = "packages/marketplace-mcp-client/src/http-client.ts";
const TYPES_REL = "packages/marketplace-mcp-client/src/types.ts";
const MANIFEST_REL = "packages/marketplace-mcp-client/package.json";
const INTERFACE = "MarketplaceMcpClient";
const SENDER = "callMarketplaceTool";
const TAG = `[${GATE}]`;
const WHAT_TO_DO =
  "Prices, products and the approval of an extension belong on the marketplace; core submits an extension and shows the state, the date and a link. " +
  "See scripts/audit/marketplace-service-names-gate.md";

/** Never part of what a call calls: a type, and an inner call, constructor or function, whose own calls are read for themselves. */
const isApart = (n) => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isFunctionLike(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n));
/** Members of a function that call it. */
const CALLS_IT = new Set(["call", "apply", "bind"]);
const memberName = (n) => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined);
/** Whether a call calls the sender: its name stands in the called expression, in any shape. Of a member access only the name counts, and what stands before `.call`, `.apply` or `.bind`. */
const isCalled = (n) => {
  if (ts.isIdentifier(n)) return n.text === SENDER;
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return memberName(n) === SENDER || (CALLS_IT.has(memberName(n)) && isCalled(n.expression));
  return !isApart(n) && Boolean(ts.forEachChild(n, isCalled));
};

/** The names written in the three places, and what cannot be read as a name. */
function readNames(repoRoot) {
  const members = new Set();
  const services = new Set();
  const fields = new Map(); // by function
  const refused = new Set(); // a type that two functions name is refused once
  const parse = (rel) => ts.createSourceFile(rel, readFileSync(join(repoRoot, rel), "utf8"), ts.ScriptTarget.Latest, true);
  const refuse = (node, why) => {
    const sf = node.getSourceFile();
    refused.add(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${why}`);
  };

  // A name counts as written when it is an identifier or a text in quotes.
  const writtenName = (m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : undefined);
  const readFields = (owner, list, into) => {
    for (const f of list) {
      const name = writtenName(f);
      if (name === undefined) refuse(f, `a field of ${owner} has no written name (give each field its own name)`);
      else into.add(name);
    }
  };

  // A parameter names an interface or writes its fields in place. The fields belong to the function, also when it shares the type.
  const inputTypes = parse(TYPES_REL).statements.filter(ts.isInterfaceDeclaration);
  const readParameter = (owner, p) => {
    const { type } = p;
    const own = fields.get(owner) ?? new Set();
    fields.set(owner, own);
    const isPlainName = type && ts.isTypeReferenceNode(type) && !type.typeArguments && ts.isIdentifier(type.typeName);
    const bodies = isPlainName ? inputTypes.filter((s) => s.name.text === type.typeName.text) : [];
    if (type && ts.isTypeLiteralNode(type)) readFields(owner, type.members, own);
    else if (!bodies.length) refuse(p, `a parameter of ${owner} is neither an interface of ${TYPES_REL} nor written in place (write its fields into such an interface)`);
    for (const s of bodies) {
      if (s.heritageClauses) refuse(s, `${s.name.text} extends another type (write its fields into its own body)`);
      readFields(s.name.text, s.members, own);
    }
  };

  const declared = parse(INTERFACE_REL).statements.filter((s) => ts.isInterfaceDeclaration(s) && s.name.text === INTERFACE);
  if (!declared.length) refused.add(`${INTERFACE_REL} holds no interface ${INTERFACE}`);
  for (const node of declared) {
    if (node.heritageClauses) refuse(node, `the interface ${INTERFACE} extends another type (write its functions into its own body)`);
    for (const m of node.members) {
      const name = writtenName(m);
      if (name === undefined) {
        refuse(m, `a member of ${INTERFACE} has no written name (give each function its own name)`);
        continue;
      }
      members.add(name);
      // Only these two are a function: a constructor type and a getter are not.
      const signature = ts.isMethodSignature(m) ? m : ts.isPropertySignature(m) && m.type && ts.isFunctionTypeNode(m.type) ? m.type : undefined;
      if (signature) for (const p of signature.parameters) readParameter(name, p);
      else refuse(m, `${name} is not written out as a function (write its parameters in ${INTERFACE})`);
    }
  }

  // One form of call is read: the sender by its plain name. Any other call of it is refused.
  const visit = (node) => {
    if (ts.isCallExpression(node) && isCalled(node.expression)) {
      const [service] = node.arguments;
      if (!ts.isIdentifier(node.expression)) refuse(node, `${SENDER} is called in another form than by its plain name (write ${SENDER}("service", …))`);
      else if (service && ts.isStringLiteralLike(service)) services.add(service.text);
      else refuse(node, `a call of ${SENDER} does not name its service (write the name out as its first argument)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(CALLS_REL));
  return { members, services, fields, refused: [...refused] };
}

/**
 * The names that the client package gives core at run time, by `<name> of <entry>`: what
 * TypeScript answers for each file in the `exports` of its package.json. A type is none.
 * It looks for no file outside the package.
 */
function readExports(repoRoot) {
  const names = new Set();
  const refused = new Set();
  const { exports } = JSON.parse(readFileSync(join(repoRoot, MANIFEST_REL), "utf8"));
  const entries = Object.entries(exports !== null && typeof exports === "object" ? exports : {});
  if (!entries.length || !entries.every(([, file]) => isText(file))) return { names, refused: [`${MANIFEST_REL} needs "exports" that name one file for each entry`] };

  const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.ReactJSX, allowJs: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  const pathOf = (file) => join(repoRoot, CLIENT_DIR, file);
  // A relative path can lead into a neighbour package, which is another package as well.
  const isOfPackage = (file) => !relative(pathOf(""), file).startsWith(`..${sep}`);
  host.resolveModuleNameLiterals = (specs, from) =>
    specs.map(({ text }) => {
      const { resolvedModule } = text.startsWith(".") ? ts.resolveModuleName(text, from, options, ts.sys) : {};
      return { resolvedModule: resolvedModule && isOfPackage(resolvedModule.resolvedFileName) ? resolvedModule : undefined };
    });
  const program = ts.createProgram(entries.map(([, file]) => pathOf(file)), options, host);
  const checker = program.getTypeChecker();

  /** Refuses an `export * from` that gives on names nobody could read here. */
  const refuseStar = (s) => {
    const sf = s.getSourceFile();
    refused.add(`${relative(repoRoot, sf.fileName).split(sep).join("/")}:${sf.getLineAndCharacterOfPosition(s.getStart()).line + 1} gives on all of ${s.moduleSpecifier.getText()}, which is no file of the package (name each export)`);
  };
  /** Whether a name is a value by its own declaration, also when a type from elsewhere shares it. */
  const isOwnValue = (symbol) => Boolean(symbol.flags & ts.SymbolFlags.Value);
  /** Whether a name is exported with `type`, or was imported with it and is given on. */
  const isTypeOnly = (symbol) =>
    symbol !== undefined && !isOwnValue(symbol) && Boolean(symbol.declarations?.some((d) => ts.isTypeOnlyImportOrExportDeclaration(d) || (ts.isExportSpecifier(d) && !d.parent.parent.moduleSpecifier && isTypeOnly(checker.getExportSpecifierLocalTargetSymbol(d)))));
  /**
   * The names a file exports otherwise than by `export type * from`, whose names TypeScript lists
   * with the others. Each `export * from` on this way is judged; one in a file that is only used
   * inside the package, or of which single names are given on, gives core no unread name.
   */
  const givenBy = (symbol, seen = new Set()) => {
    if (seen.has(symbol)) return [];
    seen.add(symbol);
    const stars = (symbol.declarations ?? []).flatMap((d) => (ts.isSourceFile(d) ? d.statements.filter((s) => ts.isExportDeclaration(s) && !s.isTypeOnly && !s.exportClause) : []));
    return [
      ...(symbol.exports?.keys() ?? []),
      ...stars.flatMap((s) => {
        const target = checker.getSymbolAtLocation(s.moduleSpecifier);
        if (target) return givenBy(target, seen);
        refuseStar(s);
        return [];
      }),
    ];
  };
  const isValue = (symbol) => {
    if (isOwnValue(symbol) || !(symbol.flags & ts.SymbolFlags.Alias)) return isOwnValue(symbol);
    if (isTypeOnly(symbol)) return false;
    // For a name of another package, which is not looked up, TypeScript answers with a value.
    return Boolean(checker.getAliasedSymbol(symbol).flags & ts.SymbolFlags.Value);
  };
  for (const [entry, file] of entries) {
    const sf = program.getSourceFile(pathOf(file));
    if (!sf) refused.add(`${MANIFEST_REL} names ${file} for ${entry}, and ${relative(repoRoot, pathOf(file)).split(sep).join("/")} is not there`);
    const symbol = sf && checker.getSymbolAtLocation(sf);
    const given = new Set(symbol ? givenBy(symbol) : []);
    for (const e of symbol ? checker.getExportsOfModule(symbol) : []) if (given.has(e.escapedName) && isValue(e)) names.add(exportLine(e.name, entry));
  }
  return { names, refused: [...refused] };
}
const exportLine = (name, entry) => `export ${name} of ${entry}`;
const recordedExports = (list) => new Set(list.flatMap((e) => Object.keys(e.names).map((name) => exportLine(name, e.entry))));

/** A helper of the unit tests that stands beside product files, by its name: `…-stub` or `test-…-hook`. */
const UNIT_TEST_HELPER = /\/(?:[^/]*-stub|test-[^/]*-hook)\.[cm]?[jt]sx?$/;
/** The product files of core by their path in the repository, without the client package: as capability-lookup-gate.mjs takes them, with the pages and routes that core serves whatever their folder is called. */
const coreFiles = (repoRoot) =>
  [...new Set([...PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(repoRoot, dir), [], repoRoot)).map((abs) => relative(repoRoot, abs).split(sep).join("/")), ...routeEntryFiles(repoRoot)])]
    .filter((file) => !file.startsWith(CLIENT_DIR) && coreProduct(file) && !UNIT_TEST_HELPER.test(file));

/** Where core uses one of these functions: its name as a name in the code or as a whole text in quotes. By `<function> in <file>`, the lines. */
function readUses(repoRoot, files, functions) {
  const uses = new Map();
  for (const file of files) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    if (![...functions].some((name) => text.includes(name))) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && functions.has(node.text)) {
        const key = placeOf(node.text, file);
        uses.set(key, [...(uses.get(key) ?? []), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return uses;
}
const placeOf = (name, file) => `${name} in ${file}`;
const fileOf = (place) => place.slice(place.indexOf(" in ") + 4);

/** Whether an import or an export from a file gives on types only: it reads nothing at run time. */
const isTypesOnly = (n) => {
  const clause = ts.isImportDeclaration(n) ? n.importClause : n;
  if (!clause || clause.isTypeOnly) return Boolean(clause);
  const named = ts.isImportDeclaration(n) ? !clause.name && clause.namedBindings : clause.exportClause;
  return Boolean(named && "elements" in named && named.elements.length && named.elements.every((e) => e.isTypeOnly));
};
/** Whether a node asks with `require`: `require("…")`, also in `import x = require("…")`. */
const isRequire = (n) => ts.isExternalModuleReference(n) || (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require");
/** What a node imports at run time, as it is written. */
const importedBy = (n) => {
  if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return isTypesOnly(n) ? undefined : n.moduleSpecifier;
  if (ts.isExternalModuleReference(n)) return n.parent.isTypeOnly ? undefined : n.expression;
  if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire(n))) return n.arguments[0];
  return undefined;
};
/** The names that such a node takes from the file: `default` for its default, `*` for all of it, none for an import only for its effect. A type among them is none. */
const namesTaken = (n) => {
  const named = (list) => ("elements" in list ? list.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text) : ["*"]);
  if (ts.isExportDeclaration(n)) return n.exportClause ? named(n.exportClause) : ["*"];
  if (!ts.isImportDeclaration(n)) return ["*"];
  const { name, namedBindings } = n.importClause ?? {};
  return [...(name ? ["default"] : []), ...(namedBindings ? named(namedBindings) : [])];
};
/**
 * The files that a name in an import stands for: what TypeScript answers with the options of
 * tsconfig.json, once with its `paths` and once without them. Where a package gives one file
 * for types and one for the run, the answer is the one for the run; where it gives one for
 * `import` and one for `require`, the one for the word that is written.
 */
function resolverOf(repoRoot) {
  const root = realpathSync(repoRoot);
  const { config, error } = ts.readConfigFile(join(root, "tsconfig.json"), (path) => readFileSync(path, "utf8"));
  if (error) throw new Error(`tsconfig.json: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
  // Only its options are asked for, not its files.
  const { options } = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, root);
  const ways = [options, { ...options, paths: undefined }].map((o) => ({ ...o, noDtsResolution: true })).map((o) => ({ options: o, cache: ts.createModuleResolutionCache(root, (path) => path, o) }));
  return (file, name, mode) =>
    ways.flatMap(({ options: o, cache }) => {
      const found = ts.resolveModuleName(name, join(root, file), o, ts.sys, cache, undefined, mode).resolvedModule?.resolvedFileName;
      return found ? [relative(root, found).split(sep).join("/")] : [];
    });
}

/** Which files import, at run time, from one of these files. By `<file> imports from <file>`, the names that are taken. */
function readImporters(repoRoot, files, targets) {
  const resolve = resolverOf(repoRoot);
  const found = new Map();
  for (const file of targets.size ? files : []) {
    const sf = ts.createSourceFile(file, readFileSync(join(repoRoot, file), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const spec = importedBy(node);
      const mode = isRequire(node) ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
      for (const from of spec && ts.isStringLiteralLike(spec) ? resolve(file, spec.text, mode) : []) {
        if (from === file || !targets.has(from)) continue;
        const line = importLine(file, from);
        found.set(line, new Set([...(found.get(line) ?? []), ...namesTaken(node)]));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}
const importLine = (file, from) => `${file} imports from ${from}`;
/** The recorded imports, by the same line, each with its names. A base from before the names lists only the files. */
const recordedImports = (list) => new Map(list.flatMap((e) => (Array.isArray(e.imports) ? e.imports.map((from) => [importLine(e.file, from)]) : Object.entries(e.imports).map(([from, names]) => [importLine(e.file, from), new Set(names)]))));
/** The names of these imports that the others do not have, as lines. An import that the others do not have at all is a finding of its own. */
const namesOnlyIn = (imports, others) => [...imports].flatMap(([line, names]) => [...names].filter((n) => others.get(line) && !others.get(line).has(n)).map((n) => `${line}: ${JSON.stringify(n)}`)).sort();
/** The recorded uses, by the same line, each with its number. */
const recordedUses = (list) => new Map(list.flatMap((e) => Object.entries(e.functions).map(([name, n]) => [placeOf(name, e.file), n])));

const isText = (v) => typeof v === "string" && v.trim() !== "";
/** The input fields that an entry names. A function that has to leave records only how many it has. */
const fieldNames = (e) => (typeof e.fields === "number" ? [] : Object.keys(e.fields ?? {}));
/** A field and its function, each in quotes, so that no sign in a name joins two of them to one. */
const fieldLine = (owner, field) => `field ${JSON.stringify(field)} of ${JSON.stringify(owner)}`;
/** The names of a list, as lines: a function of the client, a service of the marketplace, or an input field of a function. */
const keys = (list) => list.flatMap((e) => [...(e.name === undefined ? [] : [`function ${e.name}`]), ...(e.service === undefined ? [] : [`service ${e.service}`]), ...fieldNames(e).map((f) => fieldLine(e.name, f))]);

const NEEDS_LISTS = 'it needs the lists "stays" and "leaving"';
const hasLists = (recorded) => Array.isArray(recorded?.stays) && Array.isArray(recorded?.leaving);

function recordProblems(recorded) {
  if (!hasLists(recorded)) return [NEEDS_LISTS];
  const out = [];
  const entry = (e, list, ok, needs) => {
    const named = [e?.name, e?.service].filter((v) => v !== undefined);
    if (!named.length || !named.every(isText) || !ok) out.push(`${list}: ${JSON.stringify(e)} needs a name or a service, and ${needs}`);
  };
  for (const e of recorded.stays) entry(e, "stays", isPermitReason(e?.reason), "a reason that says why core needs it");
  for (const e of recorded.leaving) entry(e, "leaving", /^cinatra#\d+$/.test(e?.issue ?? ""), "the issue that removes it (cinatra#123)");
  for (const e of recorded.stays) {
    const { fields = {} } = e ?? {};
    if (fields === null || typeof fields !== "object" || Array.isArray(fields) || !Object.values(fields).every(isText)) out.push(`stays: ${JSON.stringify(e)} needs in "fields" what each field says`);
    else if (e?.name === undefined && e?.fields !== undefined) out.push(`stays: ${JSON.stringify(e)} has fields and names no function`);
  }
  for (const e of recorded.leaving) {
    const { name, fields } = e ?? {};
    if (name !== undefined && !(Number.isInteger(fields) && fields >= 0)) out.push(`leaving: ${JSON.stringify(e)} needs in "fields" how many input fields it has (0 when it has none)`);
  }
  if (!Array.isArray(recorded.uses)) return [...out, 'it needs the list "uses" (empty when core uses no function that has to leave)'];
  for (const e of recorded.uses) {
    const counts = Object.values(e?.functions ?? {});
    if (!isText(e?.file) || !/^cinatra#\d+$/.test(e?.issue ?? "") || !counts.length || !counts.every((n) => Number.isInteger(n) && n > 0)) out.push(`uses: ${JSON.stringify(e)} needs a file, the issue that removes it (cinatra#123), and in "functions" how often it uses each function`);
  }
  if (!Array.isArray(recorded.importers)) return [...out, 'it needs the list "importers" (empty when no file imports from a file under "uses")'];
  for (const e of recorded.importers) {
    const { imports } = e ?? {};
    const taken = Array.isArray(imports) ? [] : Object.values(imports ?? {});
    const isNames = (names) => Array.isArray(names) && names.every(isText) && new Set(names).size === names.length;
    if (!isText(e?.file) || !/^cinatra#\d+$/.test(e?.issue ?? "") || !taken.length || !taken.every(isNames)) out.push(`importers: ${JSON.stringify(e)} needs a file, the issue that removes it (cinatra#123), and in "imports" for each file it imports from the names it takes from there, each once ("default" for its default, "*" for all of it, an empty list for none)`);
  }
  if (!Array.isArray(recorded.exports)) return [...out, 'it needs the list "exports"'];
  for (const e of recorded.exports) {
    const reasons = Object.values(e?.names ?? {});
    if (!isText(e?.entry) || !reasons.length || !reasons.every(isPermitReason)) out.push(`exports: ${JSON.stringify(e)} needs an entry of the package, and in "names" for each export a reason that says why core needs it`);
  }
  if (out.length) return out;
  const twice = ["uses", "importers", "exports"].flatMap((list) => {
    const files = recorded[list].map((e) => e.file ?? e.entry);
    return files.filter((f, i) => files.indexOf(f) !== i).map((f) => `${list}: ${f} is recorded twice`);
  });
  if (twice.length) return twice;
  const all = keys([...recorded.stays, ...recorded.leaving]);
  return all.filter((k, i) => all.indexOf(k) !== i).map((k) => `${k} is recorded twice`);
}

/** What has to leave can only get less, and nothing of it moves to what stays. */
function recordedGrowth(base, head) {
  const leaving = new Set(keys(base.leaving));
  // Compared by the function, wherever its fields stand. Only the change that brings the fields has a base without any, in both lists.
  const before = new Map(base.leaving.map((e) => [e.name, e.fields ?? 0]));
  const hasFields = [...base.stays, ...base.leaving].some((e) => e.fields !== undefined);
  const grown = hasFields ? head.leaving.filter((e) => before.has(e.name) && e.fields > before.get(e.name)) : [];
  // Only the change that brings the uses has a base without that list.
  const usedBefore = base.uses && recordedUses(base.uses);
  const used = usedBefore ? [...recordedUses(head.uses)].filter(([use, n]) => n > (usedBefore.get(use) ?? 0)) : [];
  // The same for the importers.
  const importedBefore = base.importers && recordedImports(base.importers);
  const importedNow = recordedImports(head.importers);
  const imported = importedBefore ? [...[...importedNow.keys()].filter((line) => !importedBefore.has(line)), ...namesOnlyIn(importedNow, importedBefore)] : [];
  return [
    ...imported.map((line) => `${line} (new)`),
    ...used.map(([use, n]) => `use of ${use} (${usedBefore.get(use) ?? 0} before, ${n} now)`),
    ...keys(head.leaving).filter((k) => !leaving.has(k)).map((k) => `leaving ${k} (new)`),
    ...grown.map((e) => `leaving fields of ${e.name} (${before.get(e.name)} before, ${e.fields} now)`),
    ...keys(head.stays).filter((k) => leaving.has(k)).map((k) => `stays ${k} (moved from what has to leave)`),
  ].sort();
}

/** Run the check. Returns `{ ok, lines }`; a failure line starts with the tag and `FAIL`. */
export function runCheck({ repoRoot, env }) {
  const lines = [];
  let failed = false;
  const fail = (title, items) => {
    if (!items.length) return;
    failed = true;
    lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${i}`));
  };
  let recorded;
  let found;
  let given;
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
    found = readNames(repoRoot);
    given = readExports(repoRoot);
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — a file cannot be read (never a pass): ${e?.message ?? e}`] };
  }
  const problems = recordProblems(recorded);
  if (problems.length) {
    fail(`${RECORDED_REL} is not well formed`, problems);
    return { ok: false, lines };
  }

  const leaving = new Set(recorded.leaving.map((e) => e.name).filter(isText));
  let usesNow;
  let importsNow;
  try {
    const files = coreFiles(repoRoot);
    usesNow = readUses(repoRoot, files, leaving);
    importsNow = readImporters(repoRoot, files, new Set([...usesNow.keys()].map(fileOf)));
  } catch (e) {
    return { ok: false, lines: [`${TAG} FAIL — a file cannot be read (never a pass): ${e?.message ?? e}`] };
  }

  const guard = compareFloorWithBase({
    gate: GATE,
    envVar: "MARKETPLACE_SERVICE_NAMES_BASE",
    floorPath: RECORDED_REL,
    headFloor: recorded,
    parse: (text) => {
      // Only the lists are asked for, so a later change can ask more of an entry than the base did.
      const base = JSON.parse(text);
      if (!hasLists(base)) throw new Error(NEEDS_LISTS);
      return base;
    },
    grown: recordedGrowth,
    repoRoot,
    env,
  });
  // Only the change that brings the check has a base with neither the check nor its record.
  const introduces = guard.status === "unreadable" && Boolean(guard.ref) && introducesList(repoRoot, guard.ref, { list: RECORDED_REL, script: GATE_REL });
  if (introduces) lines.push(`${TAG} floor base guard: the base "${guard.ref}" does not hold this check yet, so the record is not compared.`);
  else lines.push(...guard.lines);

  const listed = new Set(keys([...recorded.stays, ...recorded.leaving]));
  const written = new Set([...[...found.members].map((n) => `function ${n}`), ...[...found.services].map((n) => `service ${n}`), ...[...found.fields].filter(([owner]) => !leaving.has(owner)).flatMap(([owner, names]) => [...names].map((n) => fieldLine(owner, n)))]);
  fail("a name cannot be read", [...found.refused, ...given.refused]);
  // The fields are compared when every name can be read; until then the check fails by the names above.
  const isWhole = !found.refused.length;
  const isField = (k) => k.startsWith("field ");
  const missing = (from, other) => [...from].filter((k) => !other.has(k) && (isWhole || !isField(k))).sort();
  const added = missing(written, listed);
  fail(`the marketplace client has a name that is not recorded in ${RECORDED_REL}. ${WHAT_TO_DO}`, added.filter((k) => !isField(k)).map((k) => `+ ${k}`));
  fail(
    `the marketplace client has an input field that is not recorded. Unless it carries a price, a product or a decision about an approval, record it with what it says under "fields" of its function in ${RECORDED_REL}. ${WHAT_TO_DO}`,
    added.filter(isField).map((k) => `+ ${k}`),
  );
  const compared = recorded.leaving.filter((e) => isWhole && found.members.has(e.name)).map((e) => ({ ...e, now: found.fields.get(e.name)?.size ?? 0 }));
  const counts = (e) => `fields of ${e.name} (${e.fields} recorded, ${e.now} written)`;
  fail(`a function that has to leave takes a new input field. ${WHAT_TO_DO}`, compared.filter((e) => e.now > e.fields).map((e) => `+ ${counts(e)}`));
  fail(`a function that has to leave takes fewer input fields than recorded (lower "fields" in ${RECORDED_REL})`, compared.filter((e) => e.now < e.fields).map((e) => `- ${counts(e)}`));
  fail(`a recorded name is gone from the client (remove it from ${RECORDED_REL})`, missing(listed, written).map((k) => `- ${k}`));

  const givenRecorded = recordedExports(recorded.exports);
  fail(
    `the client package gives core a name that is not recorded. Unless it sets a price, describes a product or decides an approval, record it with the reason core needs it under "exports" in ${RECORDED_REL}. ${WHAT_TO_DO}`,
    [...given.names].filter((line) => !givenRecorded.has(line)).map((line) => `+ ${line}`).sort(),
  );
  // What an entry gives is compared when every name can be read.
  fail(
    `the client package no longer gives core a recorded name (remove it under "exports" in ${RECORDED_REL})`,
    [...givenRecorded].filter((line) => !given.refused.length && !given.names.has(line)).map((line) => `- ${line}`).sort(),
  );

  const usesRecorded = recordedUses(recorded.uses);
  fail(
    `core uses a function that has to leave at a place that is not recorded (remove the use; this list only shrinks). ${WHAT_TO_DO}`,
    [...usesNow].filter(([use, at]) => at.length > (usesRecorded.get(use) ?? 0)).map(([use, at]) => `+ ${use}, ${at.length > 1 ? "lines" : "line"} ${at.join(", ")} (${usesRecorded.get(use) ?? 0} recorded)`).sort(),
  );
  fail(
    `a recorded use of a function that has to leave is gone (lower its number under "uses" in ${RECORDED_REL}, or remove it)`,
    [...usesRecorded].filter(([use, n]) => n > (usesNow.get(use)?.length ?? 0)).map(([use, n]) => `- ${use} (${n} recorded, ${usesNow.get(use)?.length ?? 0} written)`).sort(),
  );

  const importsRecorded = recordedImports(recorded.importers);
  fail(
    `a file imports from a file that uses a function that has to leave, and this is not recorded (take the import out, or move what it needs into a file without such a use; for types only write \`import type\`; this list only shrinks). ${WHAT_TO_DO}`,
    [...importsNow.keys()].filter((line) => !importsRecorded.has(line)).map((line) => `+ ${line}`).sort(),
  );
  fail(
    `a recorded import from a file that uses a function that has to leave is gone (remove it under "importers" in ${RECORDED_REL})`,
    [...importsRecorded.keys()].filter((line) => !importsNow.has(line)).map((line) => `- ${line}`).sort(),
  );
  fail(
    `a file takes a name that is not recorded from a file that uses a function that has to leave (take it out, or move what it needs into a file without such a use; for a type write \`type\` before it; this list only shrinks). ${WHAT_TO_DO}`,
    namesOnlyIn(importsNow, importsRecorded).map((line) => `+ ${line}`),
  );
  fail(`a recorded name is no longer taken from a file that uses a function that has to leave (remove it under "importers" in ${RECORDED_REL})`, namesOnlyIn(importsRecorded, importsNow).map((line) => `- ${line}`));

  const ok = (guard.ok || introduces) && !failed;
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — functions ${found.members.size}, services ${found.services.size}, input fields ${[...found.fields.values()].reduce((n, names) => n + names.size, 0)}, exports ${given.names.size}, names that have to leave ${keys(recorded.leaving).length}, uses of them in core ${[...usesNow.values()].flat().length}, imports from the files with a use ${importsNow.size}.`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck({ repoRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), env: process.env });
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}

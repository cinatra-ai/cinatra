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
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { DECLARATION_FILE_RE, FIXTURE_OR_TEST_HELPER_MODULE_RE, PRODUCT_ROOTS, walkProductFiles } from "../ci/core-extension-border-gate.mjs";
import { compareFloorWithBase, introducesList, isPermitReason } from "./lib/floor-base-guard.mjs";

const GATE = "marketplace-service-names";
const GATE_REL = "scripts/audit/marketplace-service-names-gate.mjs";
const RECORDED_REL = "scripts/audit/marketplace-service-names-gate.recorded.json";
const CLIENT_DIR = "packages/marketplace-mcp-client/";
const INTERFACE_REL = "packages/marketplace-mcp-client/src/client.ts";
const CALLS_REL = "packages/marketplace-mcp-client/src/http-client.ts";
const TYPES_REL = "packages/marketplace-mcp-client/src/types.ts";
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

/** The product files of core, by their path in the repository: without the client package, and without the fixtures, test helpers and declarations that stand in product folders. */
const coreFiles = (repoRoot) =>
  PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(repoRoot, dir), [], repoRoot))
    .map((abs) => relative(repoRoot, abs).split(sep).join("/"))
    .filter((file) => !file.startsWith(CLIENT_DIR) && !FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file) && !DECLARATION_FILE_RE.test(file));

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
/** What a node imports at run time, as it is written. */
const importedBy = (n) => {
  if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return isTypesOnly(n) ? undefined : n.moduleSpecifier;
  if (ts.isExternalModuleReference(n)) return n.parent.isTypeOnly ? undefined : n.expression;
  if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) return n.arguments[0];
  return undefined;
};
const ENDING = /\.(?:tsx?|mts|cts|mjs|cjs|jsx?)$/;
const isIndex = (file) => posix.basename(file).replace(ENDING, "") === "index";
/** The endings that a path without one can stand for; one that comes later wins. */
const LAST_WINS = [".cjs", ".mjs", ".cts", ".mts", ".jsx", ".js", ".tsx", ".ts"];
/** The files that a value of `exports` can name at run time: each target but the one for types. */
const runTargets = (v) => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.entries(v).flatMap(([key, inner]) => (key === "types" ? [] : runTargets(inner))) : []);
/** The names that are no path: those of the workspace packages and those under `paths` of tsconfig.json, each with the files it names; and the folders of the packages without `exports`. */
function readPackageNames(repoRoot) {
  const names = new Map();
  const folders = new Map();
  // A name can stand in several places; it counts for each file that one of them gives it.
  const add = (name, to) => names.set(name, [...(names.get(name) ?? []), ...to]);
  const parsed = (rel) => {
    const { config, error } = ts.parseConfigFileTextToJson(rel, readFileSync(join(repoRoot, rel), "utf8"));
    if (error) throw new Error(`${rel}: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`);
    return config ?? {};
  };
  const packages = join(repoRoot, "packages");
  for (const dir of readdirSync(packages).filter((name) => existsSync(join(packages, name, "package.json"))).map((name) => `packages/${name}`)) {
    const { name, exports, main } = parsed(`${dir}/package.json`);
    const put = (key, value) => add(posix.join(name, key), runTargets(value).map((rel) => posix.join(dir, rel)));
    if (!name) continue;
    if (exports === undefined) {
      put(".", main ?? "index");
      folders.set(name, dir);
    } else if (typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."))) for (const [key, value] of Object.entries(exports)) put(key, value);
    else put(".", exports);
  }
  const paths = existsSync(join(repoRoot, "tsconfig.json")) ? parsed("tsconfig.json").compilerOptions?.paths : {};
  for (const [name, to] of Object.entries(paths ?? {})) if (!name.includes("*")) add(name, to.map((rel) => posix.normalize(rel)));
  return { names, folders };
}

/** Which files import, at run time, from one of these files. Lines of the form `<file> imports from <file>`. */
function readImporters(repoRoot, files, targets) {
  // Each file by the ways to write its path in an import: as the folder of an index file, without its ending, and whole. What is set later wins.
  const byPath = new Map();
  for (const file of files) if (isIndex(file)) byPath.set(posix.dirname(file), file);
  for (const file of [...files].sort((a, b) => LAST_WINS.indexOf(posix.extname(a)) - LAST_WINS.indexOf(posix.extname(b)))) byPath.set(file.replace(ENDING, ""), file);
  for (const file of files) byPath.set(file, file);
  // `./x.js` names `x.ts` where there is no `x.js`.
  const at = (path) => {
    const plain = path.replace(/\/$/, "");
    return [byPath.get(plain) ?? byPath.get(plain.replace(ENDING, ""))];
  };
  const { names: written, folders } = readPackageNames(repoRoot);
  const names = new Map([...written].map(([name, to]) => [name, to.flatMap(at)]));
  const filesAt = (file, spec) => {
    if (spec.startsWith("@/")) return at(posix.join("src", spec.slice(2)));
    if (/^\.\.?(?:\/|$)/.test(spec)) return at(posix.join(posix.dirname(file), spec));
    if (names.has(spec)) return names.get(spec);
    const [name, dir] = [...folders].find(([owner]) => spec.startsWith(`${owner}/`)) ?? [];
    return dir ? at(posix.join(dir, spec.slice(name.length))) : [];
  };
  // Only a file that writes one of these words can import from one of them.
  const words = [...targets].flatMap((file) => [
    ...(isIndex(file) ? [""] : []), // `import ".."` writes none
    posix.basename(file).replace(ENDING, ""),
    ...[...names].filter(([, to]) => to.includes(file)).map(([name]) => name),
  ]);
  const found = new Set();
  for (const file of files) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    if (!words.some((word) => text.includes(word))) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const spec = importedBy(node);
      for (const from of spec && ts.isStringLiteralLike(spec) ? filesAt(file, spec.text) : []) if (from !== file && targets.has(from)) found.add(importLine(file, from));
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}
const importLine = (file, from) => `${file} imports from ${from}`;
const recordedImports = (list) => new Set(list.flatMap((e) => e.imports.map((from) => importLine(e.file, from))));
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
    if (!isText(e?.file) || !/^cinatra#\d+$/.test(e?.issue ?? "") || !Array.isArray(imports) || !imports.length || !imports.every(isText) || new Set(imports).size < imports.length) out.push(`importers: ${JSON.stringify(e)} needs a file, the issue that removes it (cinatra#123), and in "imports" each file it imports from, once`);
  }
  if (out.length) return out;
  const twice = ["uses", "importers"].flatMap((list) => {
    const files = recorded[list].map((e) => e.file);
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
  const imported = importedBefore ? [...recordedImports(head.importers)].filter((line) => !importedBefore.has(line)) : [];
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
  try {
    recorded = JSON.parse(readFileSync(join(repoRoot, RECORDED_REL), "utf8"));
    found = readNames(repoRoot);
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
  fail("a name cannot be read", found.refused);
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
    [...importsNow].filter((line) => !importsRecorded.has(line)).map((line) => `+ ${line}`).sort(),
  );
  fail(
    `a recorded import from a file that uses a function that has to leave is gone (remove it under "importers" in ${RECORDED_REL})`,
    [...importsRecorded].filter((line) => !importsNow.has(line)).map((line) => `- ${line}`).sort(),
  );

  const ok = (guard.ok || introduces) && !failed;
  lines.push(`${TAG} ${ok ? "OK" : "FAILED"} — functions ${found.members.size}, services ${found.services.size}, input fields ${[...found.fields.values()].reduce((n, names) => n + names.size, 0)}, names that have to leave ${keys(recorded.leaving).length}, uses of them in core ${[...usesNow.values()].flat().length}, imports from the files with a use ${importsNow.size}.`);
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = runCheck({ repoRoot: join(dirname(fileURLToPath(import.meta.url)), "..", ".."), env: process.env });
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}

/**
 * Own package scope check (cinatra#7871, part of cinatra#5056).
 *
 * THE RULE. Core treats a package the same whoever made it. So core's product
 * code does not write core's own package scope on its own, and no open name in
 * it. It reads what is written, not what is done with it. A use of a constant
 * that holds such a text is read as if the text stood there. Each file is read
 * alone: a constant from another file of core is known by its name.
 *
 * The recorded list only shrinks: it is compared with its copy on the base
 * branch (lib/floor-base-guard.mjs).
 *
 * What the check reads, its limits and its list: core-own-scope-gate.md.
 *
 * WHERE IT RUNS. In the root vitest suite (`pnpm test:root`) through its test
 * of record scripts/audit/__tests__/core-own-scope-gate.test.mjs, and on its
 * own with `node scripts/audit/core-own-scope-gate.mjs` (`--census` prints what
 * it finds).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { appDirWalk, appEntryReading } from "./lib/app-entry-file.mjs";
import { compareFloorWithBase, raisedCounts } from "./lib/floor-base-guard.mjs";

export const GATE = "core-own-scope";
export const LIST_REL = "scripts/audit/core-own-scope-gate.recorded.json";
/** The revision the list is compared with, when a run names one; else the pull request's base branch. */
export const BASE_VAR = "CORE_OWN_SCOPE_BASE";
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The one test. A fixed text that is core's own package scope, or that ends in it with an open name behind it. */
const OWN_SCOPE = /^@?cinatra-ai\/?$|@cinatra-ai\/$/;

const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NOT_PRODUCT_FILE = /\.(?:test|spec|stories)\.[a-z]+$|\.d\.[cm]?ts$/;
const SKIPPED_DIRS = new Set(["node_modules", ".next", "dist", "__tests__", "__fixtures__", "__mocks__", "__stubs__"]);
const SKIPPED_PATHS = new Set(["src/lib/generated", "src/app/design-fixtures"]);

/** The product code files of core, repo-relative and sorted. */
export function coreFiles(repoRoot) {
  const found = [];
  const walk = (rel, entriesOnly) => {
    for (const entry of readdirSync(join(repoRoot, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_PATHS.has(path)) continue;
        const how = appDirWalk(path, SKIPPED_DIRS.has(entry.name));
        if (how !== "skip") walk(path, entriesOnly || how === "entries-only");
      } else if (entry.isFile() && CODE_FILE.test(entry.name) && !NOT_PRODUCT_FILE.test(entry.name)) {
        if (!entriesOnly || appEntryReading(path) === "read") found.push(path);
      }
    }
  };
  if (existsSync(join(repoRoot, "src"))) walk("src", false);
  const packages = join(repoRoot, "packages");
  for (const name of existsSync(packages) ? readdirSync(packages) : []) {
    if (existsSync(join(packages, name, "src"))) walk(`packages/${name}/src`, false);
  }
  return found.sort();
}

const sourceOf = (rel, text) =>
  ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS);

/**
 * The fixed texts of a regular expression. Each way through the pattern is read
 * from left to right; the plain characters that follow each other are one text,
 * and an open part (a class, `.`, an anchor, the end) closes it. So a group is
 * read with what stands before and behind it. A look ahead or behind takes no
 * characters: what follows a look ahead goes on from the text before it. A text
 * is kept to its last 12 characters: what the test needs, and it bounds the work.
 */
export function fixedTextsOf(pattern) {
  let texts = new Set();
  let at = 0;
  const close = (open) => {
    for (const text of open) texts.add(text);
    return new Set([""]);
  };
  const alternatives = (before) => {
    const after = new Set();
    let open = before;
    while (at < pattern.length && pattern[at] !== ")") {
      if (pattern[at] === "|") {
        at += 1;
        for (const text of open) after.add(text);
        open = before;
      } else open = part(open);
    }
    for (const text of open) after.add(text);
    return after;
  };
  /** A look ahead: read on its own, and as going on from the text before it. The text before it alone is not closed by it. */
  const lookAhead = (before) => {
    const all = texts;
    const from = at;
    texts = new Set();
    close(alternatives(before));
    for (const text of texts) if (!before.has(text)) all.add(text);
    texts = all;
    at = from;
    close(alternatives(new Set([""])));
  };
  const one = (before) => {
    const char = pattern[at++];
    const plain = (text) => new Set([...before].map((fixed) => (fixed + text).slice(-12)));
    if (char === "(") {
      const head = /^\?(?:<?[=!]|<[^>]*>|[a-z-]*:)/.exec(pattern.slice(at))?.[0] ?? "";
      at += head.length;
      let after;
      if (/^\?[=!]$/.test(head)) {
        lookAhead(before);
        after = before;
      } else if (/^\?<[=!]$/.test(head)) {
        // A look behind: what follows it goes on from the text in it, too.
        after = new Set([...before, ...alternatives(new Set([""]))]);
      } else after = alternatives(before);
      at += 1;
      return after;
    }
    if (char === "[") {
      const body = /^(?:\\.|[^\]\\])*/.exec(pattern.slice(at))[0];
      at += body.length + 1;
      const single = /^\\?([^\w\\^]|(?<!\\)\w)$/.exec(body);
      return single ? plain(single[1]) : close(before);
    }
    if (char === "\\") {
      const next = pattern[at++];
      if (!/\w/.test(next)) return plain(next);
      at += /^(?:\{[^}]*\}|<[^>]*>)?/.exec(pattern.slice(at))[0].length;
      return close(before);
    }
    return /[.^$]/.test(char) ? close(before) : plain(char);
  };
  const part = (before) => {
    const after = one(before);
    const times = /^(?:[*+?]|\{(\d+)(?:,\d*)?\})\??/.exec(pattern.slice(at));
    if (!times) return after;
    at += times[0].length;
    const canBeAbsent = /^[*?]/.test(times[0]) || Number(times[1]) === 0;
    return canBeAbsent ? new Set([...before, ...after]) : after;
  };
  close(alternatives(new Set([""])));
  return [...texts];
}

/** The written pieces of one file that are core's own scope or an open name in it: their code, one entry per piece. */
export function scanSource(rel, text) {
  const source = sourceOf(rel, text);
  const places = [];
  const visit = (node) => {
    let fixed = [];
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) fixed = [node.text];
    else if (ts.isRegularExpressionLiteral(node)) fixed = fixedTextsOf(node.text.slice(1, node.text.lastIndexOf("/")));
    if (fixed.some((one) => OWN_SCOPE.test(one))) places.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return places;
}

/** A text that a constant can bring in: it ends in core's scope, so what stands behind the constant decides. */
const ENDS_IN_SCOPE = /cinatra-ai\/?$/;

/** The scope with nothing fixed behind it, as a file writes it: a file without one declares no such constant. */
const WRITES_SCOPE = /cinatra-ai\/?(?:["'`]|\$\{)/;

/** The path of a module of core, as an import writes it. */
const CORE_MODULE = /^(?:\.|@\/|@cinatra-ai\/)/;

/** The expression without its brackets, its type and its `await`. */
function bare(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}

/** Is this name where a value is read, and not where a name is declared or passed on? Types are not visited. */
function isRead(name) {
  const { parent } = name;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
  return !(ts.isVariableDeclaration(parent) && parent.name === name) && !(ts.isBindingElement(parent) && parent.initializer !== name);
}

const isConst = (node) => ts.isVariableDeclaration(node) && node.initializer !== undefined && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0;

/** The reader of the constants of one file. `imported`: the constants that other files of core export, name -> text. */
function constantsOf(rel, text, imported) {
  const source = sourceOf(rel, text);
  // The names by TypeScript's own scoping, in a program of this one file.
  const checker = ts.createProgram([rel], { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, types: [] }, {
    getSourceFile: (name) => (name === rel ? source : undefined),
    getDefaultLibFileName: () => "",
    writeFile() {},
    // Not empty: TypeScript builds the paths of its messages on it.
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === rel,
    readFile: () => undefined,
  }).getTypeChecker();

  /** The path of the module that an expression is: `await import("...")`, or a name that holds one (`import * as m`, `const m = await import("...")`). */
  const moduleOf = (expression) => {
    let node = bare(expression);
    if (ts.isIdentifier(node)) {
      const declared = checker.getSymbolAtLocation(node)?.declarations?.[0];
      if (declared && ts.isNamespaceImport(declared)) return declared.parent.isTypeOnly ? undefined : declared.parent.parent.moduleSpecifier.text;
      if (declared && isConst(declared) && ts.isIdentifier(declared.name)) node = bare(declared.initializer);
    }
    return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0]?.text : undefined;
  };

  /** The fixed text that a name of a module holds: by the name under which core exports it. */
  const textFrom = (path, name) => (CORE_MODULE.test(path ?? "") ? imported.get(name.text) : undefined);

  /** The fixed text that a declared name holds: by its constant in this file, or by the module it is taken from. */
  const textOf = (symbol, seen = new Set()) => {
    // The value, where a type is spelled alike.
    const declared = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (!declared || seen.has(declared)) return undefined;
    if (isConst(declared)) return fixedText(declared, seen);
    const taken = declared.propertyName ?? declared.name;
    if (ts.isImportSpecifier(declared)) return ts.isTypeOnlyImportOrExportDeclaration(declared) ? undefined : textFrom(declared.parent.parent.parent.moduleSpecifier.text, taken);
    return ts.isBindingElement(declared) && isConst(declared.parent.parent) ? textFrom(moduleOf(declared.parent.parent.initializer), taken) : undefined;
  };

  /** The fixed text of an expression that is a constant: its name, or `m.X` with a module `m`. */
  const heldBy = (node, seen) => {
    if (ts.isPropertyAccessExpression(node)) return textFrom(moduleOf(node.expression), node.name);
    if (!ts.isIdentifier(node) || !isRead(node)) return undefined;
    return textOf(ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node), seen);
  };

  /** The value of a constant, when all of it is fixed. */
  const fixedText = (declared, seen = new Set()) => {
    const read = runs(declared.initializer, new Set(seen).add(declared));
    return read.length === 1 && !read[0].open ? read[0].text : undefined;
  };

  /**
   * An expression as its runs of fixed text, a constant read as the text it
   * holds. `constant`: a constant that ends in the scope is part of the run.
   * `open`: something that is not fixed stands beside it. `nodes` takes up
   * every node that was read as a part of the expression.
   */
  const runs = (expression, seen, nodes = new Set()) => {
    const parts = [];
    const read = (outer) => {
      const node = bare(outer);
      nodes.add(node);
      if (ts.isStringLiteralLike(node)) parts.push({ text: node.text, constant: false });
      else if (ts.isTemplateExpression(node)) {
        parts.push({ text: node.head.text, constant: false });
        for (const span of node.templateSpans) {
          read(span.expression);
          parts.push({ text: span.literal.text, constant: false });
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        read(node.left);
        read(node.right);
      } else {
        const held = heldBy(node, seen);
        parts.push(held === undefined ? null : { text: held, constant: ENDS_IN_SCOPE.test(held) });
      }
    };
    read(expression);
    const joined = [];
    let current = null;
    for (const part of parts) {
      if (part === null) current = null;
      else if (current) {
        current.text += part.text;
        current.constant ||= part.constant;
      } else joined.push((current = { ...part }));
    }
    const open = parts.includes(null);
    return joined.map((one) => ({ ...one, open }));
  };

  return {
    /** The constants that the file exports, its own ones and those it passes on, and whose text ends in the scope: name -> text. */
    exported() {
      const statements = source.statements.filter((one) => ts.isVariableStatement(one) && one.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword));
      const constants = statements.flatMap((one) => [...one.declarationList.declarations]).filter((one) => isConst(one) && ts.isIdentifier(one.name));
      const listed = source.statements.flatMap((one) => (ts.isExportDeclaration(one) && one.exportClause && ts.isNamedExports(one.exportClause) ? [...one.exportClause.elements] : []))
        .filter((one) => !ts.isTypeOnlyImportOrExportDeclaration(one) && one.name.text !== "default");
      const passedOn = (one) => {
        const from = one.parent.parent.moduleSpecifier;
        return from ? textFrom(from.text, one.propertyName ?? one.name) : textOf(checker.getExportSpecifierLocalTargetSymbol(one));
      };
      return [...constants.map((one) => [one.name.text, fixedText(one)]), ...listed.map((one) => [one.name.text, passedOn(one)])].filter(([, held]) => ENDS_IN_SCOPE.test(held ?? ""));
    },
    /** The code of each expression that is the own scope, or an open name in it, through a constant. */
    uses() {
      const uses = [];
      const done = new Set();
      const visit = (node) => {
        // A type is no use. A call or a class with types behind it is a value, but not behind `implements`.
        if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
        if (ts.isExpressionWithTypeArguments(node) ? node.parent.token === ts.SyntaxKind.ImplementsKeyword : ts.isTypeNode(node)) return;
        // A tag gets each value of its template on its own: nothing is joined, the values are visited one by one.
        const joins = (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken);
        if (!done.has(node) && (joins || ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
          if (runs(node, new Set(), done).some((one) => one.constant && OWN_SCOPE.test(one.text))) uses.push(node.getText(source));
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return uses;
    },
  };
}

/** What the tree holds: `places`, the written pieces, and `uses`, the uses of a constant, each as `file: code` -> count. */
export function scanTree(repoRoot = REPO_ROOT) {
  const files = coreFiles(repoRoot).map((rel) => [rel, readFileSync(join(repoRoot, rel), "utf8")]);
  const writers = files.filter(([, text]) => text.includes("cinatra-ai"));
  const declarers = writers.filter(([, text]) => WRITES_SCOPE.test(text));
  const imported = new Map();
  const names = (text, these) => these.some((name) => text.includes(name));
  // A file can pass a constant on under another name, so the files that name a newly found one are read in turn.
  for (let next = declarers; next.length > 0; ) {
    const found = next.flatMap(([rel, text]) => constantsOf(rel, text, imported).exported()).filter(([name]) => !imported.has(name));
    for (const [name, held] of found) imported.set(name, held);
    next = found.length > 0 ? files.filter(([, text]) => text.includes("export") && names(text, found.map(([name]) => name))) : [];
  }
  const readers = files.filter(([, text]) => WRITES_SCOPE.test(text) || names(text, [...imported.keys()]));
  const counted = (these, codes) => {
    const found = {};
    for (const [rel, text] of these) for (const code of codes(rel, text)) found[`${rel}: ${code}`] = (found[`${rel}: ${code}`] ?? 0) + 1;
    return found;
  };
  return { places: counted(writers, scanSource), uses: counted(readers, (rel, text) => constantsOf(rel, text, imported).uses()) };
}

const SECTIONS = ["places", "uses"];

/** The recorded list: each section `[{ file, code, count, reason }]` -> `file: code` -> count. Throws on a malformed list. */
export function parseList(text) {
  const list = JSON.parse(text);
  const parsed = {};
  for (const section of SECTIONS) {
    if (!Array.isArray(list?.[section])) throw new Error(`it holds no list \`${section}\``);
    const found = (parsed[section] = {});
    for (const { file, code, count, reason } of list[section]) {
      const key = `${file}: ${code}`;
      if (typeof file !== "string" || typeof code !== "string" || !Number.isInteger(count) || count < 1) throw new Error(`a malformed entry: ${key}`);
      if (typeof reason !== "string" || reason.trim() === "") throw new Error(`an entry without a reason: ${key}`);
      if (Object.hasOwn(found, key)) throw new Error(`a double entry: ${key}`);
      found[key] = count;
    }
  }
  return parsed;
}

/**
 * The list on the base. One without the section `uses` is from before the check
 * read the uses: its places are compared, its uses are not known.
 */
function parseBaseList(text) {
  const list = JSON.parse(text);
  if (list?.uses !== undefined) return parseList(text);
  return { ...parseList(JSON.stringify({ ...list, uses: [] })), uses: null };
}

/** What `head` holds more of than `base`. */
const raised = (base, head) => SECTIONS.flatMap((section) => (base[section] ? raisedCounts(base[section], head[section]) : []));

/** The check. Returns the exit code: 0 clean, 1 findings, 2 a list that cannot be read, here or on the base. */
export function main(argv = process.argv.slice(2), { repoRoot = REPO_ROOT, out = console, env = process.env } = {}) {
  const found = scanTree(repoRoot);
  if (argv.includes("--census")) {
    for (const section of SECTIONS) for (const key of Object.keys(found[section]).sort()) out.log(`${section}  ${found[section][key]}  ${key}`);
    return 0;
  }
  let list;
  try {
    list = parseList(readFileSync(join(repoRoot, LIST_REL), "utf8"));
  } catch (err) {
    out.error(`[${GATE}] FAIL: ${LIST_REL} cannot be read: ${err?.message ?? err}`);
    return 2;
  }
  const guard = compareFloorWithBase({ gate: GATE, envVar: BASE_VAR, floorPath: LIST_REL, headFloor: list, parse: parseBaseList, grown: raised, repoRoot, env });
  for (const line of guard.lines) (guard.ok ? out.log : out.error)(line);
  if (guard.status === "unreadable") return 2;
  if (guard.baseFloor?.uses === null) out.log(`[${GATE}] the list on the base is from before the check read the uses of a constant: only the places are compared.`);
  let ok = guard.ok;
  const fresh = raised(list, found);
  const gone = raised(found, list);
  if (fresh.length > 0) {
    ok = false;
    out.error(`[${GATE}] FAIL: core writes its own package scope, or an open name in it, in a new place, itself or through a constant that holds it (recorded -> found):`);
    for (const line of fresh) out.error(`  + ${line}`);
    out.error(`[${GATE}] Treat every package alike. A name for a person comes from src/lib/artifacts/artifact-kind-label.ts or from what the package declares.`);
  }
  if (gone.length > 0) {
    ok = false;
    out.error(`[${GATE}] FAIL: a recorded place is gone; remove its entry from ${LIST_REL} (found -> recorded):`);
    for (const line of gone) out.error(`  - ${line}`);
  }
  if (!ok) return 1;
  out.log(`[${GATE}] OK: ${SECTIONS.map((section) => `${Object.values(found[section]).reduce((sum, count) => sum + count, 0)} recorded ${section}`).join(", ")}, no new one.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main());

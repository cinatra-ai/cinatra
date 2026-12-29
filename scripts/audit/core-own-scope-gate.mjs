/**
 * Own package scope check (cinatra#7871, part of cinatra#5056).
 *
 * THE RULE. Core treats a package the same whoever made it. So core's product
 * code does not write core's own package scope on its own, and no open name in
 * it. It reads what is written, not what is done with it. A use of a constant
 * that holds such a text is read as if the text stood there.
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
import { makeTsResolver } from "./org-write-boundary-gate.mjs";
import { makeContext } from "./tool-handler-boundary-gate.mjs";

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

/** The endings of an import that brings no code: a style sheet, data, a picture, a sound, a film, a font, a text. */
const NO_CODE = /\.(?:css|scss|sass|less|json|ya?ml|sql|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|txt|mdx?|html|wasm|xml|csv|pdf|graphql|gql|mp3|mp4|ogg|wav|webm|eot)(?:\?.*)?$/;
/** The ending of a file of types. */
const TYPES = /\.d\.(?:[^./]+\.)?[cm]?ts$/;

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

/** The reader of the constants of a tree: what a name of a file holds, in the file and through the imports inside core. */
function constantReader(repoRoot) {
  const context = makeContext(repoRoot);
  const checkers = new Map();
  /** The names of one file by TypeScript's own scoping. The file is looked at alone; the imports are followed here. */
  const checkerOf = (rel) => {
    if (!checkers.has(rel)) {
      const source = context.sf(rel);
      const host = {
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
      };
      checkers.set(rel, ts.createProgram([rel], { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, types: [] }, host).getTypeChecker());
    }
    return checkers.get(rel);
  };
  const symbolOf = (rel, name) =>
    ts.isShorthandPropertyAssignment(name.parent) ? checkerOf(rel).getShorthandAssignmentValueSymbol(name.parent) : checkerOf(rel).getSymbolAtLocation(name);
  /** What a name was declared as: the value, where a type is spelled alike. */
  const declaredAs = (symbol) => symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  const isConst = (node) => ts.isVariableDeclaration(node) && node.initializer !== undefined && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0;

  /**
   * The module that a name or a pattern of names is filled with: by its own constant, or
   * by its place in `const [a, b] = await Promise.all([import("..."), import("...")])`.
   */
  const moduleBehind = (rel, declared) => {
    if (isConst(declared)) return moduleOf(rel, declared.initializer);
    const list = declared.parent;
    if (!ts.isBindingElement(declared) || !ts.isArrayBindingPattern(list) || !isConst(list.parent)) return undefined;
    const call = bare(list.parent.initializer);
    const all = ts.isCallExpression(call) && call.expression.getText() === "Promise.all" ? call.arguments[0] : undefined;
    const part = all && ts.isArrayLiteralExpression(all) ? all.elements[list.elements.indexOf(declared)] : undefined;
    return part && moduleOf(rel, part);
  };

  /** The module an expression stands for: `await import("...")`, a namespace import, or a constant that holds one. */
  const moduleOf = (rel, expression) => {
    const node = bare(expression);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) return node.arguments[0].text;
    const declared = ts.isIdentifier(node) ? declaredAs(symbolOf(rel, node)) : undefined;
    if (!declared) return undefined;
    if (ts.isNamespaceImport(declared)) return declared.parent.parent.moduleSpecifier.text;
    return moduleBehind(rel, declared);
  };

  /**
   * The file of core that a specifier stands for, by TypeScript's own resolution with
   * the project's tsconfig.json; null for an outside package, an extension and a file
   * that is no code. A path inside core that leads to no source is an error: read as
   * null, it would pass what the check cannot see.
   */
  let resolve;
  let resolveSource;
  const fileOf = (from, specifier) => {
    resolve ??= makeTsResolver(repoRoot);
    let found = resolve(specifier, join(repoRoot, from));
    if (!found || TYPES.test(found)) {
      // Types written by hand: the value stands in a source, there or elsewhere. This setting makes TypeScript leave out types.
      resolveSource ??= makeTsResolver(repoRoot, { noDtsResolution: true });
      const sourceOf = (path) => resolveSource(path, join(repoRoot, from));
      found = sourceOf(specifier);
      // The settings can name the types themselves: then the source stands beside them.
      if (found && TYPES.test(found)) found = sourceOf(join(repoRoot, found.replace(TYPES, (types) => (/[cm]ts$/.test(types) ? `.${types.at(-3)}js` : ".js"))));
    }
    if (NO_CODE.test(found ?? specifier)) return null;
    if (found) return found.startsWith("extensions/") ? null : found;
    const inside = /^(?:[.#]|@\/)/.test(specifier) || context.packages().has(/^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0]);
    if (inside) throw new Error(`${from}: the import "${specifier}" leads to no file of source code`);
    return null;
  };

  /** The fixed text that a module exports under a name. What is imported or exported as a type is no value and is not followed. */
  const exported = (from, specifier, name, seen) => {
    const rel = specifier === undefined ? null : fileOf(from, specifier);
    return rel ? exportedBy(rel, name, seen) : undefined;
  };
  const exportedBy = (rel, name, seen) => {
    const key = `${rel}#${name}`;
    if (seen.has(key)) return undefined;
    seen = new Set(seen).add(key);
    const stars = [];
    for (const statement of context.sf(rel).statements) {
      if (ts.isVariableStatement(statement) && statement.modifiers?.some((one) => one.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const one of statement.declarationList.declarations) if (ts.isIdentifier(one.name) && one.name.text === name) return declaredText(rel, one, seen);
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const specifier = statement.moduleSpecifier?.text;
        if (!statement.exportClause) stars.push(specifier);
        else if (ts.isNamedExports(statement.exportClause)) {
          const one = statement.exportClause.elements.find((element) => !element.isTypeOnly && element.name.text === name);
          if (one && specifier !== undefined) return exported(rel, specifier, (one.propertyName ?? one.name).text, seen);
          if (one) return declaredText(rel, declaredAs(checkerOf(rel).getExportSpecifierLocalTargetSymbol(one)), seen);
        }
      }
    }
    for (const specifier of stars) {
      const text = exported(rel, specifier, name, seen);
      if (text !== undefined) return text;
    }
    return undefined;
  };

  /** The fixed text of what a name was declared as: a constant, an import, or a name taken out of an imported module. */
  const declaredText = (rel, declared, seen) => {
    if (!declared) return undefined;
    if (isConst(declared)) return fixedText(rel, declared.initializer, seen);
    if (ts.isImportSpecifier(declared) && !ts.isTypeOnlyImportOrExportDeclaration(declared)) return exported(rel, declared.parent.parent.parent.moduleSpecifier.text, (declared.propertyName ?? declared.name).text, seen);
    if (ts.isBindingElement(declared) && ts.isObjectBindingPattern(declared.parent)) {
      const name = declared.propertyName ?? declared.name;
      return ts.isIdentifier(name) ? exported(rel, moduleBehind(rel, declared.parent.parent), name.text, seen) : undefined;
    }
    return undefined;
  };

  /** The whole of an expression, when all of it is fixed. */
  const fixedText = (rel, expression, seen) => {
    const key = `${rel}@${expression.pos}`;
    if (seen.has(key)) return undefined;
    const read = runs(rel, expression, new Set(seen).add(key));
    return read.length === 1 && !read[0].open ? read[0].text : undefined;
  };

  /**
   * An expression as its runs of fixed text, a constant read as the text it
   * holds. `constant`: a constant that ends in the scope is part of the run.
   * `open`: something that is not fixed stands beside it. `nodes` takes up
   * every node that was read as a part of the expression.
   */
  const runs = (rel, expression, seen, nodes = new Set()) => {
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
        let text;
        if (ts.isIdentifier(node) && isRead(node)) text = declaredText(rel, declaredAs(symbolOf(rel, node)), seen);
        else if (ts.isPropertyAccessExpression(node)) text = exported(rel, moduleOf(rel, node.expression), node.name.text, seen);
        parts.push(text === undefined ? null : { text, constant: ENDS_IN_SCOPE.test(text) });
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
    text: context.text,
    /** The uses in one file: the code of each expression that is the own scope, or an open name in it, through a constant. */
    usesIn(rel) {
      const source = context.sf(rel);
      const uses = [];
      const done = new Set();
      const visit = (node) => {
        // A type is no use. A call or a class with types behind it is a value, but not behind `implements`.
        if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
        if (ts.isExpressionWithTypeArguments(node) ? node.parent.token === ts.SyntaxKind.ImplementsKeyword : ts.isTypeNode(node)) return;
        const joins = ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken);
        if (!done.has(node) && (joins || ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
          if (runs(rel, node, new Set(), done).some((one) => one.constant && OWN_SCOPE.test(one.text))) uses.push(node.getText(source));
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return uses;
    },
    /** The names under which one file exports a text that ends in the scope. */
    exportsOf(rel) {
      const names = [];
      for (const statement of context.sf(rel).statements) {
        if (ts.isVariableStatement(statement)) names.push(...statement.declarationList.declarations.filter((one) => ts.isIdentifier(one.name)).map((one) => one.name.text));
        else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) names.push(...statement.exportClause.elements.filter((one) => !one.isTypeOnly).map((one) => one.name.text));
      }
      return names.filter((name) => ENDS_IN_SCOPE.test(exportedBy(rel, name, new Set()) ?? ""));
    },
  };
}

/** Every use of a constant that holds the scope, as `file: code` -> count. */
function scanUses(repoRoot, files) {
  const reader = constantReader(repoRoot);
  // Read the files that write the scope, then those that write a name under
  // which a file read so far exports it, until no new name comes up.
  const names = new Set(["cinatra-ai"]);
  const read = new Set();
  for (let more = true; more; ) {
    more = false;
    for (const rel of files) {
      if (read.has(rel) || ![...names].some((name) => reader.text(rel).includes(name))) continue;
      read.add(rel);
      for (const name of reader.exportsOf(rel)) names.add(name);
      more = true;
    }
  }
  return counted([...read].sort().flatMap((rel) => reader.usesIn(rel).map((code) => `${rel}: ${code}`)));
}

function counted(keys) {
  const found = {};
  for (const key of keys) found[key] = (found[key] ?? 0) + 1;
  return found;
}

/** What the tree holds: `places`, the written pieces, and `uses`, the uses of a constant, each as `file: code` -> count. */
export function scanTree(repoRoot = REPO_ROOT) {
  const files = coreFiles(repoRoot);
  const places = files.flatMap((rel) => {
    const text = readFileSync(join(repoRoot, rel), "utf8");
    return text.includes("cinatra-ai") ? scanSource(rel, text).map((code) => `${rel}: ${code}`) : [];
  });
  return { places: counted(places), uses: scanUses(repoRoot, files) };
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

/** The check. Returns the exit code: 0 clean, 1 findings, 2 a list or an import of core that cannot be read. */
export function main(argv = process.argv.slice(2), { repoRoot = REPO_ROOT, out = console, env = process.env } = {}) {
  let found;
  try {
    found = scanTree(repoRoot);
  } catch (err) {
    out.error(`[${GATE}] FAIL: core cannot be read: ${err?.message ?? err}`);
    return 2;
  }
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

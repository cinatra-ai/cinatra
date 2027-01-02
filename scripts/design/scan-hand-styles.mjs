#!/usr/bin/env node
// The hand-style inventory (cinatra#6724): styles that a component writes
// itself, where the theme or a stock component must decide.
//
// WHY. The theme holds the values (colours, fonts, corner sizes), but nothing
// stops a component from writing an own size, corner, shadow or frame next to
// them. No theme can reach such a place. This inventory counts the places. The
// committed baseline is a ratchet: no file may gain one, and the numbers go
// down when a page takes the stock component.
//
// Two other checks stay as they are: fixed colours (scan-raw-colors.mjs) and
// the type of titles, that is italic, weight 800 and the display face
// (src/components/__tests__/titles-from-the-theme-6724.test.ts).
//
// COUNTING METHOD:
//   - files: every script file that scan-raw-colors.mjs lists (.ts too, for the
//     constants in it), minus the two `ui` folders and the design fixtures.
//     check-stock-components.mjs compares the stock components of these folders
//     with the registry. The own components in them (`toolbar`,
//     `paginated-table`, `date-picker`, `status-pill`, `download-link`) are not
//     counted here; that is a later change;
//   - a class list is a string or template text. In a JSX attribute a text
//     counts only when the name of the attribute, or of the property that holds
//     it, has "class" in it, or when it stands in `cn()`, in a function or in an
//     element. Words for a person ("Use uppercase letters.") do not count:
//     outside of a class attribute and `cn()` a text is a class list only when
//     it holds a token that can only be a class (with a hyphen, brackets or a
//     variant). In a text of HTML each `class="..."` is a class list of its own,
//     and the rest of the text is none;
//   - one finding is one class token or one style property. A style property
//     counts in each object (`style`, `wrapperStyle`, `tick`) and as an
//     attribute of an svg text, when its value holds a digit or is a keyword of
//     CSS; of a condition, both sides count:
//       size     `text-[11px]`, `fontSize`
//       letters  `uppercase`, `tracking-[0.12em]`, the wide steps of Tailwind
//                (`tracking-wide`, `-wider`, `-widest`), `letterSpacing`,
//                `textTransform`
//       corner   `rounded-[10px]`, `borderRadius`
//       shadow   `shadow-[...]`, `boxShadow`
//     A value that names a token (`var(--...)`) does not count, and `inherit`,
//     `none`, `normal` and 0 do not count (but see `restyle`);
//   - and one finding `frame` is one class list that draws a card by hand: an
//     edge (`border`), a ground (`bg-surface`, `bg-card`, `bg-background`,
//     `bg-popover`, `bg-muted`) and a corner (`rounded-...`) together;
//   - one finding `round` is one class list that draws a circle or a pill by
//     hand: `rounded-full`, centred content, and a ground or an edge;
//   - one finding `restyle` is one stock component whose class attribute gives
//     it another look: a ground, an edge, a corner, a shadow, a type size, a
//     weight or a typeface, also behind a variant (`hover:bg-...`). Its place
//     and its room (width, height, margin, padding, flex, gap), its text colour,
//     `ring-...`, line height, tracking, italic, opacity, `capitalize` and
//     `border-0` do not count. The
//     type sizes are those of Tailwind and each `--text-...` name of theme.css
//     (`text-micro`). A class list that the attribute names is read too: a
//     constant or a function of the file, or one that it imports from a file of
//     this repository. A stock component is one that the file imports from a `ui`
//     folder, in JSX or in `createElement(Badge, { className: "..." })`, which a
//     .ts file writes. `Skeleton` does not count: its shape is given where it is used.
//     Here `shadow-none`, `border-none` and `rounded-[inherit]` count, because
//     they change the look of the component.
//   Not seen:
//     - a class list that a component gets as a property and hands on, or that
//       it gets through a spread or a constant of properties
//       (`<Alert {...status}>`, `createElement(Alert, status)`);
//     - a value that the code puts together from parts, and a negative number in
//       a style object;
//     - a class that stands as a name in an object (`cn({ "bg-card": open })`);
//     - a size with a line height in brackets (`text-[11px]/[1.4]`);
//     - one entry (`LOOKS.on`) of a constant in `Object.freeze(...)`;
//     - a shadow as `drop-shadow-[...]` or `inset-shadow-[...]`;
//     - `style="..."` in a text of HTML, and the CSS in a `<style>` element;
//     - the stock tabs that come from `@cinatra-ai/sdk-ui/tabs`;
//     - a name behind `export * from` or `import * as`;
//     - a frame whose ground is none of the five above (`bg-destructive/10`,
//       `bg-logo-tile`);
//     - an entry reached through a constant (`const meta = META[state]`, then
//       `meta.className`); and names are kept for each file, not for each
//       function.
//   A frame, a circle or a pill is seen only when its whole class list stands in
//   ONE text. It is not seen when the list is put together from several texts (by
//   `cn()`, by `+`, or through two constants) or when a part of it is chosen
//   inside a template text. Examples today: prompt-field.tsx, setup-step-nav.tsx,
//   user-impersonation-panel.tsx, run-surface-rail.tsx, a2ui-surface-renderer.tsx,
//   pending-tool-confirmation-card.tsx, schedule-proposal-card.tsx, app-shell.tsx.
//   So the real numbers of `frame` and `round` are higher than those counted.
//
// BASELINE: scripts/design/baselines/hand-styles.json holds the counts of each
// file by kind. `--check` fails when a count grows, and also when it shrinks
// and the baseline does not follow, so a cleanup shows in the diff.
//
// Usage:
//   node scripts/design/scan-hand-styles.mjs            print the numbers
//   node scripts/design/scan-hand-styles.mjs --list     print every finding
//   node scripts/design/scan-hand-styles.mjs --json     the findings as JSON
//   node scripts/design/scan-hand-styles.mjs --write    write the baseline after a
//                                                       cleanup; refuses growth
//                                                       unless --allow-growth
//   node scripts/design/scan-hand-styles.mjs --check    compare with the baseline
//
// Exit codes: 0 pass, 1 the baseline differs, 2 internal error.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix } from "node:path";

import ts from "typescript";

import { COPY_DIR_REL, UI_DIR_REL } from "./check-stock-components.mjs";
import { listSourceFiles } from "./scan-raw-colors.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const THEME_REL = "packages/design/src/theme.css";
export const BASELINE_REL = "scripts/design/baselines/hand-styles.json";
export const KINDS = Object.freeze(["size", "letters", "corner", "shadow", "frame", "round", "restyle"]);

const SKIP_DIRS = [`${UI_DIR_REL}/`, `${COPY_DIR_REL}/`, "src/app/design-fixtures/"];

export function isScanned(rel) {
  return /\.[jt]sx?$/.test(rel) && !SKIP_DIRS.some((dir) => rel.startsWith(dir));
}

/** The class without its variants (`md:`, `[&_h1]:`) and without `!`. */
export function bareClass(token) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    const sign = token[i];
    if (sign === "[" || sign === "(") depth += 1;
    else if (sign === "]" || sign === ")") depth -= 1;
    else if (sign === ":" && depth === 0 && token[i + 1] !== "/") start = i + 1;
  }
  return token.slice(start).replace(/^!|!$/g, "");
}

/** A token that can only be a class: with a hyphen, brackets or a variant. `uppercase` is also a plain English word. */
const ONLY_A_CLASS = /[a-z0-9]-[a-z0-9[(]|^!?-?\[.+\]|[a-z0-9\])]:[^\s/]/i;

/** The words that a style value can be without a digit in it. `Corner radius` is a label and no value. */
const KEYWORD =
  /^(?:uppercase|lowercase|capitalize|full-width|(?:x{1,3}-|)(?:small|large)|medium|smaller|larger|initial|unset|revert|revert-layer)$/;

const byHand = (value) => !/var\(--|^\(?--/.test(value) && !/^(?:inherit|none|normal|0(?:px|rem|em)?)$/.test(value);

/** The names of the type sizes that the theme adds to those of Tailwind (`text-micro`). */
const THEME_SIZES = [...readFileSync(join(ROOT, THEME_REL), "utf8").matchAll(/^\s*--text-([a-z0-9]+(?:-[a-z0-9]+)*)\s*:/gm)].map((match) => match[1]);
const SIZE_NAMES = new Set(["xs", "sm", "base", "lg", "xl", ...THEME_SIZES]);

const LENGTH = /^-?[\d.]+(?:[a-z]+|%)$|^(?:calc|clamp|min|max)\(/;

/** The value of a type size in brackets, or null: `text-[11px]`, `text-[length:...]`. */
function bracketSize(name) {
  const value = /^text-(?:\[(.*)\]|\((length:.*)\))(?:\/.+)?$/.exec(name);
  if (!value) return null;
  const text = value[1] ?? value[2];
  if (text.startsWith("length:")) return text.slice("length:".length);
  return LENGTH.test(text) ? text : null;
}

/** Does the class set a type size, by name or by value? */
export function isSizeClass(name) {
  const named = /^text-([a-z0-9-]+)(?:\/.+)?$/.exec(name)?.[1];
  if (named !== undefined) return SIZE_NAMES.has(named) || /^\dxl$/.test(named);
  const value = bracketSize(name);
  return value !== null && value !== "inherit";
}

const STYLE_KINDS = { "font-size": "size", "letter-spacing": "letters", "text-transform": "letters", "border-radius": "corner", "box-shadow": "shadow" };
const cssName = (name) => name.replace(/^["']|["']$/g, "").replace(/[A-Z]/g, (sign) => `-${sign.toLowerCase()}`);

/** The kind of one class token, or null. */
export function kindOfClass(token) {
  const name = bareClass(token);
  if (/^(?:uppercase|tracking-wid(?:e|er|est))$/.test(name)) return "letters";
  const property = /^\[([a-z-]+):(.*)\]$/.exec(name);
  if (property) return byHand(property[2]) ? (STYLE_KINDS[property[1]] ?? null) : null;
  const size = bracketSize(name);
  if (size !== null) return byHand(size) ? "size" : null;
  const value = name.match(/-\[(.*)\]$/)?.[1];
  if (value === undefined || !byHand(value)) return null;
  if (/^-?tracking-\[/.test(name)) return "letters";
  if (/^rounded(?:-(?:[tblrse]{1,2}))?-\[/.test(name)) return "corner";
  if (/^shadow-\[/.test(name)) return "shadow";
  return null;
}

/** Does one class list draw an edge, a ground and a corner together? */
export function isFrame(classList) {
  const names = classList.split(/\s+/).filter((token) => !/:/.test(token));
  return (
    names.some((name) => /^border(?:-[2-8])?$/.test(name)) &&
    names.some((name) => /^bg-(?:surface|card|background|popover|muted)(?:-[a-z]+)*(?:\/\d+)?$/.test(name)) &&
    names.some((name) => /^rounded(?:-|$)/.test(name) && name !== "rounded-none" && name !== "rounded-full")
  );
}

/** Does one class list draw a circle or a pill with centred content? */
export function isRound(classList) {
  const names = classList.split(/\s+/).filter((token) => !/:/.test(token));
  return (
    names.includes("rounded-full") &&
    names.some((name) => /^(?:items-center|place-items-center|place-content-center)$/.test(name)) &&
    names.some((name) => /^(?:bg-(?!transparent$|clip-)|border(?:-[2-8])?$)/.test(name))
  );
}

const LOOK =
  /^(?:bg-(?!clip-)|border(?!-(?:0|collapse|separate|spacing.*)$)(?:-|$)|rounded(?:-|$)|shadow(?:-|$)|font-|\[(?:background|border|box-shadow|font)[a-z-]*:)/;

/** Does one class token give a component another look? */
export function isLook(token) {
  const name = bareClass(token);
  return LOOK.test(name) || isSizeClass(name);
}

/** The names that a file imports from a folder of stock components. */
function stockNames(file) {
  const names = new Set();
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !/(?:^|\/)ui\/[a-z-]+$/.test(node.moduleSpecifier.text)) continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const one of bindings.elements) if ((one.propertyName ?? one.name).text !== "Skeleton") names.add(one.name.text);
    }
  }
  return names;
}

const parse = (source, fileName) =>
  ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, /\.[jt]s$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.TSX);

/** What each name of a file stands for: the value of a constant, or the body of a function. */
function valuesOf(file) {
  const values = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) values.set(node.name.text, node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name && node.body) values.set(node.name.text, node.body);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return values;
}

/** The file and the name behind each name that a file imports, or exports again, from a file of the repository. */
function importsOf(file, load) {
  const names = new Map();
  for (const node of file.statements) {
    const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : ts.isExportDeclaration(node) ? node.exportClause : null;
    if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) || !node.moduleSpecifier) continue;
    if (/(?:^|\/)ui\/[a-z-]+$/.test(node.moduleSpecifier.text)) continue;
    for (const one of bindings.elements) {
      names.set(one.name.text, { from: () => load(node.moduleSpecifier.text, file.fileName), name: (one.propertyName ?? one.name).text });
    }
  }
  return names;
}

const CLASS_CALL = /^(?:cn|cx|clsx|cva|tv|twMerge|twJoin)$/;
const isText = (node) => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);
/** The text of a literal; the fixed parts of a template are one class list. */
const textOf = (node) =>
  ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ") : node.text;
/** Words for a person ("Use uppercase letters.") and not a class list. A `!` at the end of a word is no sign of a
 *  sentence: it also stands at the end of a class (`rounded-lg!`). */
const isSentence = (text) => /(?:^|\s)[A-Z][a-z]*(?:\s|$)|[a-z][.,?](?:\s|$)/.test(text);
/** The class lists in a text of HTML, one for each `class="..."`, or null when the text is no HTML. */
const htmlLists = (text) => {
  const lists = [...text.matchAll(/\sclass="([^"]*)"/g)].map((match) => match[1]);
  return lists.length > 0 ? lists : null;
};
/** The value without `as const`, `satisfies ...` and round brackets. */
const plain = (node) =>
  node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) ? plain(node.expression) : node;

/**
 * Each finding of one source text. `load(specifier, fileName)` gives the text
 * of an imported file as `{ source, fileName }`, or null.
 */
export function findHandStyles(source, fileName = "sample.tsx", load = () => null) {
  const file = parse(source, fileName);
  const findings = [];
  const stock = stockNames(file);
  const add = (node, kind, literal) =>
    findings.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, literal });
  /** `sure` says that the text is a class list: it stands in a class attribute or in `cn()`. */
  const readTokens = (node, text, sure) => {
    const lists = htmlLists(text);
    if (lists) return lists.forEach((list) => readTokens(node, list, true));
    if (isSentence(text)) return undefined;
    const tokens = text.split(/\s+/);
    if (!sure && !tokens.some((token) => ONLY_A_CLASS.test(token))) return undefined;
    for (const token of tokens) {
      const kind = token ? kindOfClass(token) : null;
      if (kind) add(node, kind, token);
    }
    if (isFrame(text)) add(node, "frame", text.trim().replace(/\s+/g, " "));
    if (isRound(text)) add(node, "round", text.trim().replace(/\s+/g, " "));
    return undefined;
  };

  /** The value of a style property: a text or a number, and both sides of a condition. */
  const readStyle = (property, value) => {
    if (ts.isConditionalExpression(value)) return [value.whenTrue, value.whenFalse].forEach((side) => readStyle(property, side));
    if (ts.isBinaryExpression(value)) {
      const sides = { "||": [value.left, value.right], "??": [value.left, value.right], "&&": [value.right] };
      return (sides[value.operatorToken.getText(file)] ?? []).forEach((side) => readStyle(property, side));
    }
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isJsxExpression(value)) {
      return value.expression && readStyle(property, value.expression);
    }
    const holder = value.parent && ts.isPropertyAssignment(value.parent) ? value.parent : value;
    const isValue = ts.isNumericLiteral(value) || (ts.isStringLiteralLike(value) && (/\d/.test(value.text) || KEYWORD.test(value.text)));
    if (isValue && byHand(value.text)) {
      add(holder, STYLE_KINDS[property], holder === value ? `${property}: ${value.getText(file)}` : holder.getText(file));
    }
    return undefined;
  };

  /** What a name stands for, and the file it stands in, also through an import, or null. */
  const behind = (name, scope, steps = 0) => {
    const imported = scope.imports.get(name);
    if (!imported) return scope.values.has(name) ? { value: scope.values.get(name), scope } : null;
    const other = steps < 9 ? imported.from() : null;
    return other ? behind(imported.name, scopeOf(parse(other.source, other.fileName)), steps + 1) : null;
  };
  /** The look that a class attribute gives, also through a constant, a function or an import. */
  const looksOf = (root) => {
    const looks = [];
    const seen = new Set();
    const read = (part, scope) => {
      if (isText(part)) looks.push(...textOf(part).split(/\s+/).filter((token) => token && isLook(token)));
      if (ts.isConditionalExpression(part)) return [part.whenTrue, part.whenFalse].forEach((side) => read(side, scope));
      if (ts.isBinaryExpression(part)) {
        const sign = part.operatorToken.getText(scope.file);
        if (sign === "&&") return read(part.right, scope);
        if (!["||", "??", "+"].includes(sign)) return undefined;
      }
      if (ts.isPropertyAccessExpression(part) && ts.isIdentifier(part.expression)) {
        // `CLASSES.row` is one entry of the constant.
        const found = behind(part.expression.text, scope);
        const object = plain(found?.value);
        const entry =
          object && ts.isObjectLiteralExpression(object)
            ? object.properties.find((one) => ts.isPropertyAssignment(one) && one.name.text === part.name.text)
            : undefined;
        return entry && !seen.has(entry) ? (seen.add(entry), read(entry.initializer, found.scope)) : undefined;
      }
      if (ts.isPropertyAssignment(part)) return read(part.initializer, scope);
      if (ts.isIdentifier(part)) {
        if (CLASS_CALL.test(part.text)) return undefined;
        const found = behind(part.text, scope);
        if (!found || seen.has(found.value)) return undefined;
        seen.add(found.value);
        return read(found.value, found.scope);
      }
      return ts.forEachChild(part, (child) => read(child, scope));
    };
    read(root, scopeOf(file));
    return looks;
  };
  const scopes = new Map();
  const scopeOf = (one) => {
    if (!scopes.has(one.fileName)) scopes.set(one.fileName, { file: one, values: valuesOf(one), imports: importsOf(one, load) });
    return scopes.get(one.fileName);
  };
  const readRestyle = (node, tag, properties = []) => {
    const name = tag?.getText(file);
    if (!stock.has(name)) return;
    const attribute = properties.find((one) => one.name && /^["']?className["']?$/.test(one.name.getText(file)));
    const value = attribute && ts.isShorthandPropertyAssignment(attribute) ? attribute.name : attribute?.initializer;
    if (!value) return;
    const looks = looksOf(value);
    if (looks.length > 0) add(node, "restyle", `<${name}> ${looks.join(" ")}`);
  };

  /** `reads` is "no" in an attribute that holds no class list, "sure" in a class attribute and in `cn()`, and "maybe"
   *  everywhere else: there a text can be a class list or words. */
  const visit = (node, reads) => {
    if (ts.isTypeNode(node)) return undefined;
    let inside = reads;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) readRestyle(node, node.tagName, node.attributes.properties);
    if (ts.isCallExpression(node) && /^(?:React\.)?createElement$/.test(node.expression.getText(file))) {
      readRestyle(node, node.arguments[0], plain(node.arguments[1])?.properties);
    }
    if (ts.isJsxAttribute(node) || (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name))) {
      const name = cssName(node.name.getText(file));
      if (STYLE_KINDS[name] && node.initializer) return readStyle(name, node.initializer);
      if (/class/i.test(name)) inside = "sure";
      else if (ts.isJsxAttribute(node)) inside = "no";
    } else if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      inside = "maybe";
    } else if (ts.isFunctionLike(node) && reads === "no") {
      inside = "maybe";
    } else if (ts.isCallExpression(node) && CLASS_CALL.test(node.expression.getText(file))) {
      inside = "sure";
    }
    if (isText(node)) {
      if (reads !== "no") readTokens(node, textOf(node), reads === "sure");
      if (ts.isTemplateExpression(node)) node.templateSpans.forEach((span) => visit(span.expression, reads));
      return undefined;
    }
    return ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(file, "maybe");
  return findings.sort((a, b) => a.line - b.line);
}

const QUICK =
  /\/ui\/|text-[[(]|uppercase|tracking-\[|rounded|shadow-\[|font-?size|letter-?spacing|text-?transform|border-?radius|box-?shadow/i;

/** Gives the source of an imported file of the repository: a relative path, `@/...` or a workspace package. */
function loaderOf(repoRoot) {
  const read = (rel) => {
    for (const end of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      const path = join(repoRoot, rel + end);
      if (/\.[jt]sx?$/.test(path) && existsSync(path)) return { source: readFileSync(path, "utf8"), fileName: rel + end };
    }
    return null;
  };
  return (specifier, from) => {
    if (specifier.startsWith(".")) return read(posix.join(posix.dirname(from), specifier));
    if (specifier.startsWith("@/")) return read(`src/${specifier.slice(2)}`);
    const [, name, entry] = /^@cinatra-ai\/([^/]+)(?:\/(.+))?$/.exec(specifier) ?? [];
    const manifest = join(repoRoot, "packages", name ?? "", "package.json");
    if (!name || !existsSync(manifest)) return null;
    const target = JSON.parse(readFileSync(manifest, "utf8")).exports?.[entry ? `./${entry}` : "."];
    const path = typeof target === "string" ? target : target?.default;
    return path ? read(posix.join("packages", name, path)) : null;
  };
}

/** `{ totals, files, findings }`; a file without a finding is left out. */
export function inventory(repoRoot = ROOT) {
  const totals = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  const files = {};
  const findings = [];
  const load = loaderOf(repoRoot);
  for (const rel of listSourceFiles(repoRoot).filter(isScanned)) {
    const path = join(repoRoot, rel);
    if (!existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    if (!QUICK.test(source)) continue;
    const found = findHandStyles(source, rel, load);
    if (found.length === 0) continue;
    const counts = {};
    for (const kind of KINDS) {
      const count = found.filter((f) => f.kind === kind).length;
      if (count > 0) counts[kind] = count;
      totals[kind] += count;
    }
    files[rel] = counts;
    for (const f of found) findings.push({ file: rel, ...f });
  }
  return { totals, files, findings };
}

export function baselineDocument(inv) {
  return {
    _doc:
      "The hand-style inventory (cinatra#6724): for each script file the places where a component writes a type size, " +
      "capitals or letter spacing, a corner, a shadow, a whole card frame or a circle itself, or gives a stock component " +
      "another look. Shrink-only: " +
      "`node scripts/design/scan-hand-styles.mjs --check` fails when a count grows and when this file is stale; " +
      "`--write` refreshes it after a cleanup. The counting method is in the script header.",
    totals: inv.totals,
    files: inv.files,
  };
}

/** Each count that grew, and each one that shrank while the baseline did not follow. */
export function compareWithBaseline(inv, baseline) {
  const out = [];
  const names = new Set([...Object.keys(baseline.files ?? {}), ...Object.keys(inv.files)]);
  for (const rel of [...names].sort()) {
    for (const kind of KINDS) {
      const was = baseline.files?.[rel]?.[kind] ?? 0;
      const now = inv.files[rel]?.[kind] ?? 0;
      if (now !== was) out.push({ change: now > was ? "grew" : "shrank", file: rel, kind, was, now });
    }
  }
  for (const kind of KINDS) {
    const was = baseline.totals?.[kind] ?? 0;
    const now = inv.totals[kind];
    if (now !== was) out.push({ change: now > was ? "grew" : "shrank", file: "(total)", kind, was, now });
  }
  return out;
}

const HINT = {
  size: "take a size of the scale (text-xs, text-sm, text-base)",
  letters: "write the words as they are read; the theme decides on capitals and spacing (the label utilities of theme.css)",
  corner: "take a corner of the theme (rounded-md, rounded-lg, rounded-2xl)",
  shadow: "take a shadow of the theme (shadow-xs, shadow-sm)",
  frame: "take the stock Card, Item, Alert or Empty",
  round: "take the stock Avatar or Badge",
  restyle: "take a variant or a size of the component; if none fits, the theme must decide",
};

function main() {
  const args = new Set(process.argv.slice(2));
  const inv = inventory(ROOT);
  if (args.has("--json")) {
    process.stdout.write(`${JSON.stringify(inv, null, 2)}\n`);
    return;
  }
  const summary = `${KINDS.map((kind) => `${kind} ${inv.totals[kind]}`).join(", ")} in ${Object.keys(inv.files).length} files`;
  const path = join(ROOT, BASELINE_REL);
  const report = (changes) => changes.forEach((c) => console.error(`[scan-hand-styles] ${c.change.toUpperCase()} ${c.file} (${c.kind}): ${c.was} -> ${c.now}`));
  if (args.has("--write")) {
    if (!args.has("--allow-growth") && existsSync(path)) {
      const grew = compareWithBaseline(inv, JSON.parse(readFileSync(path, "utf8"))).filter((c) => c.change === "grew");
      if (grew.length > 0) {
        report(grew);
        console.error("The inventory grew; --write refuses to record it.");
        process.exit(1);
      }
    }
    writeFileSync(path, `${JSON.stringify(baselineDocument(inv), null, 2)}\n`);
    console.log(`[scan-hand-styles] wrote ${BASELINE_REL}: ${summary}`);
    return;
  }
  if (args.has("--check")) {
    const changes = compareWithBaseline(inv, JSON.parse(readFileSync(path, "utf8")));
    if (changes.length === 0) {
      console.log(`[scan-hand-styles] PASS: ${summary}, equal to the baseline`);
      return;
    }
    report(changes);
    for (const kind of new Set(changes.filter((c) => c.change === "grew" && c.file !== "(total)").map((c) => c.kind))) {
      console.error(`A component gained a style of the kind "${kind}": ${HINT[kind]}.`);
    }
    if (changes.some((c) => c.change === "shrank")) {
      console.error("The inventory shrank: run `node scripts/design/scan-hand-styles.mjs --write` and commit the baseline.");
    }
    process.exit(1);
  }
  if (args.has("--list")) for (const f of inv.findings) console.log(`${f.file}:${f.line}  (${f.kind})  ${f.literal}`);
  console.log(`[scan-hand-styles] ${summary}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (err) {
    console.error("[scan-hand-styles] FAIL: internal error:", err?.message ?? err);
    process.exit(2);
  }
}

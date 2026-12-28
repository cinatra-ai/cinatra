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
//   - files: every .tsx file that scan-raw-colors.mjs lists, minus the stock
//     components (check-stock-components.mjs compares them with the registry)
//     and the design fixtures;
//   - a class list is a string or template text; of the JSX attributes only
//     the ones with "class" in their name, and the properties of `style`;
//   - one finding is one class token or one style property:
//       size     `text-[11px]`, `fontSize`
//       letters  `uppercase`, `tracking-[0.12em]`, `letterSpacing`,
//                `textTransform`
//       corner   `rounded-[10px]`, `borderRadius`
//       shadow   `shadow-[...]`, `boxShadow`
//     A value that names a token (`var(--...)`) does not count, and `inherit`,
//     `none`, `normal` and 0 do not count;
//   - and one finding `frame` is one class list that draws a card by hand: an
//     edge (`border`), a ground (`bg-surface`, `bg-card`, `bg-background`,
//     `bg-popover`, `bg-muted`) and a corner (`rounded-...`) together.
//   A class list that `cn()` joins from several strings counts as several
//   lists, so a frame spread over them is not seen;
//   - one finding `round` is one class list that draws a circle or a pill by
//     hand: `rounded-full`, centred content, and a ground or an edge;
//   - one finding `restyle` is one stock component whose class attribute gives
//     it another look: a ground, an edge, a corner, a shadow, a type size, a
//     weight or a typeface, also behind a variant (`hover:bg-...`). Its place
//     and its room (width, margin, padding, flex, gap) and its text colour do
//     not count. A stock component is one that the file imports from a `ui`
//     folder. `Skeleton` does not count: its shape is given where it is used.
//
// BASELINE: scripts/design/baselines/hand-styles.json holds the counts of each
// file by kind. `--check` fails when a count grows, and also when it shrinks
// and the baseline does not follow, so a cleanup shows in the diff.
//
// Usage:
//   node scripts/design/scan-hand-styles.mjs            print the numbers
//   node scripts/design/scan-hand-styles.mjs --list     print every finding
//   node scripts/design/scan-hand-styles.mjs --write    write the baseline after a
//                                                       cleanup; refuses growth
//                                                       unless --allow-growth
//   node scripts/design/scan-hand-styles.mjs --check    compare with the baseline
//
// Exit codes: 0 pass, 1 the baseline differs, 2 internal error.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import ts from "typescript";

import { COPY_DIR_REL, UI_DIR_REL } from "./check-stock-components.mjs";
import { listSourceFiles } from "./scan-raw-colors.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const BASELINE_REL = "scripts/design/baselines/hand-styles.json";
export const KINDS = Object.freeze(["size", "letters", "corner", "shadow", "frame", "round", "restyle"]);

const SKIP_DIRS = [`${UI_DIR_REL}/`, `${COPY_DIR_REL}/`, "src/app/design-fixtures/"];

export function isScanned(rel) {
  return rel.endsWith(".tsx") && !SKIP_DIRS.some((dir) => rel.startsWith(dir));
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

const byHand = (value) => !/var\(--|^\(?--/.test(value) && !/^(?:inherit|none|normal|0(?:px|rem|em)?)$/.test(value);

/** The kind of one class token, or null. */
export function kindOfClass(token) {
  const name = bareClass(token);
  if (name === "uppercase") return "letters";
  const value = name.match(/-\[(.*)\]$/)?.[1];
  if (value === undefined || !byHand(value)) return null;
  if (/^text-\[(?:length:)?-?[\d.]+(?:px|rem|em)\]$/.test(name)) return "size";
  if (/^-?tracking-\[/.test(name)) return "letters";
  if (/^rounded(?:-(?:[tblrse]{1,2}))?-\[/.test(name)) return "corner";
  if (/^shadow-\[/.test(name)) return "shadow";
  return null;
}

const STYLE_KINDS = { fontSize: "size", letterSpacing: "letters", textTransform: "letters", borderRadius: "corner", boxShadow: "shadow" };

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
  /^(?:bg-(?!clip-)|border(?!-(?:0|collapse|separate|spacing.*)$)(?:-|$)|rounded(?:-|$)|shadow(?:-|$)|font-|text-(?:xs|sm|base|lg|\d?xl|\[[\d.]|(?:badge|page-title|label|caption)(?:-|$)))/;

/** Does one class token give a component another look? */
export function isLook(token) {
  return LOOK.test(bareClass(token));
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

/** Each finding of one source text. */
export function findHandStyles(source, fileName = "sample.tsx") {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings = [];
  const stock = stockNames(file);
  const add = (node, kind, literal) =>
    findings.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, literal });
  const readTokens = (node, text) => {
    for (const token of text.split(/\s+/)) {
      const kind = token ? kindOfClass(token) : null;
      if (kind) add(node, kind, token);
    }
    if (isFrame(text)) add(node, "frame", text.trim().replace(/\s+/g, " "));
    if (isRound(text)) add(node, "round", text.trim().replace(/\s+/g, " "));
  };
  const readStyle = (node) => {
    if (ts.isPropertyAssignment(node) && !ts.isComputedPropertyName(node.name)) {
      const kind = STYLE_KINDS[node.name.getText(file).replace(/^["']|["']$/g, "")];
      const value = node.initializer;
      const text = ts.isStringLiteralLike(value) ? value.text : value.getText(file);
      if (kind && (ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)) && byHand(text)) {
        add(node, kind, node.getText(file));
      }
    }
    ts.forEachChild(node, readStyle);
  };
  const readRestyle = (node) => {
    const name = node.tagName.getText(file);
    if (!stock.has(name)) return;
    const attribute = node.attributes.properties.find((one) => ts.isJsxAttribute(one) && one.name.getText(file) === "className");
    if (!attribute?.initializer) return;
    const looks = [];
    const read = (part) => {
      const texts = ts.isTemplateExpression(part)
        ? [part.head.text, ...part.templateSpans.map((span) => span.literal.text)]
        : ts.isStringLiteralLike(part)
          ? [part.text]
          : [];
      for (const text of texts) looks.push(...text.split(/\s+/).filter((token) => token && isLook(token)));
      ts.forEachChild(part, read);
    };
    read(attribute.initializer);
    if (looks.length > 0) add(node, "restyle", `<${name}> ${looks.join(" ")}`);
  };
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) readRestyle(node);
    if (ts.isJsxAttribute(node) && node.initializer) {
      const name = node.name.getText(file);
      if (name === "style") return readStyle(node.initializer);
      if (ts.isStringLiteral(node.initializer)) {
        if (/class/i.test(name)) readTokens(node, node.initializer.text);
        return undefined;
      }
    }
    if (ts.isTemplateExpression(node)) {
      // The fixed parts of a template are one class list.
      readTokens(node, [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" "));
      node.templateSpans.forEach((span) => visit(span.expression));
      return undefined;
    }
    if (ts.isStringLiteralLike(node)) readTokens(node, node.text);
    return ts.forEachChild(node, visit);
  };
  visit(file);
  return findings.sort((a, b) => a.line - b.line);
}

const QUICK = /\/ui\/|text-\[|uppercase|tracking-\[|rounded|shadow-\[|fontSize|letterSpacing|textTransform|borderRadius|boxShadow/;

/** `{ totals, files, findings }`; a file without a finding is left out. */
export function inventory(repoRoot = ROOT) {
  const totals = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  const files = {};
  const findings = [];
  for (const rel of listSourceFiles(repoRoot).filter(isScanned)) {
    const path = join(repoRoot, rel);
    if (!existsSync(path)) continue;
    const source = readFileSync(path, "utf8");
    if (!QUICK.test(source)) continue;
    const found = findHandStyles(source, rel);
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
      "The hand-style inventory (cinatra#6724): for each .tsx file the places where a component writes a type size, " +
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
  letters: "write the words as they are read; the theme decides on capitals and spacing",
  corner: "take a corner of the theme (rounded-md, rounded-lg, rounded-2xl)",
  shadow: "take a shadow of the theme (shadow-xs, shadow-sm)",
  frame: "take the stock Card, Item, Alert or Empty",
  round: "take the stock Avatar or Badge",
  restyle: "take a variant or a size of the component; if none fits, the theme must decide",
};

function main() {
  const args = new Set(process.argv.slice(2));
  const inv = inventory(ROOT);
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

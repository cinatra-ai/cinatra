#!/usr/bin/env node
// See core-app-address-gate.md for scope and limits.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { PRODUCT_ROOTS, parseSource, routeEntryFiles, walkProductFiles } from "../ci/core-extension-border-gate.mjs";
import { coreProduct, testOnlyFiles } from "./capability-lookup-gate.mjs";
import { compareFloorWithBase, introducesList } from "./lib/floor-base-guard.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LIST = "scripts/audit/core-app-address-gate.recorded.json";
const GATE = "scripts/audit/core-app-address-gate.mjs";
const CONFIG = "next.config.ts";
const GENERATED = "src/lib/generated/";
const STAGE = 1;
const LINK_KEYS = new Set(["href", "url"]);
const read = (root, file) => readFileSync(join(root, file), "utf8");
const posix = (path) => path.split(sep).join("/");

function unwrap(node) {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node))) node = node.expression;
  return node;
}

/** The array that `node` holds: written as it is, in `new Set([...])` or in `Object.freeze([...])`. */
function arrayOf(node) {
  node = unwrap(node);
  if (node && ts.isNewExpression(node) && node.expression.getText() === "Set") node = unwrap(node.arguments?.[0]);
  else if (node && ts.isCallExpression(node) && node.expression.getText() === "Object.freeze") return arrayOf(node.arguments[0]);
  return node && ts.isArrayLiteralExpression(node) ? node : null;
}

/** A list of addresses holds texts; a name, a spread and a template with a substitution beside them are not
 *  read. Any other element (a call, for example) makes it another kind of list, such as one of file paths. */
const isListElement = (node) => ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isIdentifier(node) || ts.isSpreadElement(node);

const isAddress = (text) => /^\/(?!\/)\S*$/.test(text);
const isJoinedNames = (text) => /^\/?[\w.-]+(?:\/[\w.-]+)*(?:\|\/?[\w.-]+(?:\/[\w.-]+)*)+$/.test(text);

/**
 * The app addresses that the lists of one file name. `form` is "list" for a top-level constant and
 * "link" for the `href` or `url` of an object in an array; `name` is the constant or the property.
 */
export function addresses(file, text) {
  const source = parseSource(file, text);
  const found = [];
  const add = (form, name, node, address) =>
    found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, form, name, address });

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name)) continue;
      const elements = arrayOf(initializer)?.elements.map(unwrap) ?? [];
      const texts = elements.filter(ts.isStringLiteralLike);
      if (elements.every(isListElement) && texts.every((node) => isAddress(node.text))) for (const node of texts) add("list", name.text, node, node.text);
      const value = unwrap(initializer);
      if (value && ts.isStringLiteralLike(value) && /routes?$/i.test(name.text) && isJoinedNames(value.text)) {
        for (const part of value.text.split("|")) add("list", name.text, value, part.startsWith("/") ? part : `/${part}`);
      }
    }
  }

  const visit = (node) => {
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements.map(unwrap).filter(ts.isObjectLiteralExpression)) {
        for (const property of element.properties) {
          if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) continue;
          const value = unwrap(property.initializer);
          if (LINK_KEYS.has(property.name.text) && ts.isStringLiteralLike(value) && isAddress(value.text)) {
            add("link", property.name.text, value, value.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// A served address is a list of parts: `{ text }` is one fixed segment, `{ any: "one" }` one segment of
// any text, `{ any: "some" }` one or more, `{ any: "all" }` none or more.
const segments = (address) => address.replace(/[?#].*$/, "").split("/").filter(Boolean);

/** The address of a `page` or `route` file, or null when no address opens it. */
export function routeParts(file) {
  const parts = [];
  for (const folder of dirname(file).split("/").slice(2)) {
    if (folder.startsWith("_") || /^\(\.+\)/.test(folder)) return null;
    if (/^\(.*\)$/.test(folder) || folder.startsWith("@")) continue;
    if (/^\[\[\.\.\..+\]\]$/.test(folder)) parts.push({ any: "all" });
    else if (/^\[\.\.\..+\]$/.test(folder)) parts.push({ any: "some" });
    else if (/^\[.+\]$/.test(folder)) parts.push({ any: "one" });
    else parts.push({ text: folder });
  }
  return parts;
}

/** The addresses that the redirects and rewrites of the framework configuration take. Every form is
 *  read, or it fails by name: a redirect left out in silence would make its address look dead. */
export function configuredParts(text) {
  const source = parseSource(CONFIG, text);
  const out = [];
  const refuse = (what) => { throw new Error(`${CONFIG}: cannot read ${what}`); };
  const keyOf = ({ name }) => name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;

  const partsOf = (address) => {
    const written = address.split("/").filter(Boolean);
    return written.map((segment, index) => {
      const [, repeat] = /^:\w+([*+]?)$/.exec(segment) ?? [];
      if (repeat === "") return { any: "one" };
      if (repeat && index === written.length - 1) return { any: repeat === "*" ? "all" : "some" };
      if (/[:*+?(){}]/.test(segment)) refuse(`the source ${address}`);
      return { text: segment };
    });
  };

  const entries = (node) => {
    node = unwrap(node);
    if (ts.isAwaitExpression(node) || ts.isSpreadElement(node)) entries(node.expression);
    else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(entries);
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(entries);
    else if (ts.isObjectLiteralExpression(node)) {
      const given = node.properties.find((property) => keyOf(property) === "source");
      if (!given) {
        // The parts of the rewrites: `{ beforeFiles: [...], afterFiles: [...] }`.
        for (const property of node.properties) {
          if (!ts.isPropertyAssignment(property)) refuse(`the redirects in ${property.getText(source)}`);
          entries(property.initializer);
        }
        return;
      }
      const value = ts.isPropertyAssignment(given) ? unwrap(given.initializer) : given;
      if (!ts.isStringLiteralLike(value)) refuse(`the source ${value.getText(source)}`);
      out.push(partsOf(value.text));
    } else refuse(`the redirects in ${node.getText(source)}`);
  };
  const returned = (node) => {
    if (ts.isReturnStatement(node)) { if (node.expression) entries(node.expression); }
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, returned);
  };
  const visit = (node) => {
    if (!ts.isObjectLiteralElementLike(node) || !["redirects", "rewrites"].includes(keyOf(node))) return ts.forEachChild(node, visit);
    const maker = ts.isPropertyAssignment(node) ? unwrap(node.initializer) : node;
    if (ts.isShorthandPropertyAssignment(maker) || !ts.isFunctionLike(maker)) refuse(`the redirects in ${maker.getText(source)}`);
    if (ts.isBlock(maker.body)) ts.forEachChild(maker.body, returned);
    else entries(maker.body);
  };
  visit(source);
  return out;
}

/** The segments of an address. A list may close a start with a wildcard: `/setup/*`, `/setup/:path*`. */
function wantedSegments(address, start) {
  const wanted = segments(address);
  return start && /^(?:\*{1,2}|:\w+\*|\(\.\*\))$/.test(wanted.at(-1) ?? "") ? wanted.slice(0, -1) : wanted;
}

/** True when `address` is served; with `start`, also when it is the start of a served address, up to a whole segment. */
export function isServed(address, served, { start = false } = {}) {
  const wanted = wantedSegments(address, start);
  // The framework serves what is below `/_next`; the bare address is only a start.
  if (wanted[0] === "_next") return start || wanted.length > 1;
  return served.some((parts) => {
    for (const [index, part] of parts.entries()) {
      if (part.any === "all") return true;
      if (index === wanted.length) return start;
      if (part.any === "some") return true;
      if (part.text !== undefined && part.text !== wanted[index]) return false;
    }
    return parts.length === wanted.length;
  });
}

/** The addresses of the framework's own files in the root of `src/app`: icons, images for links, `robots`, `sitemap` and `manifest`. */
function metadataParts(root) {
  const written = { robots: "robots.txt", sitemap: "sitemap.xml", manifest: "manifest.webmanifest" };
  return readdirSync(join(root, "src/app")).flatMap((file) => {
    const [, name, code] = /^(favicon|(?:apple-)?icon\d?|(?:opengraph|twitter)-image\d?|robots|sitemap|manifest)\.(?:([jt]sx?)|\w+)$/.exec(file) ?? [];
    return name ? [[{ text: code ? written[name] ?? name : file }]] : [];
  });
}

/** True when the address is a file in `public/`; with `start`, also when it is a folder there. */
function isPublicFile(root, address, start) {
  const path = join(root, "public", ...wantedSegments(address, start));
  return existsSync(path) && (statSync(path).isFile() || (start && path !== join(root, "public")));
}

/** Core's product files with their text. Generated maps are read as the commit holds them: a run with only
 *  the required extensions writes shorter maps into the checkout, and those are not what core ships. */
function* productSources(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const testOnly = testOnlyFiles(root);
  const isRead = (file) => coreProduct(file) && !testOnly.has(file);
  const walked = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir))).map((path) => posix(relative(root, path)));
  for (const file of new Set([...walked, ...routeEntryFiles(root)])) {
    if (!file.startsWith(GENERATED) && isRead(file)) yield [file, read(root, file)];
  }
  for (const file of git("ls-tree", "-r", "--name-only", "-z", "HEAD", "--", GENERATED).split("\0")) {
    if (file && isRead(file)) yield [file, git("show", `HEAD:${file}`)];
  }
}

const findingKey = ({ file, name, address }) => `${file} ${name} ${address}`;

function scan(root) {
  const served = [
    ...routeEntryFiles(root).filter((file) => ["page", "route"].includes(basename(file, extname(file)))).map(routeParts).filter(Boolean),
    ...configuredParts(read(root, CONFIG)),
    ...metadataParts(root),
  ];
  const found = [];
  let total = 0;
  for (const [file, text] of productSources(root)) {
    for (const entry of addresses(file, text)) {
      total += 1;
      const start = entry.form === "list";
      if (!isServed(entry.address, served, { start }) && !isPublicFile(root, entry.address, start)) found.push(entry);
    }
  }
  return { found, total };
}

function recorded(text, base = false) {
  const { stage, entries, notAppAddresses } = JSON.parse(text);
  if (base && Number.isSafeInteger(stage) && stage >= 0 && stage < STAGE) return { stage };
  if (stage !== STAGE || !Array.isArray(entries) || !Array.isArray(notAppAddresses)) {
    throw new Error(`${LIST} needs stage ${STAGE}, entries and notAppAddresses`);
  }
  const filled = (value) => typeof value === "string" && value.trim() !== "";
  const keys = new Set();
  for (const entry of entries) {
    const key = findingKey(entry);
    if (![entry.file, entry.name, entry.address].every(filled) || keys.has(key)) throw new Error(`Invalid or duplicate entry: ${key}`);
    if (!/^cinatra#\d+$/.test(entry.issue ?? "")) throw new Error(`${key} needs an issue (cinatra#<digits>)`);
    if (!base && !filled(entry.reason)) throw new Error(`${key} needs a reason`);
    keys.add(key);
  }
  const elsewhere = new Set();
  for (const entry of base ? [] : notAppAddresses) {
    // A constant is left out whole; a link is left out by its own address.
    const link = LINK_KEYS.has(entry.name);
    const key = link ? findingKey(entry) : `${entry.file} ${entry.name}`;
    if (![entry.file, entry.name].every(filled) || link !== filled(entry.address) || elsewhere.has(key)) {
      throw new Error(`Invalid or duplicate entry in notAppAddresses: ${key}`);
    }
    if (!filled(entry.reason)) throw new Error(`${key} in notAppAddresses needs a reason`);
    elsewhere.add(key);
  }
  return { stage, keys, elsewhere };
}

export function runCheck({ repoRoot = ROOT, env = process.env } = {}) {
  const lines = [];
  try {
    const head = recorded(read(repoRoot, LIST));
    const guard = compareFloorWithBase({
      gate: "core-app-address", envVar: "CORE_APP_ADDRESS_BASE", repoRoot, env,
      floorPath: LIST, headFloor: head, parse: (text) => recorded(text, true),
      grown: (base) => base.stage !== STAGE ? [] : [...head.keys].filter((key) => !base.keys.has(key)),
    });
    const first = guard.status === "unreadable" && guard.ref && introducesList(repoRoot, guard.ref, { list: LIST, script: GATE });
    lines.push(...(first ? ["Introducing the app address gate and list"] : guard.lines));

    const { found, total } = scan(repoRoot);
    const problems = [];
    const unusedKeys = new Set(head.keys);
    const unusedElsewhere = new Set(head.elsewhere);
    for (const entry of found) {
      const key = findingKey(entry);
      const other = entry.form === "link" ? key : `${entry.file} ${entry.name}`;
      if (head.elsewhere.has(other)) unusedElsewhere.delete(other);
      // One entry stands for one place: a second place that names the address is a new finding.
      else if (!unusedKeys.delete(key)) problems.push(`${entry.file}:${entry.line}: ${entry.name} names ${entry.address}, and the app has no page, route or redirect there`);
    }
    for (const key of unusedKeys) problems.push(`Remove ${key} from entries in ${LIST} (no longer found)`);
    for (const key of unusedElsewhere) problems.push(`Remove ${key} from notAppAddresses in ${LIST} (it hides nothing)`);
    lines.push(...problems, `${total} addresses read, ${found.length} without a page, route or redirect, ${head.keys.size} recorded`);
    return { ok: Boolean(first || guard.ok) && !problems.length, lines };
  } catch (error) {
    return { ok: false, lines: [...lines, error.message] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ok, lines } = runCheck();
  for (const line of lines) (ok ? console.log : console.error)(line.startsWith("[") ? line : `[core-app-address] ${line}`);
  process.exitCode = ok ? 0 : 1;
}

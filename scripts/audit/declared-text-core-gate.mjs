#!/usr/bin/env node
// Declared text core gate — stages 1 to 4 (cinatra#4533).
//
// THE RULE. An extension supplies its own user-facing text and core renders
// it. Core code must not spell, word for word, a sentence that a pinned
// extension declares.
//
// WHAT THE GATE READS.
//   CORE SIDE — application code (`src/` and every `packages/*/src`), with the
//     scope and the exemptions of the application border gate (its own
//     `isInScope`, `isExemptFile` and `listScanFiles`; no second list). Each
//     module is parsed with the TypeScript parser; a module that does not
//     parse is a scanner error. The texts read are: a string literal, a
//     template literal without a substitution, and a JSX text, in any
//     position.
//   EXTENSION SIDE — the JSON declarations of every package the two locks and
//     `cinatra.devExtensions` pin (lib/border-words.mjs `pinnedPackageNames`),
//     found under `extensions/` by its manifest name (the produces gate's
//     `discoverExtensionDirs`): `package.json` `description` and every string
//     value under its `cinatra` field; every string value of `cinatra/**/*.json`
//     and of every `*.oas.json` in the package (HITL steps included). A test or
//     fixture path is not read (`isExtensionTestOrFixturePath`: a directory
//     segment `test`, `tests`, `__tests__`, `fixtures`, `__fixtures__`,
//     `__mocks__` or `__stubs__`, or a base name `*.test.json`, `*.spec.json`,
//     `*.fixture.json`, also before `.oas.json`), and neither is `node_modules/`
//     or a dot directory. The package's own `package.json` is always read.
//   EXTENSION CODE (stage 2) — in the same packages, the code files
//     (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) under the package's `src/` and
//     `cinatra/` folders (`isExtensionCodePath`), parsed with the TypeScript
//     parser, with the core side's reading: a string literal, a template
//     literal without a substitution, a JSX text. A test or fixture path is not
//     read (the same `isExtensionTestOrFixturePath`, which also knows the code
//     test forms the pinned tree has: `*.test.ts`, `*.test.tsx`); declaration
//     files (`.d.ts`, `.d.mts`, `.d.cts`) are not read. A code file that does
//     not parse is a scanner error naming it.
//   EXTENSION SKILLS MARKDOWN (stage 3) — in the same packages, every `.md`
//     file under the package's top-level `skills/` folder
//     (`isExtensionSkillPath`: `skills/<skill>/SKILL.md` and its
//     `references/**/*.md`), not a test or fixture path (the directory
//     segments above, or a base name `*.test.md`, `*.spec.md`,
//     `*.fixture.md`). ONLY THE FRONT MATTER is read
//     (`skillFrontMatterTexts`): a file whose first line is `---` opens front
//     matter, closed by the next line `---`. It is parsed with the `yaml`
//     package and must be a key/value mapping; every string value in it, at
//     any depth (`name`, `description`, the strings under `metadata`), is
//     compared WHOLE and as written (whitespace collapsed, as on every side).
//     Front matter that is never closed, does not parse, or is not a mapping
//     is "form not read yet" (a scanner error naming the file). A file
//     without a first line `---` has no front matter and contributes nothing
//     (the `references/` form). The Markdown body is read by stage 4 only.
//   EXTENSION SKILLS MARKDOWN BODY (stage 4) — the same files as stage 3
//     (`extensionSkillFiles`, the test and fixture skips included). ONE unit of
//     the body is read (`skillBodyLineTexts`): THE LEADING SENTENCE OF A PLAIN
//     BODY LINE. The body is every line after the front matter (the whole file
//     when it has none). A plain body line (`isPlainBodyLine`) is a line that
//     (a) is outside a top-level fence, (b) is not blank and has no leading
//     whitespace, (c) does not start with a block marker character (`#`, `>`,
//     `-`, `*`, `+`, `|`, `<`, a backtick, `~`, `=`, or digits followed by `.`
//     or `)`), and (d) contains none of the inline mark characters `*`, `_`, a
//     backtick, `[`, `]`, `<`, `|`, `\`, and (e) is not directly above a Setext
//     underline (the next line: up to three leading spaces, then only `=` or
//     only `-` characters, optional trailing whitespace; any such next line
//     counts, so the line is a heading's text), and (f) STARTS A PARAGRAPH: the
//     line directly before it is blank (empty or whitespace only), or it is
//     the first line of the body (directly after the front matter's closing
//     `---`, or the first line of a file without front matter). A line whose
//     previous line is anything else (a quote line, a list item, a heading, a
//     table row, a fence's closing line, an indented line, another text line)
//     is a lazy continuation or a later line of a paragraph and is not read
//     (never an error). Its whitespace is collapsed (as on
//     every side) and its leading sentence (`leadingSentence`) is the text up to
//     and including the first `.` that a space follows; a line without such a
//     `.` is its own leading sentence. That text is compared WHOLE with core's
//     texts, as a front matter value is; no mark is removed, no line is joined
//     to the next. (Why the leading sentence and not the whole line: the one
//     match in the real tree is core's literal "You are the Cinatra AI
//     assistant.", which the skills Markdown spells as the first sentence of a
//     longer plain line; the whole line equals no core text.)
//     TOP-LEVEL FENCES: a line that starts at column 0 with three or more
//     backticks or tildes (a backtick opener with no further backtick on the
//     line) opens a fence; the next line that starts at column 0 with at least
//     as many of the same character and nothing else after them closes it. The
//     lines between are not read. A fence still open at the end of the file is
//     "form not read yet" (a scanner error naming the file). A fence nested in
//     a quote or a list item needs no handling: its lines start with `>`, a
//     list marker or whitespace, so none of them is a plain body line.
//     NOT READ (a next stage, never an error): headings, quotes, list items,
//     table rows, indented lines, lines with an inline mark, the sentences of a
//     line after its first, every line that does not start a paragraph (a lazy
//     continuation of a quote or a list item, and every later line of a
//     paragraph that wraps over several lines), and a wrapped paragraph as a
//     unit. A line separated from a
//     following `---` by a blank line is read (that `---` is a thematic break).
//
// THE COMPARISON. Both sides collapse every run of whitespace to one space and
// trim. A text counts only with at least 20 characters, at least 4 words, a
// capital letter and no template syntax (`{{`, `}}`, `${`, `{%`, `%}`, `<%`,
// `%>`). A core text matches when it EQUALS a counted declared text.
//
// FAIL CLOSED (exit 2, never a pass): no pinned package, an absent extension
// tree, a pinned package not found under `extensions/` by its manifest name,
// two directories naming one pinned package, an unreadable manifest or
// directory, a declaration file that does not parse, a pinned tree that
// declares no counted text, a core module that does not parse, a skills
// Markdown file in a form not read yet (see above; stage 4: a top-level fence
// never closed).
//
// THE FLOOR (declared-text-core-gate.baseline.json) holds today's matches,
// key `<file> :: <text>` with its count, in three sections: `matches` (the core
// text equals a text of the JSON declarations, stage 1), `codeMatches` (the
// core text equals a literal of the extension code and no JSON declaration,
// stage 2) and `skillMatches` (the core text equals a front matter value of
// the extension skills Markdown and neither of the former, stage 3). Each section only
// shrinks: a new key or a grown count fails; a key whose count fell is STALE
// and fails until `--write-baseline` ratchets it down; `--write-baseline`
// never writes a grown floor. DECLARED_TEXT_FLOOR_BASE=<ref> (or the pull
// request's base branch) also refuses a committed floor that grew against the
// base, with the shared floor base guard (lib/floor-base-guard.mjs). A base
// floor without a later section (`codeMatches`, `skillMatches`: a base whose
// gate does not read that source) seeds that section once, in the change that
// adds it; a head that drops a section after it reached the base fails.
// `matches` is compared with the base in every case.
// The fourth section, `skillBodyLineMatches` (stage 4: the core text equals the
// leading sentence of a plain body line of the skills Markdown and none of the
// former), holds `{ count, reason }` per key: every entry names in `reason` why
// core still spells the text. An entry with an empty reason fails
// ("unreasoned"). Counts follow the rules above (new or grown fails, fallen is
// stale, the writer only lowers and keeps each reason, seeded once against a
// base without the section, never removed); a changed reason is no growth.
//
// STATED LIMITS (stage 4). The body unit is exact: a sentence that is not the
// first of its line, a line with an inline mark or a block marker, and text in
// a wrapped paragraph that core holds joined are not read. Adding a mark or
// rewording a line on purpose to escape the unit is not caught. A top-level
// fence indented by one to three spaces is not known as a fence (its lines at
// column 0 that start a paragraph would be read as plain lines). In a Setext
// heading whose text spans several lines, only the line directly above the
// underline is known as heading text; its first line, which starts the
// paragraph, would be read. An unclosed fence at the end of a file
// (valid Markdown, read to the end) is refused as a form not read yet.
//
// STATED LIMITS (stage 3). A core text that equals only part of a front matter
// value (one sentence of a longer description) is not a match. Of the skills
// Markdown body only the stage 4 unit is read, and no Markdown is read
// outside the package's top-level `skills/` folder (README, CHANGELOG, docs/). Rewording a text on purpose to differ
// from the extension's is not caught.
//
// Usage:
//   node scripts/audit/declared-text-core-gate.mjs                  # check
//   node scripts/audit/declared-text-core-gate.mjs --write-baseline # ratchet the floor down
// Exit 0 = clean, 1 = findings, 2 = scanner error.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import tsDefault from "typescript";
import { parseDocument } from "yaml";
import { isExemptFile, isInScope, listScanFiles } from "./application-border-gate.mjs";
import { discoverExtensionDirs } from "./extension-produces-deps-gate.mjs";
import { pinnedPackageNames } from "./lib/border-words.mjs";
import { compareFloorWithBase, raisedCounts, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";

const ts = tsDefault;
const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..");
export const FLOOR_REL = "scripts/audit/declared-text-core-gate.baseline.json";
export const GATE_REL = "scripts/audit/declared-text-core-gate.mjs";
export const FLOOR_BASE_VAR = "DECLARED_TEXT_FLOOR_BASE";
const GATE = "declared-text-core-gate";
const SYNC_HINT =
  "clone the extension tree back first (scripts/ci/sync-dev-extensions.mjs --pinned; CI: the clone-extensions action)";

export const MIN_CHARS = 20;
export const MIN_WORDS = 4;
export const TEMPLATE_SYNTAX_RE = /\{\{|\}\}|\$\{|\{%|%\}|<%|%>/;
const CAPITAL_RE = /\p{Lu}/u;

const FLOOR_NOTE =
  "declared-text-core-gate (cinatra#4533) — core string literals and JSX texts equal to a user-facing text a " +
  "pinned extension declares (`matches`: its JSON declarations; `codeMatches`: its own code literals; " +
  "`skillMatches`: the front matter of its skills Markdown; `skillBodyLineMatches`: the leading sentence of a " +
  "plain body line of its skills Markdown, each entry with the reason core still spells it). Each section " +
  "only shrinks: a new or grown entry fails. Lower it with " +
  "`node scripts/audit/declared-text-core-gate.mjs --write-baseline` once the text leaves core.";

export class DeclaredTextScanError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeclaredTextScanError";
  }
}

/** Every run of whitespace collapsed to one space, trimmed. */
export function collapseWhitespace(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

/** Does a collapsed text count (length, words, a capital, no template syntax)? */
export function isCountedText(text) {
  return (
    text.length >= MIN_CHARS &&
    text.split(" ").length >= MIN_WORDS &&
    CAPITAL_RE.test(text) &&
    !TEMPLATE_SYNTAX_RE.test(text)
  );
}

function readJsonOrThrow(path, what) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new DeclaredTextScanError(`${what} is unreadable: ${path}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new DeclaredTextScanError(`${what} does not parse: ${path} (${err?.message ?? err})`);
  }
}

/**
 * The pinned packages, found under `extensionsRoot` by their manifest name.
 * Returns [{ name, dir }] sorted by name. Throws DeclaredTextScanError on an
 * absent or partial tree, an unreadable manifest, or a pinned name found twice.
 */
export function locatePinnedPackages(repoRoot, extensionsRoot = join(repoRoot, "extensions")) {
  const pinned = pinnedPackageNames(repoRoot);
  if (pinned.size === 0) {
    throw new DeclaredTextScanError("no pinned extension package (the locks and cinatra.devExtensions name none).");
  }
  const dirs = discoverExtensionDirs(extensionsRoot);
  if (dirs.length === 0) {
    throw new DeclaredTextScanError(`no extension package under ${extensionsRoot} — ${SYNC_HINT}.`);
  }
  const found = new Map();
  for (const dir of dirs) {
    const pkg = readJsonOrThrow(join(dir, "package.json"), "an extension manifest");
    if (!pkg || typeof pkg.name !== "string" || !pkg.name) {
      throw new DeclaredTextScanError(`the extension manifest at ${dir} names no package — ${SYNC_HINT}.`);
    }
    if (!pinned.has(pkg.name)) continue;
    if (found.has(pkg.name)) {
      throw new DeclaredTextScanError(`two extension directories name the pinned package ${pkg.name}: ${found.get(pkg.name)} and ${dir}.`);
    }
    found.set(pkg.name, dir);
  }
  const missing = [...pinned].filter((n) => !found.has(n)).sort();
  if (missing.length) {
    throw new DeclaredTextScanError(
      `${missing.length} pinned package(s) not found under ${extensionsRoot}: ${missing.join(", ")} — ${SYNC_HINT}.`,
    );
  }
  return [...found.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => ({ name, dir }));
}

/** Directory segments that make a package-relative path a test or fixture path. */
export const TEST_FIXTURE_DIRS = new Set(["test", "tests", "__tests__", "fixtures", "__fixtures__", "__mocks__", "__stubs__"]);
/** Base names of a test or fixture JSON file (also before `.oas.json`). */
const TEST_FIXTURE_JSON_RE = /\.(?:test|spec|fixture)(?:\.oas)?\.json$/;
/** Base names of a test code file: the forms the pinned tree has (`*.test.ts`, `*.test.tsx`). */
const TEST_CODE_RE = /\.test\.tsx?$/;
/** Base names of a test or fixture Markdown file (stage 3). */
const TEST_FIXTURE_MD_RE = /\.(?:test|spec|fixture)\.md$/;

/**
 * Is a package-relative path a test or fixture path (extension side only)?
 * True when any directory segment is in TEST_FIXTURE_DIRS, or when the base
 * name is `*.test.json`, `*.spec.json`, `*.fixture.json` (also `*.test.oas.json`,
 * `*.spec.oas.json`, `*.fixture.oas.json`), `*.test.ts`, `*.test.tsx`,
 * `*.test.md`, `*.spec.md` or `*.fixture.md`.
 */
export function isExtensionTestOrFixturePath(rel) {
  const segments = rel.split("/");
  const base = segments.pop();
  return (
    segments.some((s) => TEST_FIXTURE_DIRS.has(s)) ||
    TEST_FIXTURE_JSON_RE.test(base) ||
    TEST_CODE_RE.test(base) ||
    TEST_FIXTURE_MD_RE.test(base)
  );
}

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION_TYPES_RE = /\.d\.(?:ts|mts|cts)$/;

/**
 * Is a package-relative path an extension code file stage 2 reads? A code
 * file (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) under the package's `src/` or
 * `cinatra/` folder, not a declaration file (`.d.ts`, `.d.mts`, `.d.cts`) and
 * not a test or fixture path.
 */
export function isExtensionCodePath(rel) {
  if (!(rel.startsWith("src/") || rel.startsWith("cinatra/"))) return false;
  if (!CODE_FILE_RE.test(rel) || DECLARATION_TYPES_RE.test(rel)) return false;
  return !isExtensionTestOrFixturePath(rel);
}

/** Is a package-relative JSON path a declaration stage 1 reads (beside package.json)? */
export function isDeclarationPath(rel) {
  if (!rel.endsWith(".json") || isExtensionTestOrFixturePath(rel)) return false;
  return rel.startsWith("cinatra/") || rel.endsWith(".oas.json");
}

/** The declaration files of one package, package-relative, sorted. */
export function declarationFiles(packDir) {
  return packageFiles(packDir, isDeclarationPath);
}

/** The extension code files of one package (stage 2), package-relative, sorted. */
export function extensionCodeFiles(packDir) {
  return packageFiles(packDir, isExtensionCodePath);
}

/**
 * Is a package-relative path a skills Markdown file stage 3 reads? A `.md`
 * file under the package's top-level `skills/` folder, not a test or fixture
 * path.
 */
export function isExtensionSkillPath(rel) {
  return rel.startsWith("skills/") && rel.endsWith(".md") && !isExtensionTestOrFixturePath(rel);
}

/** The skills Markdown files of one package (stage 3), package-relative, sorted. */
export function extensionSkillFiles(packDir) {
  return packageFiles(packDir, isExtensionSkillPath);
}

function skillFormError(rel, what) {
  return new DeclaredTextScanError(`${rel}: ${what} — form not read yet (stage 3 reads front matter between two \`---\` lines that parses as a YAML key/value mapping)`);
}

/**
 * The texts of one skills Markdown file's front matter (stage 3): every string
 * value at any depth, whole and as written (whitespace collapsed). A file
 * whose first line is not `---` has no front matter and yields nothing; the
 * body is never read. Returns a Set. Throws DeclaredTextScanError ("form not
 * read yet") on front matter that is never closed, does not parse or is not
 * a mapping.
 */
export function skillFrontMatterTexts(rel, source) {
  const lines = String(source).replace(/^﻿/, "").split(/\r?\n/);
  const units = new Set();
  if (lines[0].trimEnd() !== "---") return units;
  let end = -1;
  for (let j = 1; j < lines.length; j++) {
    if (lines[j].trimEnd() === "---") {
      end = j;
      break;
    }
  }
  if (end < 0) throw skillFormError(rel, "front matter opened by `---` is never closed");
  const doc = parseDocument(lines.slice(1, end).join("\n"));
  if (doc.errors.length > 0) throw skillFormError(rel, `the front matter does not parse as YAML (${doc.errors[0].message.split("\n")[0]})`);
  let value;
  try {
    value = doc.toJS();
  } catch (err) {
    throw skillFormError(rel, `the front matter does not read as YAML (${err?.message ?? err})`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw skillFormError(rel, "the front matter is not a key/value mapping");
  for (const s of stringValues(value)) {
    const text = collapseWhitespace(s);
    if (text) units.add(text);
  }
  return units;
}

/**
 * The counted texts of the given packages' skills Markdown (stage 3).
 * Returns Map<collapsed text, sorted package names>. Throws
 * DeclaredTextScanError naming a file that is unreadable or in a form not read
 * yet.
 */
export function readExtensionSkillTexts(packages) {
  const owners = new Map();
  for (const { name, dir } of packages) {
    for (const rel of extensionSkillFiles(dir)) {
      const abs = join(dir, rel);
      let source;
      try {
        source = readFileSync(abs, "utf8");
      } catch {
        throw new DeclaredTextScanError(`an extension skills Markdown file is unreadable: ${abs}`);
      }
      let units;
      try {
        units = skillFrontMatterTexts(rel, source);
      } catch (err) {
        if (!(err instanceof DeclaredTextScanError)) throw err;
        throw new DeclaredTextScanError(`an extension skills Markdown file of ${name}: ${abs.replace(/\\/g, "/")} — ${err.message}`);
      }
      for (const text of units) {
        if (!isCountedText(text)) continue;
        const set = owners.get(text) ?? new Set();
        set.add(name);
        owners.set(text, set);
      }
    }
  }
  return new Map([...owners.entries()].map(([t, s]) => [t, [...s].sort()]));
}

/** A block marker at the start of a line (stage 4): `# > - * + | < ` ~ =`, or digits followed by `.` or `)`. */
const BLOCK_MARKER_RE = /^(?:[#>\-*+|<`~=]|\d+[.)])/;
/** An inline mark character anywhere in a line (stage 4): `* _ ` [ ] < | \`. */
const INLINE_MARK_RE = /[*_`[\]<|\\]/;
/** A top-level fence line (stage 4): three or more backticks or tildes at column 0. */
const TOP_FENCE_RE = /^(`{3,}|~{3,})/;
/** A Setext underline (stage 4): up to three leading spaces, then only `=` or only `-` characters, optional trailing whitespace. */
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)\s*$/;

/**
 * Is a body line (outside a top-level fence) a plain body line (stage 4)? Not
 * blank, no leading whitespace, no block marker at its start, no inline mark
 * character anywhere.
 */
export function isPlainBodyLine(line) {
  return line.trim() !== "" && !/^\s/.test(line) && !BLOCK_MARKER_RE.test(line) && !INLINE_MARK_RE.test(line);
}

/** A collapsed text's leading sentence: up to and including the first `.` that a space follows; else the whole text. */
export function leadingSentence(text) {
  const k = text.indexOf(". ");
  return k < 0 ? text : text.slice(0, k + 1);
}

function skillBodyFormError(rel, what) {
  return new DeclaredTextScanError(`${rel}: ${what} — form not read yet (stage 4 reads the body outside top-level fences, each closed)`);
}

/**
 * The texts of one skills Markdown file's body (stage 4): the leading
 * sentence of each plain body line outside top-level fences that starts a
 * paragraph and is not directly above a Setext underline, whitespace
 * collapsed. Returns a Set. Throws DeclaredTextScanError ("form not read yet")
 * on front matter that is never closed or a top-level fence that is never
 * closed.
 */
export function skillBodyLineTexts(rel, source) {
  const lines = String(source).replace(/^﻿/, "").split(/\r?\n/);
  const units = new Set();
  let start = 0;
  if (lines[0].trimEnd() === "---") {
    const end = lines.findIndex((l, j) => j > 0 && l.trimEnd() === "---");
    if (end < 0) throw skillBodyFormError(rel, "front matter opened by `---` is never closed");
    start = end + 1;
  }
  let fence = null;
  let fenceLine = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const f = TOP_FENCE_RE.exec(line);
    if (fence !== null) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.slice(f[1].length).trim() === "") fence = null;
      continue;
    }
    if (f && !(f[1][0] === "`" && line.slice(f[1].length).includes("`"))) {
      fence = f[1];
      fenceLine = i + 1;
      continue;
    }
    if (!isPlainBodyLine(line)) continue;
    // A line directly above a Setext underline is a heading's text, not a plain body line.
    if (i + 1 < lines.length && SETEXT_UNDERLINE_RE.test(lines[i + 1])) continue;
    // Only a line that starts a paragraph is read: the first body line, or a line after a blank one.
    if (i > start && lines[i - 1].trim() !== "") continue;
    const text = leadingSentence(collapseWhitespace(line));
    if (text) units.add(text);
  }
  if (fence !== null) throw skillBodyFormError(rel, `the top-level fence opened on line ${fenceLine} is never closed`);
  return units;
}

/**
 * The counted texts of the given packages' skills Markdown body (stage 4).
 * Returns Map<collapsed text, sorted package names>. Throws
 * DeclaredTextScanError naming a file that is unreadable or in a form not read
 * yet.
 */
export function readExtensionSkillBodyTexts(packages) {
  const owners = new Map();
  for (const { name, dir } of packages) {
    for (const rel of extensionSkillFiles(dir)) {
      const abs = join(dir, rel);
      let source;
      try {
        source = readFileSync(abs, "utf8");
      } catch {
        throw new DeclaredTextScanError(`an extension skills Markdown file is unreadable: ${abs}`);
      }
      let units;
      try {
        units = skillBodyLineTexts(rel, source);
      } catch (err) {
        if (!(err instanceof DeclaredTextScanError)) throw err;
        throw new DeclaredTextScanError(`an extension skills Markdown file of ${name}: ${abs.replace(/\\/g, "/")} — ${err.message}`);
      }
      for (const text of units) {
        if (!isCountedText(text)) continue;
        const set = owners.get(text) ?? new Set();
        set.add(name);
        owners.set(text, set);
      }
    }
  }
  return new Map([...owners.entries()].map(([t, s]) => [t, [...s].sort()]));
}

/** The files of one package whose package-relative path `keep` accepts, sorted; no node_modules, no dot directory. */
function packageFiles(packDir, keep) {
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      throw new DeclaredTextScanError(`an extension directory is unreadable: ${abs}`);
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(abs, e.name), childRel);
      else if (e.isFile() && keep(childRel)) out.push(childRel);
    }
  };
  walk(packDir, "");
  return out.sort();
}

/** Every string value (not key) under `value`, appended to `out`. */
export function stringValues(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringValues(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringValues(v, out);
  return out;
}

/**
 * The counted declared texts of the given packages.
 * Returns Map<collapsed text, sorted package names>.
 */
export function readDeclaredTexts(packages) {
  const owners = new Map();
  const add = (raw, name) => {
    const text = collapseWhitespace(raw);
    if (!isCountedText(text)) return;
    const set = owners.get(text) ?? new Set();
    set.add(name);
    owners.set(text, set);
  };
  for (const { name, dir } of packages) {
    const manifest = readJsonOrThrow(join(dir, "package.json"), "an extension manifest");
    for (const s of stringValues([manifest.description, manifest.cinatra])) add(s, name);
    for (const rel of declarationFiles(dir)) {
      for (const s of stringValues(readJsonOrThrow(join(dir, rel), "an extension declaration"))) add(s, name);
    }
  }
  return new Map([...owners.entries()].map(([t, s]) => [t, [...s].sort()]));
}

function scriptKindOf(rel) {
  if (/\.tsx$/.test(rel)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(rel)) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * The collapsed texts of one core module's string literals, substitution-free
 * template literals and JSX texts, with their counts. Throws
 * DeclaredTextScanError when the module does not parse.
 */
export function coreTexts(rel, source) {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindOf(rel));
  const diags = sf.parseDiagnostics ?? [];
  if (diags.length > 0) {
    const d = diags[0];
    const { line } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    throw new DeclaredTextScanError(`${rel}:${line + 1} does not parse (${ts.flattenDiagnosticMessageText(d.messageText, " ")})`);
  }
  const counts = new Map();
  const visit = (node) => {
    let raw = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) raw = node.text;
    else if (ts.isJsxText(node)) raw = node.text;
    if (raw !== null) {
      const text = collapseWhitespace(raw);
      if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

/**
 * The counted texts of the given packages' own code (stage 2): the string
 * literals, substitution-free template literals and JSX texts of
 * `extensionCodeFiles`. Returns Map<collapsed text, sorted package names>.
 * Throws DeclaredTextScanError naming a code file that is unreadable or does
 * not parse.
 */
export function readExtensionCodeTexts(packages) {
  const owners = new Map();
  for (const { name, dir } of packages) {
    for (const rel of extensionCodeFiles(dir)) {
      const abs = join(dir, rel);
      let source;
      try {
        source = readFileSync(abs, "utf8");
      } catch {
        throw new DeclaredTextScanError(`an extension code file is unreadable: ${abs}`);
      }
      let texts;
      try {
        texts = coreTexts(rel, source);
      } catch (err) {
        if (!(err instanceof DeclaredTextScanError)) throw err;
        throw new DeclaredTextScanError(`an extension code file of ${name}: ${abs.replace(/\\/g, "/")} — ${err.message}`);
      }
      for (const text of texts.keys()) {
        if (!isCountedText(text)) continue;
        const set = owners.get(text) ?? new Set();
        set.add(name);
        owners.set(text, set);
      }
    }
  }
  return new Map([...owners.entries()].map(([t, s]) => [t, [...s].sort()]));
}

/**
 * Scan core against the declared texts. Options (injectable for tests):
 * `files` (repo-relative), `extensionsRoot`, `declared`, `codeTexts`,
 * `skillTexts`, `skillBodyTexts` (an injected `declared` without `codeTexts`,
 * `skillTexts` or `skillBodyTexts` reads no extension code or skills Markdown).
 * A core text equal to a JSON-declared text is a `matches` entry; one equal
 * only to an extension code literal is a `codeMatches` entry; one equal only
 * to a skills Markdown front matter value is a `skillMatches` entry; one equal
 * only to a skills Markdown body unit (stage 4) is a `skillBodyLineMatches`
 * entry.
 * Returns { matches, codeMatches, skillMatches, skillBodyLineMatches: {key:
 * count}, owners: {key: package names}, packageCount, declaredCount,
 * codeTextCount, skillTextCount, skillBodyTextCount }.
 */
export function scanDeclaredTextCore(repoRoot = REPO_ROOT, options = {}) {
  let declared = options.declared;
  let codeTexts = options.codeTexts ?? (declared ? new Map() : null);
  let skillTexts = options.skillTexts ?? (declared ? new Map() : null);
  let skillBodyTexts = options.skillBodyTexts ?? (declared ? new Map() : null);
  let packageCount = null;
  if (!declared || !codeTexts || !skillTexts || !skillBodyTexts) {
    const packages = locatePinnedPackages(repoRoot, options.extensionsRoot);
    packageCount = packages.length;
    if (!declared) {
      declared = readDeclaredTexts(packages);
      if (declared.size === 0) {
        throw new DeclaredTextScanError(`the ${packages.length} pinned package(s) declare no counted text — ${SYNC_HINT}.`);
      }
    }
    if (!codeTexts) codeTexts = readExtensionCodeTexts(packages);
    if (!skillTexts) skillTexts = readExtensionSkillTexts(packages);
    if (!skillBodyTexts) skillBodyTexts = readExtensionSkillBodyTexts(packages);
  }
  const files = options.files ?? listScanFiles(repoRoot);
  const matches = {};
  const codeMatches = {};
  const skillMatches = {};
  const skillBodyLineMatches = {};
  const owners = {};
  for (const rel of [...files].sort()) {
    if (!isInScope(rel) || isExemptFile(rel)) continue;
    const abs = join(repoRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    for (const [text, n] of coreTexts(rel, readFileSync(abs, "utf8"))) {
      const key = `${rel} :: ${text}`;
      if (declared.has(text)) {
        matches[key] = n;
        owners[key] = declared.get(text);
      } else if (codeTexts.has(text)) {
        codeMatches[key] = n;
        owners[key] = codeTexts.get(text);
      } else if (skillTexts.has(text)) {
        skillMatches[key] = n;
        owners[key] = skillTexts.get(text);
      } else if (skillBodyTexts.has(text)) {
        skillBodyLineMatches[key] = n;
        owners[key] = skillBodyTexts.get(text);
      }
    }
  }
  return {
    matches: sortKeys(matches),
    codeMatches: sortKeys(codeMatches),
    skillMatches: sortKeys(skillMatches),
    skillBodyLineMatches: sortKeys(skillBodyLineMatches),
    owners,
    packageCount,
    declaredCount: declared.size,
    codeTextCount: codeTexts.size,
    skillTextCount: skillTexts.size,
    skillBodyTextCount: skillBodyTexts.size,
  };
}

function sortKeys(obj) {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Parse a floor text: `{ note, matches: { key: positive integer } }`. Throws on any other shape. */
export function parseFloor(text) {
  return parseFloorDocument(text).matches;
}

function checkSection(doc, section) {
  const value = doc[section];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`the floor has no \`${section}\` object`);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!Number.isInteger(v) || v < 1) throw new Error(`the floor entry "${k}" has no positive integer count`);
    out[k] = v;
  }
  return out;
}

/**
 * Parse a floor text with all sections: `{ matches, codeMatches, skillMatches }`.
 * A later section is null when the floor has no such section (a floor written
 * before its stage); present, it has the shape of `matches`. Throws otherwise.
 */
export function parseFloorDocument(text) {
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("the floor has no `matches` object");
  const out = { matches: checkSection(doc, "matches") };
  for (const section of LATER_SECTIONS) {
    out[section] = Object.prototype.hasOwnProperty.call(doc, section) ? checkSection(doc, section) : null;
  }
  out[BODY_SECTION] = Object.prototype.hasOwnProperty.call(doc, BODY_SECTION) ? checkReasonedSection(doc, BODY_SECTION) : null;
  return out;
}

/** A reasoned section: `{ key: { count: positive integer, reason: string } }`. Throws on any other shape. */
function checkReasonedSection(doc, section) {
  const value = doc[section];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`the floor has no \`${section}\` object`);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!v || typeof v !== "object" || Array.isArray(v) || !Number.isInteger(v.count) || v.count < 1) {
      throw new Error(`the ${section} entry "${k}" has no positive integer count`);
    }
    if (Object.prototype.hasOwnProperty.call(v, "reason") && typeof v.reason !== "string") {
      throw new Error(`the ${section} entry "${k}" has a reason that is not a text`);
    }
    out[k] = { count: v.count, reason: typeof v.reason === "string" ? v.reason : "" };
  }
  return out;
}

/** The counts of a reasoned section: `{ key: count }`. */
export function reasonedCounts(section) {
  return Object.fromEntries(Object.entries(section ?? {}).map(([k, v]) => [k, v.count]));
}

/** The keys of a reasoned section whose reason is empty, sorted. */
export function unreasonedEntries(section) {
  return Object.entries(section ?? {})
    .filter(([, v]) => v.reason.trim() === "")
    .map(([k]) => k)
    .sort();
}

/** The floor section of the stage 2 source (extension code literals). */
export const CODE_SECTION = "codeMatches";
/** The floor section of the stage 3 source (extension skills Markdown). */
export const SKILL_SECTION = "skillMatches";
/** The sections a base floor may lack and a head then seeds once, in stage order. */
export const LATER_SECTIONS = [CODE_SECTION, SKILL_SECTION];
/**
 * The floor section of the stage 4 source (the leading sentence of a plain body
 * line of the skills Markdown). Its entries are `{ count, reason }`; it seeds
 * once like LATER_SECTIONS and is kept apart from them for its shape.
 */
export const BODY_SECTION = "skillBodyLineMatches";

/** Compare live matches with the floor: { grown: [lines], stale: [lines] }. */
export function checkFloor(floor, live) {
  const grown = raisedCounts(floor, live);
  const stale = [];
  for (const [k, c] of Object.entries(floor)) {
    const now = Object.prototype.hasOwnProperty.call(live, k) ? live[k] : 0;
    if (now < c) stale.push(`${k} (${c} -> ${now})`);
  }
  return { grown, stale: stale.sort() };
}

/** The floor `--write-baseline` writes: each committed count lowered to the live one, never raised. */
export function ratchetFloor(floor, live) {
  const out = {};
  for (const [k, c] of Object.entries(floor)) {
    const now = Object.prototype.hasOwnProperty.call(live, k) ? live[k] : 0;
    const v = Math.min(c, now);
    if (v > 0) out[k] = v;
  }
  return sortKeys(out);
}

/** ratchetFloor for a reasoned section: each count lowered to the live one, never raised; each reason kept. */
export function ratchetReasonedFloor(floor, live) {
  const out = {};
  for (const [k, v] of Object.entries(floor)) {
    const now = Object.prototype.hasOwnProperty.call(live, k) ? live[k] : 0;
    const count = Math.min(v.count, now);
    if (count > 0) out[k] = { count, reason: v.reason };
  }
  return sortKeys(out);
}

/**
 * The reasoned section `--write-baseline` seeds from live counts when the
 * floor has none: each entry's reason names its declaring packages, to be
 * replaced by why core still spells the text.
 */
export function seedReasonedSection(live, owners = {}) {
  const out = {};
  for (const [k, count] of Object.entries(live)) {
    out[k] = { count, reason: `recorded by --write-baseline (declared by ${(owners[k] ?? []).join(", ") || "an extension"}); replace with why core still spells it` };
  }
  return sortKeys(out);
}

/**
 * The floor file's text; a later section passed as undefined is left out
 * (`floorDocument(m)` is a stage 1 floor, `floorDocument(m, c)` a stage 2 one).
 * `skillBodyLineMatches` is a reasoned section (`{ key: { count, reason } }`).
 */
export function floorDocument(matches, codeMatches, skillMatches, skillBodyLineMatches) {
  const doc = { note: FLOOR_NOTE, matches: sortKeys(matches) };
  if (codeMatches !== undefined) doc[CODE_SECTION] = sortKeys(codeMatches);
  if (skillMatches !== undefined) doc[SKILL_SECTION] = sortKeys(skillMatches);
  if (skillBodyLineMatches !== undefined) {
    doc[BODY_SECTION] = Object.fromEntries(
      Object.entries(sortKeys(skillBodyLineMatches)).map(([k, v]) => [k, { count: v.count, reason: v.reason }]),
    );
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Growth of a head floor against a base floor, both parsed floor documents.
 * `matches` grows by a new key or a raised count. Each later section the same,
 * with two cases of its own: a base without the section (its gate does not
 * read that source) seeds it, so nothing in it is growth; a head without the
 * section after the base has it is growth (a section is never removed).
 */
export function floorGrowth(base, head) {
  const lines = raisedCounts(base.matches, head.matches);
  for (const section of LATER_SECTIONS) {
    const b = base[section] ?? null;
    const h = head[section] ?? null;
    if (b === null) continue;
    if (h === null) {
      lines.push(`${section}: the section is removed (it is on the base; a section is never removed)`);
      continue;
    }
    for (const g of raisedCounts(b, h)) lines.push(`${section}: ${g}`);
  }
  const bb = base[BODY_SECTION] ?? null;
  const hb = head[BODY_SECTION] ?? null;
  if (bb !== null) {
    if (hb === null) lines.push(`${BODY_SECTION}: the section is removed (it is on the base; a section is never removed)`);
    else for (const g of raisedCounts(reasonedCounts(bb), reasonedCounts(hb))) lines.push(`${BODY_SECTION}: ${g}`);
  }
  return lines;
}

/**
 * The committed floor against the base (lib/floor-base-guard.mjs). A base that
 * holds neither the floor nor this script is the introducing change and passes.
 * `headFloor` is the head's `matches`; `headCodeFloor` its `codeMatches`,
 * `headSkillFloor` its `skillMatches`, `headBodyFloor` its reasoned
 * `skillBodyLineMatches` (undefined or null: the head has no such section).
 */
export function checkFloorAgainstBase({
  repoRoot = REPO_ROOT,
  env = process.env,
  headFloor,
  headCodeFloor = null,
  headSkillFloor = null,
  headBodyFloor = null,
}) {
  const head = {
    matches: headFloor,
    [CODE_SECTION]: headCodeFloor ?? null,
    [SKILL_SECTION]: headSkillFloor ?? null,
    [BODY_SECTION]: headBodyFloor ?? null,
  };
  const result = compareFloorWithBase({
    gate: GATE,
    envVar: FLOOR_BASE_VAR,
    floorPath: FLOOR_REL,
    headFloor: head,
    parse: (text) => parseFloorDocument(text),
    grown: (base, h) => floorGrowth(base, h),
    repoRoot,
    env,
  });
  for (const section of [...LATER_SECTIONS, BODY_SECTION]) {
    if (result.ok && result.baseFloor && (result.baseFloor[section] ?? null) === null && head[section] !== null) {
      result.lines.push(
        `[${GATE}] floor base guard: the base floor has no ${section} section — this change seeds it with ` +
          `${Object.keys(head[section]).length} entr(ies); once on the base it only shrinks.`,
      );
    }
  }
  if (result.status !== "unreadable" || !result.ref) return result;
  const floorAtBase = readFileAtBase(repoRoot, result.ref, FLOOR_REL);
  const gateAtBase = readFileAtBase(repoRoot, result.ref, GATE_REL);
  if (floorAtBase.ok || gateAtBase.ok) return result;
  if (/did not resolve/.test(floorAtBase.reason ?? "")) return result;
  return {
    status: "introducing",
    ok: true,
    ref: result.ref,
    lines: [`[${GATE}] floor base guard: the base "${result.ref}" holds neither ${FLOOR_REL} nor ${GATE_REL} — this change introduces the gate.`],
  };
}

/**
 * The check of the test of record: the live matches against the committed
 * floor, and the committed floor against the base (on a pull request's run the
 * base is origin/<GITHUB_BASE_REF>; a base that cannot be read fails closed;
 * no pull request and no base named passes the guard). Throws on a scanner
 * error or an unreadable floor. Returns `{ grown, stale, unreasoned, guard }`.
 */
export function checkRecord({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const floor = parseFloorDocument(readFileSync(join(repoRoot, FLOOR_REL), "utf8"));
  const scan = scanDeclaredTextCore(repoRoot);
  const { grown, stale, unreasoned } = checkBothSections(floor, scan);
  const guard = checkFloorAgainstBase({
    repoRoot,
    env,
    headFloor: floor.matches,
    headCodeFloor: floor[CODE_SECTION],
    headSkillFloor: floor[SKILL_SECTION],
    headBodyFloor: floor[BODY_SECTION],
  });
  return { grown, stale, unreasoned, guard };
}

/**
 * Every section against the live scan: `matches` unprefixed, the lines of a
 * later section prefixed with its name (`codeMatches: `, `skillMatches: `,
 * `skillBodyLineMatches: `). A floor without a later section holds none of its
 * entries. Returns `{ grown, stale, unreasoned }`; `unreasoned` lists the
 * `skillBodyLineMatches` keys with an empty reason. (The name stays from stage
 * 2, when there were two.)
 */
export function checkBothSections(floor, scan) {
  const first = checkFloor(floor.matches, scan.matches);
  const grown = [...first.grown];
  const stale = [...first.stale];
  for (const section of LATER_SECTIONS) {
    const r = checkFloor(floor[section] ?? {}, scan[section] ?? {});
    grown.push(...r.grown.map((l) => `${section}: ${l}`));
    stale.push(...r.stale.map((l) => `${section}: ${l}`));
  }
  const body = checkFloor(reasonedCounts(floor[BODY_SECTION]), scan[BODY_SECTION] ?? {});
  grown.push(...body.grown.map((l) => `${BODY_SECTION}: ${l}`));
  stale.push(...body.stale.map((l) => `${BODY_SECTION}: ${l}`));
  return { grown, stale, unreasoned: unreasonedEntries(floor[BODY_SECTION]) };
}

const SECTION_PREFIX_RE = new RegExp(`^(?:${[...LATER_SECTIONS, BODY_SECTION].join("|")}): `);

/** The owners of a grown or stale line's key. */
function ownersOf(scan, line) {
  const key = line.replace(SECTION_PREFIX_RE, "").replace(/ \(\d+ -> \d+\)$/, "");
  return (scan.owners[key] ?? []).join(", ");
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** The command line. Returns the exit code. */
export function main(argv = process.argv.slice(2), { env = process.env, out = console } = {}) {
  const repoRoot = resolve(argValue(argv, "--repo-root") ?? REPO_ROOT);
  const floorPath = join(repoRoot, FLOOR_REL);
  let scan;
  try {
    scan = scanDeclaredTextCore(repoRoot);
  } catch (err) {
    out.error(`[${GATE}] SCANNER ERROR — ${err instanceof DeclaredTextScanError ? err.message : err?.stack ?? err}`);
    return 2;
  }
  let floor = null;
  if (existsSync(floorPath)) {
    try {
      floor = parseFloorDocument(readFileSync(floorPath, "utf8"));
    } catch (err) {
      out.error(`[${GATE}] SCANNER ERROR — ${FLOOR_REL} is not a readable floor (${err?.message ?? err})`);
      return 2;
    }
  }
  if (argv.includes("--write-baseline")) {
    // Each section is ratcheted down; a section the floor does not hold yet
    // (no floor, or a floor without `codeMatches` or `skillMatches`) is
    // written from the live scan. The base guard admits such a seed only where
    // the base lacks it.
    const next = floor === null ? scan.matches : ratchetFloor(floor.matches, scan.matches);
    const later = {};
    for (const section of LATER_SECTIONS) {
      later[section] = floor?.[section] ? ratchetFloor(floor[section], scan[section]) : scan[section];
    }
    later[BODY_SECTION] = floor?.[BODY_SECTION]
      ? ratchetReasonedFloor(floor[BODY_SECTION], scan[BODY_SECTION])
      : seedReasonedSection(scan[BODY_SECTION], scan.owners);
    writeFileSync(floorPath, floorDocument(next, later[CODE_SECTION], later[SKILL_SECTION], later[BODY_SECTION]));
    const held = { matches: floor?.matches };
    for (const section of LATER_SECTIONS) held[section] = floor?.[section] ?? scan[section];
    held[BODY_SECTION] = floor?.[BODY_SECTION] ?? later[BODY_SECTION];
    const refused = floor === null ? [] : checkBothSections(held, scan).grown;
    out.log(
      `[${GATE}] wrote ${FLOOR_REL} (${Object.keys(next).length} + ` +
        [...LATER_SECTIONS, BODY_SECTION].map((section) => `${Object.keys(later[section]).length} ${section}`).join(" + ") +
        " entries).",
    );
    if (refused.length) {
      out.error(`[${GATE}] FAIL — the floor is never raised; these stay refused:`);
      for (const g of refused) out.error(`  + ${g}  (declared by ${ownersOf(scan, g)})`);
      return 1;
    }
    return 0;
  }
  if (floor === null) {
    out.error(`[${GATE}] SCANNER ERROR — ${FLOOR_REL} is missing.`);
    return 2;
  }
  let failed = false;
  const { grown, stale, unreasoned } = checkBothSections(floor, scan);
  if (grown.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — core spells a text an extension declares (the extension supplies its own text):`);
    for (const g of grown) out.error(`  + ${g}  (declared by ${ownersOf(scan, g)})`);
  }
  if (stale.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — stale floor entries; lower the floor with --write-baseline:`);
    for (const s of stale) out.error(`  - ${s}`);
  }
  if (unreasoned.length) {
    failed = true;
    out.error(`[${GATE}] FAIL — ${BODY_SECTION} entries without a reason; write why core still spells each text:`);
    for (const k of unreasoned) out.error(`  ? ${k}`);
  }
  const guard = checkFloorAgainstBase({
    repoRoot,
    env,
    headFloor: floor.matches,
    headCodeFloor: floor[CODE_SECTION],
    headSkillFloor: floor[SKILL_SECTION],
    headBodyFloor: floor[BODY_SECTION],
  });
  if (!reportFloorGuard(guard, out)) failed = true;
  if (failed) return 1;
  const bodyCount = Object.keys(scan[BODY_SECTION]).length;
  const total =
    Object.keys(scan.matches).length + Object.keys(scan.codeMatches).length + Object.keys(scan.skillMatches).length + bodyCount;
  out.log(
    `[${GATE}] OK — ${total} recorded match(es) (${Object.keys(scan.matches).length} declaration, ` +
      `${Object.keys(scan.codeMatches).length} extension code, ${Object.keys(scan.skillMatches).length} skills Markdown front matter, ` +
      `${bodyCount} skills Markdown body line) ` +
      `over ${scan.packageCount} pinned package(s), ${scan.declaredCount} counted declared text(s), ` +
      `${scan.codeTextCount} counted extension code text(s), ${scan.skillTextCount} counted skills Markdown text(s), ` +
      `${scan.skillBodyTextCount} counted skills Markdown body text(s); no new or grown match.`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}

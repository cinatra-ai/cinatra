#!/usr/bin/env node
// Core repeats no extension model id, skill name, tool prefix or persona line (cinatra#7327).
// See core-declared-value-gate.md for scope and the recorded list.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DECLARATION_FILE_RE, FIXTURE_OR_TEST_HELPER_MODULE_RE, JOB_NAMES_FILE, PRODUCT_ROOTS,
  exactStringLiterals, fixedTextPieces, isProductFile, manifestSkillNames,
  readCoreToolRegistrations, walkProductFiles,
} from "../ci/core-extension-border-gate.mjs";
import { LOCK_FILES, packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { declaredPersonaLines, personaMatcher } from "./lib/declared-personas.mjs";
import { compareFloorWithBase, readBaseFloor, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { declaredPrefixes } from "./step-tools-provided-gate.mjs";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RECORDED_REL = "scripts/audit/core-declared-value-gate.recorded.json";
export const GATE_REL = "scripts/audit/core-declared-value-gate.mjs";
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const TAG = "[core-declared-value]";
const STAGE = 3;
const keyOf = ({ kind, file, value }) => `${kind} :: ${file} :: ${value}`;
const nonempty = (s) => typeof s === "string" && s.length > 0;
const nonblank = (s) => nonempty(s) && s.trim() !== "";
const read = (root, file) => readFileSync(join(root, file), "utf8");

async function jobNames(text) {
  let dir, jobs;
  try {
    dir = mkdtempSync(join(tmpdir(), "core-jobs-"));
    const file = join(dir, "background-jobs-names.ts");
    writeFileSync(file, text);
    ({ BACKGROUND_JOB_NAMES: jobs } = await import(pathToFileURL(file).href));
  } catch (err) {
    throw new Error(`cannot load ${JOB_NAMES_FILE} alone from a copy: ${err.message}`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) {
    throw new Error(`${JOB_NAMES_FILE} must export an object BACKGROUND_JOB_NAMES`);
  }
  const names = Object.values(jobs);
  if (!names.every((name) => typeof name === "string")) throw new Error(`${JOB_NAMES_FILE}: BACKGROUND_JOB_NAMES needs string values`);
  return new Set(names);
}

async function baseJobNames({ repoRoot, ref }) {
  try {
    const r = readFileAtBase(repoRoot, ref, JOB_NAMES_FILE);
    return r.ok ? await jobNames(r.text) : null;
  } catch {
    return null;
  }
}

const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" };

function pinnedTargetExists(dir, sha, rel) {
  const result = execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "--batch-check", "--follow-symlinks"], {
    input: `${sha}:${rel}\n`, encoding: "utf8", env: GIT_ENV,
  });
  return /^[0-9a-f]+ \w+ \d+\n$/.test(result);
}

function declarations(root, jobs) {
  const pinned = pinnedPacks(root);
  const required = new Set(JSON.parse(read(root, REQUIRED_LOCK)).packages.map((p) => p.packageName));
  const models = new Map();
  const skills = new Map();
  const prefixes = new Map();
  const personas = new Map();
  const notRead = [];
  for (const { name, sha } of pinned) {
    if (!existsSync(join(root, "extensions", name.slice(1)))) {
      if (required.has(name)) throw new Error(`${name} is pinned by ${REQUIRED_LOCK} and is not checked out`);
      notRead.push(name);
      continue;
    }
    const { dir, rel } = packCheckout(root, name, sha);
    const files = packFiles(dir, sha, rel);
    const pkg = readPinnedJson(dir, sha, files.find((f) => f.rel === "package.json"), `${rel}/package.json`);
    const object = (v, field) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${name}: ${field} must be an object`);
      return v;
    };
    const add = (map, value, field) => {
      if (!nonempty(value)) throw new Error(`${name}: ${field} needs a non-empty string`);
      if (map === skills && (/^[\p{L}\p{Nd}]+$/u.test(value) || jobs.has(value))) return;
      if (!map.has(value)) map.set(value, new Set());
      map.get(value).add(name);
    };
    const c = object(pkg?.cinatra, "cinatra");
    if (c.llmProvider !== undefined) {
      const provider = object(c.llmProvider, "cinatra.llmProvider");
      const m = object(provider.models === undefined ? {} : provider.models, "llmProvider.models");
      if (m.default !== undefined) add(models, m.default, "models.default");
      if (m.allowed !== undefined) {
        if (!Array.isArray(m.allowed)) throw new Error(`${name}: models.allowed must be a list`);
        for (const id of m.allowed) add(models, id, "models.allowed");
      }
    }
    if (c.kind) {
      for (const skill of manifestSkillNames([[name, pkg]]).keys()) add(skills, skill, "capabilities");
      for (const { rel, mode } of files) {
        const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
        if (match && (mode !== "120000" || pinnedTargetExists(dir, sha, rel))) add(skills, match[1], rel);
      }
    }
    for (const prefix of declaredPrefixes(name, pkg) ?? []) add(prefixes, prefix, "mcpPrimitivePrefixes");
    for (const line of declaredPersonaLines(dir, sha, files, rel)) add(personas, line, "assistant.persona");
  }
  return { models, skills, prefixes, personas, packsRead: pinned.length - notRead.length, notRead, pinned };
}

export async function scan(root, entries = []) {
  let text;
  try {
    text = read(root, JOB_NAMES_FILE);
  } catch (err) {
    throw new Error(`cannot load ${JOB_NAMES_FILE} alone from a copy: ${err.message}`);
  }
  const jobs = await jobNames(text);
  return scanFiles(root, entries, { ...declarations(root, jobs), jobs });
}

function modelReader(models, entries) {
  const extra = new Map();
  for (const { kind, file, value } of entries) {
    if (kind !== "model id" || models.has(value)) continue;
    if (!extra.has(file)) extra.set(file, new Set());
    extra.get(file).add(value);
  }
  const plain = /^[\p{L}\p{Nd}]+$/u;
  const pattern = (ids) => {
    const words = ids.filter((id) => !plain.test(id)).sort((a, b) => b.length - a.length);
    if (!words.length) return null;
    const alternatives = words.map((id) => id.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("|");
    return new RegExp(
      String.raw`(?<![\p{L}\p{Nd}_-]|[\p{L}\p{Nd}]\.)(?:${alternatives})(?![\p{L}\p{Nd}_-]|\.[\p{L}\p{Nd}])`, "gu",
    );
  };
  const declared = pattern([...models.keys()]);
  return function* (file, pieces) {
    const recorded = extra.get(file);
    const words = recorded ? pattern([...models.keys(), ...recorded]) : declared;
    for (const { value, line, multiline } of pieces) {
      const trimmed = value.trim();
      const lineAt = (i) => multiline ? line + value.slice(0, i).split(/\r\n?|\n/).length - 1 : line;
      if ((models.has(trimmed) || recorded?.has(trimmed)) && plain.test(trimmed)) {
        yield { value: trimmed, line: lineAt(value.indexOf(trimmed)) };
      } else if (words) {
        for (const match of value.matchAll(words)) yield { value: match[0], line: lineAt(match.index) };
      }
    }
  };
}

function scanFiles(root, entries, declared) {
  const matchingPersonas = personaMatcher(declared.personas, entries);
  const { models, skills, prefixes, packsRead, jobs } = declared;
  const recorded = new Set(entries.map(keyOf));
  const recordedFiles = new Set(entries.map((e) => e.file));
  const found = new Map();
  const add = (kind, file, value, line, owners) => {
    if (!owners?.size && !recordedFiles.has(file)) return;
    const key = keyOf({ kind, file, value });
    if (!owners?.size && !recorded.has(key)) return;
    const item = found.get(key) ?? { kind, file, value, count: 0, lines: [], packages: [...(owners ?? [])] };
    item.count++;
    item.lines.push(line);
    found.set(key, item);
  };

  const tools = new Map();
  for (const { file, road, primitiveName } of readCoreToolRegistrations(root)) {
    if (road === "passthrough") continue;
    if (!nonblank(primitiveName)) throw new Error(`missing primitiveName in the inventory for ${file}`);
    const owners = new Set();
    for (const [prefix, names] of prefixes) {
      if (primitiveName.startsWith(prefix)) for (const name of names) owners.add(name);
    }
    if (!tools.has(file)) tools.set(file, []);
    tools.get(file).push({ value: primitiveName, owners });
  }
  const excluded = new Set(["fixtures", "test-support", "mocks", "e2e"]);
  const readModels = modelReader(models, entries);
  const accept = (name) => isProductFile(name) || name.endsWith(".json");
  const files = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir), [], root, accept))
    .map((path) => relative(root, path).split(sep).join("/"))
    .filter((file) => !file.split("/").some((part) => excluded.has(part))
      && !DECLARATION_FILE_RE.test(file) && !FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file));
  for (const file of files) {
    const pieces = fixedTextPieces({ file, text: read(root, file) });
    for (const { value, line } of readModels(file, pieces)) {
      add("model id", file, value, line, models.get(value));
    }
    if (file.endsWith(".json")) continue;
    const tokens = pieces.filter((p) => !p.span);
    for (const { value, line } of tokens) {
      if (!jobs.has(value)) add("skill name", file, value, line, skills.get(value));
      for (const match of matchingPersonas(value)) add("persona", file, match, line, declared.personas.get(match));
    }
    for (const { value, owners } of tools.get(file) ?? []) {
      add("tool prefix", file, value, tokens.find((t) => t.value === value)?.line ?? 1, owners);
    }
    tools.delete(file);
  }
  for (const [file, rows] of tools) {
    for (const { value, owners } of rows) add("tool prefix", file, value, 1, owners);
  }
  const items = [...found.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const counts = { filesRead: files.length, packsRead, modelIds: models.size, skillNames: skills.size, prefixes: prefixes.size };
  return { ...declared, items, counts };
}

export function dataProblems(doc, base = false) {
  const kinds = ["model id", "tool prefix"];
  if (doc?.stage === STAGE || (base && doc?.stage === 2)) kinds.push("skill name", "persona");
  else if (!base || doc?.stage !== 1) return [`stage must be ${base ? "1, 2 or " : ""}${STAGE}`];
  if (!Array.isArray(doc?.entries)) return ["the list has no entries array"];
  const problems = [];
  const seen = new Set();
  for (const [i, e] of doc.entries.entries()) {
    const at = `entries[${i}]`;
    if (!kinds.includes(e?.kind) || !nonblank(e.file) || !nonempty(e.value)) {
      problems.push(`${at} needs a kind (${kinds.join(", ")}), file and value`);
      continue;
    }
    if (!Number.isSafeInteger(e.count) || e.count < 1) problems.push(`${at} needs a positive whole count`);
    if (typeof e.issue !== "string" || !/^cinatra#\d+$/.test(e.issue)) problems.push(`${at} needs its issue (cinatra#<n>)`);
    if (seen.has(keyOf(e))) problems.push(`${at} is recorded twice: ${keyOf(e)}`);
    seen.add(keyOf(e));
  }
  return problems;
}

function parseList(text, base = false) {
  const doc = JSON.parse(text);
  if (base && Array.isArray(doc?.entries) && doc.stage === undefined) doc.stage = 1;
  const problems = dataProblems(doc, base);
  if (problems.length) throw new Error(`${RECORDED_REL} is not well formed: ${problems.join(", ")}`);
  return doc;
}

function stoodAtBase({ repoRoot, ref }, { kind, file, value, count }, readModels) {
  if (!ref || kind === "tool prefix" || kind === "persona") return false;
  const r = readFileAtBase(repoRoot, ref, file);
  if (!r.ok) return false;
  try {
    const source = { file, text: r.text };
    const matches = kind === "model id" ? readModels(file, fixedTextPieces(source)) : exactStringLiterals(source);
    return [...matches].filter((t) => t.value === value).length >= count;
  } catch {
    return false;
  }
}

function movedPins({ repoRoot, ref }, pinned) {
  const prior = new Map();
  try {
    for (const file of LOCK_FILES) {
      const r = readFileAtBase(repoRoot, ref, file);
      if (!r.ok) return new Set();
      const { packages } = JSON.parse(r.text);
      if (!Array.isArray(packages)) return new Set();
      for (const { packageName, resolvedSha } of packages) {
        if (!nonblank(packageName) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(resolvedSha)) return new Set();
        if (prior.has(packageName) && prior.get(packageName) !== resolvedSha) return new Set();
        prior.set(packageName, resolvedSha);
      }
    }
  } catch {
    return new Set();
  }
  return new Set(pinned.filter(({ name, sha }) => prior.get(name) !== sha).map(({ name }) => name));
}

/** Against a base before stage 3: the entry's places stand at the base, and
 * the whole-literal reading of that stage did not find them all. */
function onlyWiderReading(base, e, readModels) {
  if (base.stage >= 3 || e.kind !== "model id" || !stoodAtBase(base, e, readModels)) return false;
  if (e.file.endsWith(".json")) return true;
  const { text } = readFileAtBase(base.repoRoot, base.ref, e.file);
  return exactStringLiterals({ file: e.file, text }).filter((t) => t.value === e.value).length < e.count;
}

export function recordedGrowth(base, head, found, lines, jobs) {
  let moved;
  const readModels = modelReader(found.models, head.entries);
  function admitted(e) {
    if (onlyWiderReading(base, e, readModels)) return true;
    if (e.kind === "skill name") {
      if (base.stage < 2) return true;
      if (!jobs) {
        lines.push(`${TAG} ${keyOf(e)}: the base's ${JOB_NAMES_FILE} gives no job names when it is loaded alone. The check reads it only for a new skill entry.`);
        return false;
      }
      if (jobs.has(e.value)) return false;
    }
    if (!stoodAtBase(base, e, readModels)) return false;
    if (found.notRead.length) {
      lines.push(`${TAG} ${keyOf(e)}: check out the unread packs: ${found.notRead.join(", ")}`);
      return false;
    }
    const names = (e.kind === "model id" ? found.models : found.skills).get(e.value);
    if (!names?.size) return false;
    moved ??= movedPins(base, found.pinned);
    return [...names].every((name) => moved.has(name));
  }

  const before = new Map(base.entries.map((e) => [keyOf(e), e]));
  const growth = [];
  for (const e of head.entries) {
    const key = keyOf(e);
    const old = before.get(key);
    before.delete(key);
    if (!old && !admitted(e)) growth.push(`${key} (new)`);
    if (old && e.count > old.count && !onlyWiderReading(base, e, readModels)) growth.push(`${key} (count ${old.count} -> ${e.count})`);
  }
  const dropped = [...before.values()];
  if (dropped.length) {
    for (const item of scanFiles(base.repoRoot, dropped, found).items) {
      const key = keyOf(item);
      if (before.has(key)) growth.push(`${key}. The base records this value and core still holds it here. Keep its entry until core drops the value.`);
    }
  }
  return growth.sort();
}

export function judge(items, entries) {
  const listed = new Map(entries.map((e) => [keyOf(e), e]));
  const newItems = [];
  const widened = [];
  const narrowed = [];
  for (const it of items) {
    const key = keyOf(it);
    const old = listed.get(key);
    listed.delete(key);
    const where = `${it.file}:${it.lines.join(",")} (${it.packages.join(", ") || "recorded only"})`;
    if (!old) newItems.push(`${key} at ${where}`);
    else if (old.count !== it.count) {
      const group = old.count < it.count ? widened : narrowed;
      group.push(`${key} (count ${old.count} -> ${it.count}) at ${where}`);
    }
  }
  return { newItems, widened, narrowed, gone: [...listed.keys()] };
}

export async function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  try {
    const recorded = parseList(read(repoRoot, RECORDED_REL));
    const found = await scan(repoRoot, recorded.entries);
    // The guard is synchronous. Only a new skill needs a second pass after the import.
    let pending;
    const compare = (jobs) => compareFloorWithBase({
      gate: "core-declared-value", envVar: "CORE_DECLARED_VALUE_BASE",
      floorPath: RECORDED_REL, headFloor: recorded, repoRoot, env,
      parse: (text, context) => ({ ...parseList(text, true), ...context }),
      grown: (base, head) => {
        if (base.stage >= 2 && jobs === undefined) {
          const before = new Set(base.entries.map(keyOf));
          if (head.entries.some((e) => e.kind === "skill name" && !before.has(keyOf(e)))) {
            pending = base;
            return [];
          }
        }
        return recordedGrowth(base, head, found, lines, base.ref === pending?.ref ? jobs : null);
      },
    });
    let guard = compare();
    if (pending) guard = compare(await baseJobNames(pending));
    if (guard.baseFloor?.stage < 2) {
      lines.push(`${TAG} floor base guard: the base is at stage 1. This change introduces skill names. Their entries are not compared.`);
    }
    const absent = (path) => readBaseFloor(repoRoot, guard.ref, path, "object").absent === true;
    const first = guard.status === "unreadable" && guard.ref && absent(GATE_REL) && absent(RECORDED_REL);
    if (first) lines.push(`${TAG} floor base guard: the base "${guard.ref}" holds neither the gate nor its list (the change that introduces the check).`);
    else lines.push(...guard.lines);

    if (found.notRead.length) lines.push(`${TAG} not read (not checked out, pinned only for development): ${found.notRead.join(", ")}`);
    const v = judge(found.items, recorded.entries);
    const fail = (title, items, mark) => {
      if (items.length) lines.push(`${TAG} FAIL — ${title}:`, ...items.map((i) => `  ${mark} ${i}`));
    };
    fail("core repeats an unlisted extension value", v.newItems, "+");
    fail("a listed value stands more often than its entry", v.widened, "+");
    fail(`a listed value is gone (remove its entry from ${RECORDED_REL})`, v.gone, "-");
    fail(`a listed value stands less often (lower its count in ${RECORDED_REL})`, v.narrowed, "-");
    const ok = Boolean(guard.ok || first) && !lines.some((line) => line.startsWith(`${TAG} FAIL`));
    const counts = { ...found.counts, items: found.items.length, recorded: recorded.entries.length };
    lines.push(
      `${TAG} ${ok ? "OK" : "FAILED"} — files read ${counts.filesRead}; packs read ${counts.packsRead}; ` +
      `model ids ${counts.modelIds}, skill names ${counts.skillNames}, prefixes ${counts.prefixes}; ` +
      `items ${counts.items}; recorded ${counts.recorded}. See ${GATE_REL} (cinatra#7327).`,
    );
    return { ok, lines, counts, notRead: found.notRead };
  } catch (err) {
    lines.push(`${TAG} FAIL — the check cannot read what it needs: ${err.message}`);
    return { ok: false, lines, counts: null };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    const { items, counts, notRead } = await scan(repoRoot);
    const entries = items.map(({ kind, file, value, count }) => ({ kind, file, value, count, issue: "cinatra#7327" }));
    console.log(JSON.stringify({ stage: STAGE, entries, counts, notRead }, null, 2));
    return;
  }
  const result = await runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

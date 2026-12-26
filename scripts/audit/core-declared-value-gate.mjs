#!/usr/bin/env node
// Core repeats no extension model id, skill name or tool prefix (cinatra#7327).
// See core-declared-value-gate.md for scope and the recorded list.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  JOB_NAMES_FILE, PRODUCT_ROOTS, coreDeclaredJobs, exactStringLiterals,
  readCoreToolRegistrations, walkProductFiles,
} from "../ci/core-extension-border-gate.mjs";
import { LOCK_FILES, packCheckout, packFiles, pinnedPacks, readPinnedJson } from "./lib/assert-extensions-cloned.mjs";
import { compareFloorWithBase, readBaseFloor, readFileAtBase } from "./lib/floor-base-guard.mjs";
import { declaredPrefixes } from "./step-tools-provided-gate.mjs";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RECORDED_REL = "scripts/audit/core-declared-value-gate.recorded.json";
export const GATE_REL = "scripts/audit/core-declared-value-gate.mjs";
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const TAG = "[core-declared-value]";
const KINDS = ["model id", "skill name", "tool prefix"];
const keyOf = ({ kind, file, value }) => `${kind} :: ${file} :: ${value}`;
const nonempty = (s) => typeof s === "string" && s.trim() !== "";
const read = (root, file) => readFileSync(join(root, file), "utf8");

function jobNames(root) {
  if (!existsSync(join(root, JOB_NAMES_FILE))) throw new Error(`${JOB_NAMES_FILE} is missing`);
  return new Set(coreDeclaredJobs(root).filter((j) => j.kind === "job").map((j) => j.name));
}

function baseJobNames({ repoRoot, ref }) {
  let root;
  try {
    const r = readFileAtBase(repoRoot, ref, JOB_NAMES_FILE);
    if (!r.ok) return null;
    root = mkdtempSync(join(tmpdir(), "core-jobs-"));
    const file = join(root, JOB_NAMES_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, r.text);
    return jobNames(root);
  } catch {
    return null;
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

function declarations(root) {
  const pinned = pinnedPacks(root);
  const required = new Set(JSON.parse(read(root, REQUIRED_LOCK)).packages.map((p) => p.packageName));
  const jobs = jobNames(root);
  const models = new Map();
  const skills = new Map();
  const prefixes = new Map();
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
    if (c.capabilities !== undefined) {
      for (const skill of Object.values(object(c.capabilities, "capabilities"))) add(skills, skill, "capabilities");
    }
    for (const f of files) {
      const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(f.rel);
      if (match && !f.link) add(skills, match[1], f.rel);
    }
    for (const prefix of declaredPrefixes(name, pkg) ?? []) add(prefixes, prefix, "mcpPrimitivePrefixes");
  }
  const packsRead = pinned.length - notRead.length;
  if (packsRead && !models.size && !skills.size && !prefixes.size) throw new Error("no declared values were read");
  return { models, skills, prefixes, packsRead, notRead, pinned };
}

export function scan(root, entries = []) {
  const { models, skills, prefixes, packsRead, notRead, pinned } = declarations(root);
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
    if (!nonempty(primitiveName)) throw new Error(`missing primitiveName in the inventory for ${file}`);
    const owners = new Set();
    for (const [prefix, names] of prefixes) {
      if (primitiveName.startsWith(prefix)) for (const name of names) owners.add(name);
    }
    if (!tools.has(file)) tools.set(file, []);
    tools.get(file).push({ value: primitiveName, owners });
  }
  const excluded = new Set(["fixtures", "test-support", "mocks", "e2e"]);
  const files = PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir), [], root))
    .filter((path) => !relative(root, path).split(sep).some((part) => excluded.has(part)));
  for (const path of files) {
    const file = relative(root, path).split(sep).join("/");
    const tokens = exactStringLiterals({ file, text: readFileSync(path, "utf8") });
    for (const { value, line } of tokens) {
      add("model id", file, value, line, models.get(value));
      add("skill name", file, value, line, skills.get(value));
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
  return { items, counts, notRead, pinned, models, skills };
}

export function dataProblems(doc) {
  if (!Array.isArray(doc?.entries)) return ["the list has no entries array"];
  const problems = [];
  const seen = new Set();
  for (const [i, e] of doc.entries.entries()) {
    const at = `entries[${i}]`;
    if (!KINDS.includes(e?.kind) || !nonempty(e.file) || !nonempty(e.value)) {
      problems.push(`${at} needs a kind (${KINDS.join(", ")}), file and value`);
      continue;
    }
    if (!Number.isSafeInteger(e.count) || e.count < 1) problems.push(`${at} needs a positive whole count`);
    if (typeof e.issue !== "string" || !/^cinatra#\d+$/.test(e.issue)) problems.push(`${at} needs its issue (cinatra#<n>)`);
    if (seen.has(keyOf(e))) problems.push(`${at} is recorded twice: ${keyOf(e)}`);
    seen.add(keyOf(e));
  }
  return problems;
}

function parseList(text) {
  const doc = JSON.parse(text);
  const problems = dataProblems(doc);
  if (problems.length) throw new Error(`${RECORDED_REL} is not well formed: ${problems.join(", ")}`);
  return doc;
}

function stoodAtBase({ repoRoot, ref }, { kind, file, value, count }) {
  if (!ref || kind === "tool prefix") return false;
  const r = readFileAtBase(repoRoot, ref, file);
  if (!r.ok) return false;
  try {
    return exactStringLiterals({ file, text: r.text }).filter((t) => t.value === value).length >= count;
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
        if (!nonempty(packageName) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(resolvedSha)) return new Set();
        if (prior.has(packageName) && prior.get(packageName) !== resolvedSha) return new Set();
        prior.set(packageName, resolvedSha);
      }
    }
  } catch {
    return new Set();
  }
  return new Set(pinned.filter(({ name, sha }) => prior.get(name) !== sha).map(({ name }) => name));
}

export function recordedGrowth(base, head, found, lines) {
  let moved, jobs;
  function admitted(e) {
    if (!stoodAtBase(base, e)) return false;
    if (e.kind === "skill name") {
      if (jobs === undefined) jobs = baseJobNames(base);
      if (!jobs || jobs.has(e.value)) return false;
    }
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
    const old = before.get(keyOf(e));
    if (!old && !admitted(e)) growth.push(`${keyOf(e)} (new)`);
    if (old && e.count > old.count) growth.push(`${keyOf(e)} (count ${old.count} -> ${e.count})`);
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

export function runCheck({ repoRoot = REPO_ROOT, env = process.env } = {}) {
  const lines = [];
  try {
    const recorded = parseList(read(repoRoot, RECORDED_REL));
    const found = scan(repoRoot, recorded.entries);
    const guard = compareFloorWithBase({
      gate: "core-declared-value", envVar: "CORE_DECLARED_VALUE_BASE",
      floorPath: RECORDED_REL, headFloor: recorded, repoRoot, env,
      parse: (text, context) => ({ ...parseList(text), ...context }),
      grown: (base, head) => recordedGrowth(base, head, found, lines),
    });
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

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--root");
  const repoRoot = at >= 0 && args[at + 1] ? args[at + 1] : REPO_ROOT;
  if (args.includes("--census")) {
    const { items, counts, notRead } = scan(repoRoot);
    const entries = items.map(({ kind, file, value, count }) => ({ kind, file, value, count, issue: "cinatra#7327" }));
    console.log(JSON.stringify({ entries, counts, notRead }, null, 2));
    return;
  }
  const result = runCheck({ repoRoot });
  for (const line of result.lines) (line.includes("FAIL") ? console.error : console.log)(line);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

#!/usr/bin/env node
// Retention-policy gate.
//
// Reads `src/lib/object-history/retention-policy.ts` and fails CI when the
// policy table cannot be trusted. An object type REGISTERED IN PRODUCTION CODE
// that has no entry in the table is fine: the table's own fallback gives it the
// default policy (`indefinite`), so a type an extension declares needs no line
// in core. What the gate checks instead:
//   1. the table and the default policy can be read;
//   2. the default policy is a valid policy;
//   3. `getRetentionPolicy` falls back to that default for a type with no entry
//      (this is what makes (1) safe to accept: no entry never means "no policy");
//   4. every entry that does exist is a known, well-formed policy
//      (`indefinite`, `duration` with a positive whole number of days, or
//      `tombstone-after` with a positive whole number of days).
// Any failure of 1-4 fails the gate. Types without an entry are only counted.
//
// Discovery: a JS-based file walk over `src/**` + `packages/**`, EXCLUDING
// `**/__tests__/**` and `*.test.ts`, matching `type: "@cinatra-ai/<ns>:<type>"`
// via a JS regex. A `git grep -E "...\\s..."` approach has two failure modes —
// `\s` is not portable across BREs/EREs on every Git build, and the regex
// matches test-fixture types (`@cinatra-ai/dynamic:noKeys`, `@cinatra-ai/x:y`,
// etc.) that should never require a static retention declaration.
//
// Usage: `node scripts/audit/retention-policy-gate.mjs`
// Programmatic: `import { runGate } from "./retention-policy-gate.mjs"`.

import { readFile, readdir } from "node:fs/promises";
import { execSync } from "node:child_process";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const POLICY_FILE = "src/lib/object-history/retention-policy.ts";

function defaultRepoRoot() {
  return execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
}

// Match `type: "@cinatra-ai/<pkg>:<type>"` (no leading word so it also catches
// computed-key + inline-object property usage). Captures the fully-qualified id.
const TYPE_LITERAL_RE = /type:\s*"(@cinatra-ai\/[^"]+)"/g;

// Walk for `.ts`/`.tsx` files under `root`, skipping test files, declaration
// files, node_modules, build output, and dot-dirs. Async generator yields
// absolute paths.
async function* walkTsFiles(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.name === "node_modules" || e.name === "dist" || e.name === "build") continue;
    const p = join(root, e.name);
    if (e.isDirectory()) {
      if (e.name === "__tests__") continue;
      yield* walkTsFiles(p);
      continue;
    }
    if (!e.isFile()) continue;
    if (!e.name.endsWith(".ts") && !e.name.endsWith(".tsx")) continue;
    if (e.name.endsWith(".test.ts") || e.name.endsWith(".test.tsx")) continue;
    if (e.name.endsWith(".d.ts")) continue;
    yield p;
  }
}

// Extract the set of declared types from the policy file. Matches quoted keys
// in the RETENTION_POLICIES object literal — covers both dotted (`blog.post`)
// and namespaced (`@cinatra-ai/asset-blog:blog-post`) forms.
export async function loadDeclaredTypes(repoRoot = defaultRepoRoot()) {
  const content = await readFile(resolve(repoRoot, POLICY_FILE), "utf8");
  const declared = new Set();
  const re = /^\s*"([^"]+)"\s*:\s*\{/gm;
  let m;
  while ((m = re.exec(content)) !== null) declared.add(m[1]);
  return declared;
}

// The policy kinds `RetentionPolicy` (src/lib/object-history/types.ts) allows,
// with the extra fields each one carries.
const POLICY_KINDS = {
  indefinite: [],
  duration: ["days"],
  "tombstone-after": ["days"],
};

// Check one policy written as an object literal, e.g. `{ kind: "duration", days: 30 }`.
// Returns a list of problems; empty means valid. Fail-closed: anything that is
// not exactly a known kind with exactly its fields is a problem.
export function policyProblems(literal) {
  const m = /^\{\s*([^{}]*?)\s*,?\s*\}$/.exec(literal.trim());
  if (!m) return [`not an object literal: ${literal.trim()}`];
  const fields = new Map();
  if (m[1] !== "") {
    for (const part of m[1].split(",")) {
      const f = /^\s*(kind|days)\s*:\s*("[^"]*"|\d+)\s*$/.exec(part);
      if (!f) return [`unreadable field "${part.trim()}"`];
      if (fields.has(f[1])) return [`field "${f[1]}" is written twice`];
      fields.set(f[1], f[2]);
    }
  }
  const kindRaw = fields.get("kind");
  if (kindRaw === undefined || !kindRaw.startsWith('"')) return ["no kind"];
  const kind = kindRaw.slice(1, -1);
  if (!Object.prototype.hasOwnProperty.call(POLICY_KINDS, kind)) {
    return [`unknown kind "${kind}"`];
  }
  const problems = [];
  const allowed = new Set(["kind", ...POLICY_KINDS[kind]]);
  for (const name of fields.keys()) {
    if (!allowed.has(name)) problems.push(`kind "${kind}" takes no field "${name}"`);
  }
  for (const name of POLICY_KINDS[kind]) {
    const v = fields.get(name);
    if (v === undefined) problems.push(`kind "${kind}" needs "${name}"`);
    else if (!/^\d+$/.test(v) || Number(v) < 1 || !Number.isSafeInteger(Number(v))) {
      problems.push(`"${name}" must be a positive whole number, got ${v}`);
    }
  }
  return problems;
}

// Blank out the comments of TypeScript source, string-aware: `//` or `/*` inside
// a string ("a//b", 'x', `y`) is text, not a comment. Comment characters become
// spaces and line breaks stay, so line structure and the entry regexes below see
// the same lines as before. An unterminated block comment blanks the rest of the
// file, which then fails the reads below (fail-closed).
export function stripComments(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (text[j] === "\\") j += 1;
        if (c !== "`" && text[j] === "\n") break;
        j += 1;
      }
      out += text.slice(i, Math.min(j + 1, n));
      i = j + 1;
    } else if (c === "/" && d === "/") {
      while (i < n && text[i] !== "\n") {
        out += " ";
        i += 1;
      }
    } else if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      for (; i < stop; i += 1) out += text[i] === "\n" ? "\n" : " ";
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

// Read the table, the default and the fallback from the policy file's text and
// return `{ entries, problems }`: `entries` is a Map of type -> literal; every
// reason the table cannot be trusted is in `problems`.
export function inspectPolicyFile(rawContent) {
  const content = stripComments(rawContent);
  const problems = [];
  const entries = new Map();

  const start = /const\s+RETENTION_POLICIES\s*:\s*Record<string,\s*RetentionPolicy>\s*=\s*\{/.exec(content);
  let block = "";
  if (!start) {
    problems.push("RETENTION_POLICIES table not found");
  } else {
    const rest = content.slice(start.index + start[0].length);
    const end = rest.search(/^\};/m);
    if (end < 0) problems.push("end of the RETENTION_POLICIES table not found");
    else block = rest.slice(0, end);
  }

  const keyLines = block.match(/^[ \t]*"[^"\n]*"[ \t]*:/gm) ?? [];
  const entryRe = /^[ \t]*"([^"\n]+)"[ \t]*:[ \t]*(\{[^{}]*\})[ \t]*,?[ \t]*$/gm;
  let m;
  let matched = 0;
  while ((m = entryRe.exec(block)) !== null) {
    matched += 1;
    if (entries.has(m[1])) problems.push(`entry "${m[1]}" is written twice`);
    entries.set(m[1], m[2]);
    for (const p of policyProblems(m[2])) problems.push(`entry "${m[1]}": ${p}`);
  }
  if (keyLines.length !== matched) {
    problems.push("an entry of RETENTION_POLICIES is not written as `\"type\": { kind: ... },` on one line");
  }

  const def = /const\s+DEFAULT_POLICY\s*:\s*RetentionPolicy\s*=\s*(\{[^{}]*\})\s*;/.exec(content);
  if (!def) {
    problems.push("DEFAULT_POLICY not found");
  } else {
    for (const p of policyProblems(def[1])) problems.push(`DEFAULT_POLICY: ${p}`);
  }
  if (!/return\s+RETENTION_POLICIES\[objectType\]\s*\?\?\s*DEFAULT_POLICY\s*;/.test(content)) {
    problems.push("getRetentionPolicy no longer falls back to DEFAULT_POLICY for a type with no entry");
  }
  return { entries, problems };
}

// Discover every `type: "@cinatra-ai/..."` literal in PRODUCTION TypeScript
// under `rootDirs`. Test files are skipped — fixture types like
// `@cinatra-ai/dynamic:noKeys` register throwaway types in unit tests and
// must NOT require a static retention declaration. `rootDirs` is parameterized
// for testability against a synthetic tree.
export async function loadDiscoveredTypes(
  repoRoot = defaultRepoRoot(),
  rootDirs = ["src", "packages"],
) {
  const types = new Set();
  for (const rd of rootDirs) {
    const root = resolve(repoRoot, rd);
    for await (const file of walkTsFiles(root)) {
      let content;
      try {
        content = await readFile(file, "utf8");
      } catch {
        continue;
      }
      for (const m of content.matchAll(TYPE_LITERAL_RE)) {
        types.add(m[1]);
      }
    }
  }
  return types;
}

// Programmatic entry point — structured report. Throws on IO errors; callers
// decide whether to `process.exit(1)` on `invalid.length > 0`.
//   declared  — types with an entry in the table
//   discovered — types registered in production code
//   defaulted — discovered types with no entry; they get the default policy
//   invalid   — every reason the policy file cannot be trusted
export async function runGate(repoRoot = defaultRepoRoot(), rootDirs = ["src", "packages"]) {
  const [content, discovered] = await Promise.all([
    readFile(resolve(repoRoot, POLICY_FILE), "utf8"),
    loadDiscoveredTypes(repoRoot, rootDirs),
  ]);
  const { entries, problems } = inspectPolicyFile(content);
  const declared = new Set(entries.keys());
  const defaulted = [];
  for (const t of discovered) {
    if (!declared.has(t)) defaulted.push(t);
  }
  return { declared, discovered, defaulted, invalid: problems };
}

async function main() {
  const repoRoot = defaultRepoRoot();
  const { declared, discovered, defaulted, invalid } = await runGate(repoRoot);
  if (invalid.length === 0) {
    console.log(
      `[retention-policy-gate] clean — ${declared.size} declared, ${discovered.size} discovered, ${defaulted.length} on the default policy.`,
    );
    process.exit(0);
  }
  console.error(`[retention-policy-gate] ${POLICY_FILE} cannot be trusted:\n`);
  for (const p of invalid) console.error(`  ${p}`);
  console.error(
    `\nFix: every entry is { kind: "indefinite" }, { kind: "duration", days: N } or { kind: "tombstone-after", days: N } (N a positive whole number), and the default policy stays valid.`,
  );
  process.exit(1);
}

// Only invoke main() when this file is executed directly (not when imported).
const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirect) {
  main().catch((e) => {
    console.error("[retention-policy-gate] fatal:", e);
    process.exit(2);
  });
}

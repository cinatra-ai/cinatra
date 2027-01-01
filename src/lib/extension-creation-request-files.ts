import "server-only";

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PackageNotReadError, readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";
import { readSkillPackagingSignalsFromStore } from "@/lib/skill-packaging-install-gate";
import { ScannerError } from "../../scripts/extensions/lib/conformance-rules.mjs";
import { NPM_PACKAGE_NAME_RE } from "@/lib/extension-materialization-plan-core";
import type { ExtensionCreationRequestKind, ProposedFile } from "@/lib/extension-creation-request-store";

// ---------------------------------------------------------------------------
// The file set of a proposed artifact type or skill package, checked at propose
// time (cinatra#6304).
//
// Two layers, in this order:
//   1. THE PAYLOAD RULES of a proposal (this file): how many files, how large
//      each one and all together, and that every path is a plain package-relative
//      path. They guard storage and the temporary folder below; no conformance
//      rule says anything about them.
//   2. THE KIND'S MANIFEST RULES: the same two readers the install road runs
//      (`extension-install-pipeline.ts`, before any durable step), over the
//      proposed files placed in a fresh temporary folder: the skill packaging
//      verdict (`readSkillPackagingSignalsFromStore`) and the kind role and
//      manifest rules of the shared conformance check
//      (`readKindRoleFindingsFromStore`, scripts/extensions/lib/conformance-rules.mjs).
//      No rule is copied here: a finding is reported with the rule's own id
//      (a packaging verdict code as `skill-packaging.<code>`).
//
// A proposed file is only ever written as text into that temporary folder and
// read by the rules; it is never executed or imported, and the folder is
// removed before the answer. Nothing is written to the live source tree or the
// registry.
//
// ONE CHILD PROCESS: when package.json declares `cinatra.logo` and the file is
// there, the shared logo rule runs `npm pack --dry-run --json --ignore-scripts`
// in the folder (its packlist step; the shared rules offer no way to skip it).
// No script runs (`--ignore-scripts`). npm reads its project configuration only
// from `<folder>/.npmrc` (the folder holds package.json, so it is npm's local
// prefix), and that file is refused by the payload rules, so registry, tokens
// and cache come from the server's own configuration alone. `publishConfig` in
// package.json is read by npm's publish, unpublish and config commands, not by
// pack. A directory pack makes no registry request; npm's update notifier is
// the only request, to the server's configured registry.
// The pack loads the folder as a package tree: package.json `workspaces`
// (globs that accept `..`) and `bundleDependencies` would make it walk and read
// outside the folder with no time limit, so both are refused; so are `..` and
// absolute paths in the path fields (`files` entries are stat()ed relative to
// the folder), lockfiles (parsed by the tree loader), and JSON nested deeper
// than MAX_JSON_DEPTH (the rules walk JSON recursively).
//
// Stated limits: file contents are UTF-8 text (a binary file, such as an
// image, cannot be proposed yet); the rules the install road does not run yet
// (named in extension-kind-role-install-gate.ts) do not run here either.
// ---------------------------------------------------------------------------

export const PROPOSAL_FILE_LIMITS = Object.freeze({
  maxFiles: 100,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
});

export const PROPOSAL_FILE_RULES = Object.freeze({
  noFiles: "proposal.files-missing",
  tooManyFiles: "proposal.files-count",
  fileTooLarge: "proposal.file-size",
  totalTooLarge: "proposal.files-total-size",
  pathAbsolute: "proposal.path-absolute",
  pathTraversal: "proposal.path-traversal",
  pathInvalid: "proposal.path-invalid",
  pathDuplicate: "proposal.path-duplicate",
  pathConflict: "proposal.path-conflict",
  packageManagerConfig: "proposal.package-manager-config",
  contentInvalid: "proposal.content-invalid",
  codeUnreadable: "proposal.code-unreadable",
  packageJsonMissing: "proposal.package-json-missing",
  packageJsonInvalid: "proposal.package-json-invalid",
  kindMismatch: "proposal.kind-mismatch",
  packageNameInvalid: "proposal.package-name-invalid",
  packageVersionInvalid: "proposal.package-version-invalid",
  packageJsonField: "proposal.package-json-field",
  packageJsonPath: "proposal.package-json-path",
  nestingTooDeep: "proposal.nesting-too-deep",
  notRead: "proposal.not-read",
  checkBusy: "proposal.check-busy",
  refusalsTruncated: "proposal.refusals-truncated",
});

/** At most this many refusals are returned; one more entry says how many were left out. */
export const MAX_PROPOSAL_REFUSALS = 20;

/** One reason a proposal is refused, with the rule that refuses it. */
export type ProposalRefusal = { rule: string; file?: string; detail: string };

export type ProposalFilesVerdict =
  | { ok: true; packageName: string; packageVersion: string }
  | { ok: false; refusals: ProposalRefusal[] };

/** Folders the shared rules leave out; a file there would escape them, so it is refused (any letter case). */
const LEFT_OUT_SEGMENTS = new Set(["node_modules", ".git"]);

/**
 * Configuration files of npm and the other package managers, refused at any
 * depth and in any letter case. The manifest rules may run `npm pack
 * --dry-run` in the proposal's folder (the logo's packlist step), and npm reads
 * `<folder>/.npmrc` as project configuration (registry, tokens with `${VAR}`
 * expanded from the server's environment, cache). The other names are read by
 * no tool the check runs today; they are refused so that no package-manager
 * configuration of a member ever sits in a folder a tool runs in. `.npmignore`
 * stays allowed: it only selects which files npm lists.
 */
const PACKAGE_MANAGER_CONFIG_FILES = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "pnpm-workspace.yaml",
  "bunfig.toml",
  // Lockfiles: npm's package tree loader parses them when it loads the folder;
  // a declarative artifact type or skill package has no use for one.
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);

/** The deepest JSON nesting a proposed `.json` file may have (the rules walk JSON recursively). */
export const MAX_JSON_DEPTH = 64;

/**
 * package.json keys npm's pack reads as a package TREE rather than as data:
 * `workspaces` globs are expanded relative to the folder and accept `..`, and
 * `bundleDependencies` makes npm walk the named packages' folders. No kind
 * needs them (the shared rules only read `bundleDependencies` for the UI
 * dependency rule; none requires it).
 */
const TREE_KEYS = ["workspaces", "bundleDependencies", "bundledDependencies"] as const;

/** package.json fields that hold package-relative paths. */
const PATH_FIELDS = ["main", "browser", "bin", "man", "directories", "files"] as const;

/** A NUL character or a lone surrogate: text that Postgres `jsonb` cannot store. */
const UNSTORABLE_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** True when `p` is absolute or has a `..` segment (`/` or `\\` separated). */
function escapesPackage(p: string): boolean {
  const q = p.replace(/^!+/, ""); // a negated `files` entry names a path all the same
  return /^[\\/]|^[A-Za-z]:/.test(q) || q.split(/[\\/]/).includes("..");
}

/** The deepest bracket nesting of a JSON text, read without recursion (strings skipped). */
function jsonDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++; // backslash: skip the escaped character
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 91 || c === 123) max = Math.max(max, ++depth);
    else if (c === 93 || c === 125) depth--;
  }
  return max;
}

/** Every string under a package.json path field (objects and arrays walked; depth is already bounded). */
function pathStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) pathStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) pathStrings(v, out);
  return out;
}

function pathRefusal(p: unknown): ProposalRefusal | null {
  const R = PROPOSAL_FILE_RULES;
  if (typeof p !== "string" || p.length === 0 || p.length > 512) {
    return { rule: R.pathInvalid, detail: "a path is a non-empty string of at most 512 characters" };
  }
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) {
    return { rule: R.pathAbsolute, file: p, detail: "a path is relative to the package root" };
  }
  if (p.includes("\\") || /[\u0000-\u001f\u007f-\u009f]/.test(p) || UNSTORABLE_TEXT.test(p)) {
    return { rule: R.pathInvalid, file: p, detail: "a path uses `/` and holds no backslash, control character or lone surrogate" };
  }
  const segments = p.split("/");
  if (segments.some((s) => s === "..")) {
    return { rule: R.pathTraversal, file: p, detail: "a path does not leave the package (`..`)" };
  }
  if (segments.some((s) => s === "" || s === ".")) {
    return { rule: R.pathInvalid, file: p, detail: "a path holds no empty or `.` segment" };
  }
  if (segments.some((s) => s.endsWith(".") || s.endsWith(" ") || s.includes(":"))) {
    return { rule: R.pathInvalid, file: p, detail: "a path segment does not end in `.` or a space and holds no `:`" };
  }
  if (segments.some((s) => Buffer.byteLength(s, "utf8") > 255)) {
    return { rule: R.pathInvalid, file: p, detail: "a path segment holds at most 255 bytes" };
  }
  if (segments.some((s) => LEFT_OUT_SEGMENTS.has(s.toLowerCase()))) {
    return { rule: R.pathInvalid, file: p, detail: "a package carries no `node_modules` or `.git` folder" };
  }
  if (PACKAGE_MANAGER_CONFIG_FILES.has(segments[segments.length - 1]!.toLowerCase())) {
    return {
      rule: R.packageManagerConfig,
      file: p,
      detail: "a proposal carries no npm or package-manager configuration file (.npmrc, .yarnrc, .yarnrc.yml, .pnpmfile.cjs, .pnpmfile.mjs, pnpm-workspace.yaml, bunfig.toml)",
    };
  }
  return null;
}

/** The list a member gets back: at most MAX_PROPOSAL_REFUSALS, plus one entry naming how many were left out. */
function bounded(refusals: ProposalRefusal[]): ProposalRefusal[] {
  if (refusals.length <= MAX_PROPOSAL_REFUSALS) return refusals;
  return [
    ...refusals.slice(0, MAX_PROPOSAL_REFUSALS),
    { rule: PROPOSAL_FILE_RULES.refusalsTruncated, detail: `${refusals.length - MAX_PROPOSAL_REFUSALS} more refusals are not listed` },
  ];
}

/**
 * The version rule, given by the caller: the agent road's own rule,
 * `semver.valid(version) === version` (an exact semantic version written in
 * its canonical form, so a leading zero or a `v` in front is refused). The caller passes
 * it because the semver package is a dependency of the agents package, not of
 * the application root.
 */
export type ProposalVersionRule = { isExactVersion: (version: string) => boolean };

/** The payload rules (layer 1). Pure; reads nothing from disk. */
export function checkProposalPayload(
  kind: ExtensionCreationRequestKind,
  files: readonly ProposedFile[],
  rules: ProposalVersionRule,
): ProposalFilesVerdict {
  const R = PROPOSAL_FILE_RULES;
  const L = PROPOSAL_FILE_LIMITS;
  const refusals: ProposalRefusal[] = [];
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, refusals: [{ rule: R.noFiles, detail: "a proposal carries every file of the package, package.json included" }] };
  }
  if (files.length > L.maxFiles) {
    return { ok: false, refusals: [{ rule: R.tooManyFiles, detail: `a proposal carries at most ${L.maxFiles} files (${files.length} given)` }] };
  }
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    const bad = pathRefusal(f?.path);
    if (bad) {
      refusals.push(bad);
      continue;
    }
    if (typeof f.content !== "string") {
      refusals.push({ rule: R.contentInvalid, file: f.path, detail: "a file's content is text" });
      continue;
    }
    if (UNSTORABLE_TEXT.test(f.content)) {
      refusals.push({ rule: R.contentInvalid, file: f.path, detail: "a file's text holds no NUL character and no lone surrogate" });
    }
    if (f.path.toLowerCase().endsWith(".json") && jsonDepth(f.content) > MAX_JSON_DEPTH) {
      refusals.push({ rule: R.nestingTooDeep, file: f.path, detail: `a JSON file nests at most ${MAX_JSON_DEPTH} levels deep` });
    }
    // Normalized and case-folded: two paths that differ only in case or in
    // Unicode composition are one file on a case-insensitive or normalizing disk.
    const key = f.path.normalize("NFC").toLowerCase();
    if (seen.has(key)) refusals.push({ rule: R.pathDuplicate, file: f.path, detail: "each path appears once" });
    seen.add(key);
    const bytes = Buffer.byteLength(f.content, "utf8");
    total += bytes;
    if (bytes > L.maxFileBytes) {
      refusals.push({ rule: R.fileTooLarge, file: f.path, detail: `a file holds at most ${L.maxFileBytes} bytes (${bytes} given)` });
    }
  }
  if (total > L.maxTotalBytes) {
    refusals.push({ rule: R.totalTooLarge, detail: `all files together hold at most ${L.maxTotalBytes} bytes (${total} given)` });
  }
  // A file and a folder of the same name cannot both exist (`a` and `a/b`).
  for (const f of files) {
    if (typeof f?.path !== "string") continue;
    const parts = f.path.normalize("NFC").toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) {
        refusals.push({ rule: R.pathConflict, file: f.path, detail: `a path is not both a file and a folder (${parts.slice(0, i).join("/")})` });
        break;
      }
    }
  }
  if (refusals.length > 0) return { ok: false, refusals: bounded(refusals) };

  const manifestFile = files.find((f) => f.path === "package.json");
  if (!manifestFile) {
    return { ok: false, refusals: [{ rule: R.packageJsonMissing, detail: "a package carries package.json at its root" }] };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestFile.content);
  } catch {
    manifest = null;
  }
  const m = manifest as { name?: unknown; version?: unknown; cinatra?: { kind?: unknown } } | null;
  if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.name !== "string" || !m.name || typeof m.version !== "string" || !m.version) {
    return { ok: false, refusals: [{ rule: R.packageJsonInvalid, file: "package.json", detail: "package.json is a JSON object with a `name` and a `version`" }] };
  }
  const fieldRefusals: ProposalRefusal[] = [];
  if (m.name.length > 214 || !NPM_PACKAGE_NAME_RE.test(m.name)) {
    fieldRefusals.push({ rule: R.packageNameInvalid, file: "package.json", detail: "`name` is an npm package name (lower case, at most 214 characters, optionally scoped)" });
  }
  if (m.version.length > 64 || !rules.isExactVersion(m.version)) {
    fieldRefusals.push({ rule: R.packageVersionInvalid, file: "package.json", detail: "`version` is an exact semantic version of at most 64 characters" });
  }
  const record = m as Record<string, unknown>;
  for (const key of TREE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      fieldRefusals.push({ rule: R.packageJsonField, file: "package.json", detail: `package.json carries no \`${key}\`: npm would read it as a package tree, outside the package` });
    }
  }
  for (const key of PATH_FIELDS) {
    const bad = pathStrings(record[key]).find(escapesPackage);
    if (bad !== undefined) {
      fieldRefusals.push({ rule: R.packageJsonPath, file: "package.json", detail: `\`${key}\` names only package-relative paths (no absolute path, no \`..\`): ${JSON.stringify(bad.slice(0, 100))}` });
    }
  }
  if (fieldRefusals.length > 0) return { ok: false, refusals: bounded(fieldRefusals) };
  const declared = m.cinatra && typeof m.cinatra === "object" ? m.cinatra.kind : undefined;
  if (declared !== kind) {
    return {
      ok: false,
      refusals: [{ rule: R.kindMismatch, file: "package.json", detail: `this tool proposes a package of the kind "${kind}"; its manifest's \`cinatra.kind\` names ${JSON.stringify(declared ?? null)}` }],
    };
  }
  return { ok: true, packageName: m.name, packageVersion: m.version };
}

/** How long a proposal waits for the checks of other proposals before it is refused. */
const TURN_WAIT_MS = 60_000;
const CHECK_BUSY = new Error("Another proposal is being checked. Try again in a moment.");
// On globalThis: the server can hold this file more than once.
const GLOBAL = globalThis as { __cinatraLastProposalCheck?: Promise<void> };

/** Runs `read` when the readings asked for before have ended: one runs at a time, since each has a thread with its own memory. */
async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  const before = GLOBAL.__cinatraLastProposalCheck ?? Promise.resolve();
  const turn = Promise.withResolvers<void>();
  GLOBAL.__cinatraLastProposalCheck = before.then(() => turn.promise);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const busy = new Promise<never>((_, reject) => void (timer = setTimeout(() => reject(CHECK_BUSY), TURN_WAIT_MS)));
    await Promise.race([before, busy]);
    return await read();
  } finally {
    clearTimeout(timer);
    turn.resolve();
  }
}

/**
 * The full propose-time check: the payload rules, then the kind's manifest
 * rules over the files placed in a fresh temporary folder (removed again).
 */
export async function checkProposedFiles(
  kind: ExtensionCreationRequestKind,
  files: readonly ProposedFile[],
  rules: ProposalVersionRule,
): Promise<ProposalFilesVerdict> {
  const payload = checkProposalPayload(kind, files, rules);
  if (!payload.ok) return payload;
  const dir = await mkdtemp(path.join(tmpdir(), "cinatra-proposal-"));
  try {
    for (const f of files) {
      const abs = path.join(dir, ...f.path.split("/"));
      // The payload rules already refused every path that could leave the folder; this is the backstop.
      if (!abs.startsWith(dir + path.sep)) {
        return { ok: false, refusals: [{ rule: PROPOSAL_FILE_RULES.pathTraversal, file: f.path, detail: "a path does not leave the package" }] };
      }
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, f.content, { encoding: "utf8", flag: "wx" });
    }
    let packaging: Awaited<ReturnType<typeof readSkillPackagingSignalsFromStore>>;
    let findings: Awaited<ReturnType<typeof readKindRoleFindingsFromStore>>;
    try {
      packaging = await readSkillPackagingSignalsFromStore(dir);
      findings = await inTurn(() => readKindRoleFindingsFromStore(dir));
    } catch (err) {
      if (err instanceof PackageNotReadError) return { ok: false, refusals: [{ rule: PROPOSAL_FILE_RULES.notRead, detail: err.reason }] };
      if (err === CHECK_BUSY) return { ok: false, refusals: [{ rule: PROPOSAL_FILE_RULES.checkBusy, detail: CHECK_BUSY.message }] };
      // Nesting deep enough to exhaust the stack of a recursive reader (code the parser walks, JSON a rule walks).
      if (err instanceof RangeError && /call stack/i.test(err.message)) {
        return { ok: false, refusals: [{ rule: PROPOSAL_FILE_RULES.nestingTooDeep, detail: "a file nests too deeply for the rules to read it" }] };
      }
      // A code file the shared rules' parser cannot read is the member's input, not a fault of the check.
      if (err instanceof ScannerError && /does not parse/.test(err.message)) {
        return { ok: false, refusals: [{ rule: PROPOSAL_FILE_RULES.codeUnreadable, detail: err.message.slice(0, 500) }] };
      }
      throw err;
    }
    const refusals: ProposalRefusal[] = [
      ...packaging.violations.map((v) => ({ rule: `skill-packaging.${v.code}`, ...(v.path ? { file: v.path } : {}), detail: v.message })),
      ...findings.map((f) => ({ rule: f.rule, file: f.file, detail: f.detail })),
    ];
    return refusals.length > 0 ? { ok: false, refusals: bounded(refusals) } : payload;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

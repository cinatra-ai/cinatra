import "server-only";

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";
import { readSkillPackagingSignalsFromStore } from "@/lib/skill-packaging-install-gate";
import { ScannerError } from "../../scripts/extensions/lib/conformance-rules.mjs";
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
]);

/** A NUL character or a lone surrogate: text that Postgres `jsonb` cannot store. */
const UNSTORABLE_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function pathRefusal(p: unknown): ProposalRefusal | null {
  const R = PROPOSAL_FILE_RULES;
  if (typeof p !== "string" || p.length === 0 || p.length > 512) {
    return { rule: R.pathInvalid, detail: "a path is a non-empty string of at most 512 characters" };
  }
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) {
    return { rule: R.pathAbsolute, file: p, detail: "a path is relative to the package root" };
  }
  if (p.includes("\\") || /[\u0000-\u001f]/.test(p) || UNSTORABLE_TEXT.test(p)) {
    return { rule: R.pathInvalid, file: p, detail: "a path uses `/` and holds no backslash, control character or lone surrogate" };
  }
  const segments = p.split("/");
  if (segments.some((s) => s === "..")) {
    return { rule: R.pathTraversal, file: p, detail: "a path does not leave the package (`..`)" };
  }
  if (segments.some((s) => s === "" || s === ".")) {
    return { rule: R.pathInvalid, file: p, detail: "a path holds no empty or `.` segment" };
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

/** The payload rules (layer 1). Pure; reads nothing from disk. */
export function checkProposalPayload(
  kind: ExtensionCreationRequestKind,
  files: readonly ProposedFile[],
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
  const declared = m.cinatra && typeof m.cinatra === "object" ? m.cinatra.kind : undefined;
  if (declared !== kind) {
    return {
      ok: false,
      refusals: [{ rule: R.kindMismatch, file: "package.json", detail: `this tool proposes a package of the kind "${kind}"; its manifest's \`cinatra.kind\` names ${JSON.stringify(declared ?? null)}` }],
    };
  }
  return { ok: true, packageName: m.name, packageVersion: m.version };
}

/**
 * The full propose-time check: the payload rules, then the kind's manifest
 * rules over the files placed in a fresh temporary folder (removed again).
 */
export async function checkProposedFiles(
  kind: ExtensionCreationRequestKind,
  files: readonly ProposedFile[],
): Promise<ProposalFilesVerdict> {
  const payload = checkProposalPayload(kind, files);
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
    const packaging = await readSkillPackagingSignalsFromStore(dir);
    let findings: Awaited<ReturnType<typeof readKindRoleFindingsFromStore>>;
    try {
      findings = await readKindRoleFindingsFromStore(dir);
    } catch (err) {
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

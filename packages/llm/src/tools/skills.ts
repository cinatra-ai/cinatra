/**
 * Skill tools for the unified LLM orchestration layer.
 *
 * Skills are exposed as LlmTool definitions so the LLM decides when to
 * read and apply them. SKILL.md content is never dumped into the system
 * prompt — only skill IDs and descriptions are listed so the LLM knows
 * what's available.
 *
 * All skill information is retrieved through the skills package library
 * via createDeterministicSkillsClient().
 */

import * as path from "node:path";
import { existsSync, promises as fsPromises } from "node:fs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseFrontmatter, readSkillFileContent, type SkillSource } from "@cinatra-ai/skills";
import {
  extractOneHopReferences,
  injectedSkillMembers,
  planInlineExpansion,
  resolveInlineSkillBudgetBytes,
  type InjectedSkillDrop,
  type InjectedSkillMember,
  type InlineExpansionUnit,
  type ResolvedInjectedSkillSet,
} from "@cinatra-ai/skills/injection";
import { createDeterministicSkillsClient } from "@cinatra-ai/skills/mcp-client";
// The lifecycle store's own revision reads (cinatra#6534): the active head and
// the content of one revision of one skill. Already reachable from this package
// through the registry's database read.
import {
  readSkillActiveRevisionFromDatabase,
  readSkillRevisionContentForRollback,
} from "@/lib/database";
import { getActorContext } from "../actor-context";
import { PinnedSkillRevisionUnreadableError } from "../errors";
import type {
  SkillExposureEntry,
  LlmTool,
  LlmShellTool,
  LlmMcpServerTool,
  LlmWebSearchTool,
  SandboxStagedSkill,
  SandboxStagedSkillFile,
} from "../types";

type SkillSummary = {
  id: string;
  name: string;
  slug: string;
  description: string;
  /** Path to the SKILL.md file (from the skills package MCP primitive). */
  sourcePath?: string;
  /** Path to the skill directory (derived from sourcePath via path.dirname). */
  directoryPath?: string;
  /**
   * The SkillSource descriptor as recorded on the resolved catalog row.
   * Carried through resolveSkills so downstream shell mounting (local +
   * OpenAI Docker) can observe the active-head/digest revision and source
   * origin without re-fetching the catalog. Resolved FRESH on every call
   * (the deterministic-skills-client `installed.get` always reads the
   * current catalog state) so a digest/active-head flip is picked up at the
   * next mount, not cached against a stale snapshot.
   *
   * Consumers do NOT yet route content reads through `source`. This field is
   * the seam.
   */
  source?: SkillSource | null;
  /**
   * The revision the run pinned for this skill, read from the revision store,
   * active or not (cinatra#6534, cinatra#6966). Read once, when the skill is
   * mounted; every read of the skill's files then comes from it, never from disk.
   */
  pinned?: PinnedSkillRevision;
};

/** The SKILL.md text and the other files of ONE stored revision of a skill. */
export type PinnedSkillRevision = {
  body: string;
  /** Every stored file besides SKILL.md, by its path in the skill folder. */
  files: ReadonlyMap<string, Buffer>;
};

/**
 * Reads the files core stored with one revision of one skill; null when it
 * stored none. Core owns that store and passes the read in (cinatra#6966).
 */
export type SkillRevisionFilesReader = (
  skillId: string,
  revisionId: string,
) => { files: ReadonlyArray<{ path: string; bytes: Buffer }> } | null;

// ---------------------------------------------------------------------------
// Pinned revisions of the skills chosen for a run (cinatra#6534)
//
// The run-start choice pins each chosen skill to a revision
// (`run_selected_skill_revisions`), and the injected member carries it. Every
// delivery way delivers that revision's body and files: the instruction text way
// reads the member's revision itself; the hosted reader and the provider container
// are reached through the delivery adapter, whose contract carries skill ids only,
// so the caller runs the adapter inside `withPinnedSkillRevisions` and the core
// reads below look the pin up. A pinned revision that cannot be delivered fails
// the step; it never falls back to the current revision.
// ---------------------------------------------------------------------------

const pinnedRevisionScope = new AsyncLocalStorage<{
  pins: ReadonlyMap<string, string>;
  readFiles: SkillRevisionFilesReader | undefined;
}>();

/**
 * Run `fn` with the pinned revision of each chosen skill (skill id -> revision
 * id) in scope, and with the caller's read of a revision's stored files.
 */
export function withPinnedSkillRevisions<T>(
  pins: ReadonlyMap<string, string>,
  fn: () => Promise<T>,
  readFiles?: SkillRevisionFilesReader,
): Promise<T> {
  return pins.size > 0 ? pinnedRevisionScope.run({ pins, readFiles }, fn) : fn();
}

/** The revision the delivery in progress must deliver for this skill, or null when it is not pinned. */
export function pinnedSkillRevisionFor(skillId: string): string | null {
  return pinnedRevisionScope.getStore()?.pins.get(skillId) ?? null;
}

const CONTENT_PIN_PREFIX = "content:";
const UNPINNED_PREFIX = "unpinned:";
/** The path a stored revision keeps its SKILL.md under. */
const SKILL_ROUTER_FILE = "SKILL.md";

/**
 * Where a pinned revision stands against the skill's current head:
 *  - `none`: nothing to keep (no pin, or the run-start choice recorded the skill
 *    as unpinned), so the installed skill is delivered;
 *  - `current`: the pin IS the active revision, so the installed skill is it;
 *  - `earlier`: the skill was revised after the choice; the pinned revision must
 *    be read from the revision store.
 * A content pin (a head without a revision id) that no longer matches the head
 * cannot be read back and throws.
 */
export function pinnedRevisionState(
  skillId: string,
  revisionId: string | null | undefined,
): "none" | "current" | "earlier" {
  const pin = typeof revisionId === "string" ? revisionId.trim() : "";
  if (pin === "" || pin.startsWith(UNPINNED_PREFIX)) return "none";
  const head = readSkillActiveRevisionFromDatabase(skillId);
  if (pin.startsWith(CONTENT_PIN_PREFIX)) {
    if (head?.contentDigest && head.contentDigest === pin.slice(CONTENT_PIN_PREFIX.length)) return "current";
    throw new PinnedSkillRevisionUnreadableError(
      skillId,
      pin,
      "the skill's content changed after the run-start choice and the store keeps no revision for the pinned content",
    );
  }
  return head?.activeRevisionId === pin ? "current" : "earlier";
}

/**
 * The SKILL.md text of the revision a run pinned for a skill, and the id that
 * revision is stored under, read from the revision store whether or not that
 * revision is the skill's active one; null only when nothing is pinned (deliver
 * the installed skill). The installed copy on disk is a projection a rollback
 * does not rewrite, so a pinned revision is never delivered from it
 * (cinatra#6534). Throws when the pinned revision has no readable content.
 */
function readPinnedSkillBody(
  skillId: string,
  revisionId: string | null | undefined,
): { body: string; storedRevisionId: string | null } | null {
  const state = pinnedRevisionState(skillId, revisionId);
  if (state === "none") return null;
  const pin = (revisionId as string).trim();
  if (pin.startsWith(CONTENT_PIN_PREFIX)) {
    // A content pin is the active head's content (pinnedRevisionState threw otherwise).
    const head = readSkillActiveRevisionFromDatabase(skillId);
    if (typeof head?.content !== "string") {
      throw new PinnedSkillRevisionUnreadableError(skillId, pin, "the revision has no stored content");
    }
    return { body: head.content, storedRevisionId: head.activeRevisionId };
  }
  const row = readSkillRevisionContentForRollback(skillId, pin);
  if (!row) {
    throw new PinnedSkillRevisionUnreadableError(skillId, pin, "the revision store holds no such revision of this skill");
  }
  if (typeof row.content !== "string") {
    throw new PinnedSkillRevisionUnreadableError(skillId, pin, "the revision has no stored content");
  }
  return { body: row.content, storedRevisionId: pin };
}

/**
 * The ONE read of a skill a run pinned to a revision (cinatra#6966): its
 * SKILL.md text and its files, both of that revision; null only when nothing is
 * pinned (deliver the installed skill). Throws when either cannot be read: the
 * files on disk belong to the current revision and never stand in.
 */
export function readPinnedSkillRevision(
  skillId: string,
  revisionId: string | null | undefined,
  readFiles: SkillRevisionFilesReader | undefined,
): PinnedSkillRevision | null {
  const stored = readPinnedSkillBody(skillId, revisionId);
  if (stored === null) return null;
  const unreadable = (reason: string, cause?: unknown) =>
    new PinnedSkillRevisionUnreadableError(skillId, (revisionId as string).trim(), reason, { cause });
  if (!readFiles) throw unreadable("this call was given no way to read the revision's stored files");
  if (!stored.storedRevisionId) throw unreadable("the store keeps no files for it");
  let bundle: ReturnType<SkillRevisionFilesReader>;
  try {
    bundle = readFiles(skillId, stored.storedRevisionId);
  } catch (err) {
    throw unreadable("the revision's stored files could not be read", err);
  }
  if (!bundle) throw unreadable("the store keeps no files for it");
  const files = new Map<string, Buffer>();
  for (const file of bundle.files) {
    if (file.path !== SKILL_ROUTER_FILE) files.set(file.path, file.bytes);
  }
  return { body: stored.body, files };
}

/**
 * Whether a provider upload of a skill was made from the revision the run pinned
 * (cinatra#6534). The upload's recorded revision must BE the pin; for a content
 * pin, the upload's revision must carry the pinned content. An upload without a
 * recorded revision is never taken to be the pinned one.
 */
export function uploadMatchesPinnedRevision(
  skillId: string,
  pin: string,
  uploadRevisionId: string | null | undefined,
): boolean {
  const upload = typeof uploadRevisionId === "string" ? uploadRevisionId.trim() : "";
  if (upload === "") return false;
  if (upload === pin) return true;
  if (!pin.startsWith(CONTENT_PIN_PREFIX)) return false;
  const row = readSkillRevisionContentForRollback(skillId, upload);
  return !!row?.contentDigest && row.contentDigest === pin.slice(CONTENT_PIN_PREFIX.length);
}

/** One file of a pinned revision as text, by its path in the skill folder; null when the revision has none there. */
function pinnedFileText(pinned: PinnedSkillRevision, relativePath: string): string | null {
  if (relativePath === SKILL_ROUTER_FILE) return pinned.body;
  return pinned.files.get(relativePath)?.toString("utf8") ?? null;
}

// ---------------------------------------------------------------------------
// Internal: resolve skills through the skills library
// ---------------------------------------------------------------------------

/**
 * State the platform role of a human frame only when the same person is
 * signed in on the request. Use their session role if the frame omits it.
 */
async function signedInFrameRole(): Promise<{ platformRole?: "platform_admin" | "member" }> {
  try {
    const frame = getActorContext();
    if (frame?.principalType !== "HumanUser") return {};
    const { getAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
    const session = await getAuthSession();
    if (!session || session.user?.id !== frame.principalId) return {};
    return {
      platformRole: frame.platformRole ?? (isPlatformAdmin(session) ? "platform_admin" : "member"),
    };
  } catch {
    return {};
  }
}

async function getSkillsClient() {
  return createDeterministicSkillsClient({
    actor: { actorType: "model", source: "agent", ...(await signedInFrameRole()) },
  });
}

/**
 * Public accessor for resolved skill summaries (id / name / description).
 * Used by the Anthropic skill-delivery adapter to build a model-facing
 * availability cue. Internal `resolveSkills` stays private; this is a thin
 * re-export so the seam does not reach into module internals.
 */
export async function resolveSkillSummaries(
  skillIds: string[],
): Promise<Array<{ id: string; name: string; description: string }>> {
  const skills = await resolveSkills(skillIds);
  return skills.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
  }));
}

async function resolveSkills(
  skillIds: string[],
  options: { pinnedRevisions?: boolean } = {},
): Promise<SkillSummary[]> {
  const client = await getSkillsClient();
  const skills: SkillSummary[] = [];

  for (const skillId of skillIds) {
    // A catalog revision belongs to the shared row. Installation files have their own version.
    const skill = await client.installed.get(skillId);
    // A mount reads the pinned revision of a chosen skill BEFORE the model is
    // called, so an unreadable pin fails the step here (cinatra#6534).
    const pinned = options.pinnedRevisions && !skill?.installationEntry
      ? readPinnedSkillRevision(
          skillId,
          pinnedSkillRevisionFor(skillId),
          pinnedRevisionScope.getStore()?.readFiles,
        )
      : null;
    if (skill) {
      // sourcePath is the SKILL.md file path from the skills package MCP primitive.
      // directoryPath is the containing folder — what the shell tool needs.
      const directoryPath = skill.sourcePath ? path.dirname(skill.sourcePath) : undefined;
      // Carry the SkillSource through. installed.get returns the field at
      // runtime (PersistedSkill.source); declare it on the typed surface as
      // well so consumers can route through it. Read fresh per resolveSkills
      // call — no caching against a stale snapshot.
      const source = (skill as { source?: SkillSource | null }).source ?? null;
      skills.push({
        id: skill.id,
        name: skill.name,
        slug: skill.slug,
        description: skill.description,
        sourcePath: skill.sourcePath,
        directoryPath,
        source,
        ...(pinned !== null ? { pinned } : {}),
      });
    }
  }

  return skills;
}

// ---------------------------------------------------------------------------
// local skill shell tool — reads skill files from disk without Docker
//
// The legacy `createReadSkillTool` / `read_skill` function-tool was retired
// to close the catalog-bypass surface (see CLAUDE.md
// "skills CATALOG-registry-only + shell-tool delivery rule"). Bridge / agent
// paths that previously fell back to `read_skill` now either ship the shell
// tool with a catalog-resolved sourcePath, or degrade to no inline skill
// tool with a structured warning. A CI gate enforces this; see
// `scripts/audit/read-skill-function-tool-banned.mjs`.
// ---------------------------------------------------------------------------

/**
 * Create a shell-type tool whose execute function reads skill files from
 * disk via the skills package layer. Supports `cat`, `head`, and `tail`
 * on paths within the mounted skill directories. No Docker required.
 *
 * This is the default shell tool used whenever skills have local paths.
 * The model receives the same `type: "shell"` declaration with skill paths
 * as it would with the Docker-based shell, but execution is handled locally.
 */
export function createLocalSkillShellTool(options: {
  mountedSkills: SkillSummary[];
  /**
   * S10 efficacy loop (cinatra#1368): invoked with the catalog skill id each
   * time the model successfully reads one of this skill's files — an
   * attributable per-skill invocation. Absent ⇒ no invocation recording.
   */
  onSkillRead?: (skillId: string) => void;
}): LlmShellTool {
  return buildLocalSkillShell(skillMounts(options.mountedSkills), options.onSkillRead);
}

// Input order sets priority. A bundled skill precedes any assignment at its path.
function skillMounts(skills: SkillSummary[]): Map<string, SkillSummary> {
  const mounts = new Map<string, SkillSummary>();
  for (const skill of skills) {
    const mountPath = `/skills/${skill.slug}`;
    if (skill.directoryPath && !mounts.has(mountPath)) mounts.set(mountPath, skill);
  }
  return mounts;
}

function buildLocalSkillShell(
  virtualToSkill: Map<string, SkillSummary>,
  onSkillRead?: (skillId: string) => void,
): LlmShellTool {
  const mountedSkills = [...virtualToSkill.values()];
  return {
    type: "shell",
    skills: mountedSkills.map((s) => ({
      name: s.slug,
      description: s.description,
      path: `/skills/${s.slug}`,
    })),
    // Exec-plane S2 (cinatra#1707): catalog-resolved snapshot descriptors so
    // an execution-authorized request stages these skills read-only under
    // /skills/<slug> INSIDE the sandbox (content + sha256 resolved lazily at
    // stage time; never inlined into the request). The in-process reader
    // below still backs the restricted skill_file_read function tool for
    // skills-without-execution requests.
    stagedSkills: mountedSkills.map((s): SandboxStagedSkill => ({
      skillId: s.id,
      slug: s.slug,
      description: s.description,
      resolveFiles: () =>
        resolveStagedSkillFiles(s.directoryPath as string, s.pinned, s.id),
      ...(onSkillRead ? { onRead: onSkillRead } : {}),
    })),
    execute: async (action): Promise<Array<{ stdout: string; stderr: string; outcome: { type: "exit"; exitCode: number } | { type: "timeout" } }>> => {
      return Promise.all(
        action.commands.map(async (command) => {
          try {
            const result = await executeLocalSkillCommand(command, mountedSkills, virtualToSkill, onSkillRead);
            return {
              stdout: result,
              stderr: "",
              outcome: { type: "exit" as const, exitCode: 0 },
            };
          } catch (error) {
            return {
              stdout: "",
              stderr: error instanceof Error ? error.message : "Command failed",
              outcome: { type: "exit" as const, exitCode: 1 },
            };
          }
        }),
      );
    },
  };
}

/**
 * Execute a read-only shell command (cat/head/tail) on a file within a
 * mounted skill directory. Resolves the target path and delegates to
 * the skills package layer for secure file reading.
 *
 * Handles `cd <dir> && <cmd>` prefixes — the LLM often navigates to the
 * skill directory before issuing a cat command. The `cd` is stripped and
 * the remainder is executed with the path resolved against the virtual map.
 */
const WHITESPACE_RE = /\s/;

/**
 * Strip a leading `cd <dir> &&` (or `cd "<dir>" &&`) prefix, returning the
 * remainder of the command, or `null` if no such prefix is present.
 *
 * Linear (O(n), no backtracking) replacement for the retired regex
 *   ^cd \s+ "? ([^"&]+) "? \s* &&\s*
 * (CodeQL js/polynomial-redos). Behaviour is byte-for-byte equivalent to
 * `command.slice(match[0].length)` for the old regex — proven by the parity
 * test in `__tests__/skills-redos-parity.test.ts`. Notably the directory token
 * never crosses a lone `&` or `"`, matching the old `[^"&]+` class.
 */
export function stripCdPrefix(command: string): string | null {
  if (command.slice(0, 2) !== "cd") return null;
  let i = 2;
  const n = command.length;
  // \s+ (one or more)
  let ws = 0;
  while (i < n && WHITESPACE_RE.test(command[i]!)) {
    i++;
    ws++;
  }
  if (ws === 0) return null;
  // "?  (optional opening quote)
  if (command[i] === '"') i++;
  // [^"&]+  (one or more chars that are neither '"' nor '&')
  const runStart = i;
  while (i < n) {
    const c = command[i]!;
    if (c === '"' || c === "&") break;
    i++;
  }
  if (i === runStart) return null; // the `+` requires at least one char
  // The old regex's `[^"&]+` is greedy and also consumes trailing whitespace,
  // then backtracks so the `"?\s*&&` tail can match. Replicate by giving back
  // trailing chars of the run until `"?\s*&&` matches at the boundary.
  for (let runEnd = i; runEnd >= runStart; runEnd--) {
    let j = runEnd;
    // "?  (the run never contains '"', so this only applies at the boundary i)
    if (command[j] === '"') j++;
    // \s*
    while (j < n && WHITESPACE_RE.test(command[j]!)) j++;
    // &&
    if (command[j] === "&" && command[j + 1] === "&") {
      let k = j + 2;
      // trailing \s*
      while (k < n && WHITESPACE_RE.test(command[k]!)) k++;
      return command.slice(k);
    }
  }
  return null;
}

/**
 * Split on `&&` with surrounding whitespace stripped, equivalent to
 * splitting on the regex `\s* && \s*` but linear (no quadratic backtracking on
 * whitespace runs — CodeQL js/polynomial-redos). Whitespace is only trimmed
 * immediately adjacent to a `&&` delimiter, exactly like the regex split.
 */
export function splitOnAmpAmp(value: string): string[] {
  const out: string[] = [];
  const n = value.length;
  let i = 0;
  let segStart = 0;
  while (i < n) {
    if (value[i] === "&" && value[i + 1] === "&") {
      // The delimiter's leading `\s*` eats whitespace right before `&&`.
      let segEnd = i;
      while (segEnd > segStart && WHITESPACE_RE.test(value[segEnd - 1]!)) segEnd--;
      out.push(value.slice(segStart, segEnd));
      i += 2;
      // The delimiter's trailing `\s*` eats whitespace right after `&&`.
      while (i < n && WHITESPACE_RE.test(value[i]!)) i++;
      segStart = i;
      continue;
    }
    i++;
  }
  out.push(value.slice(segStart));
  return out;
}

/**
 * Parse `sed -n 'X,Yp' path` / `sed -n Yp path` into the trailing line count
 * `Y` and the file path. Returns `null` if the segment is not such a command.
 *
 * Linear tokenizer equivalent to the retired regex
 * `/^sed\s+-n\s+['"]?(?:\d+,)?(\d+)p['"]?\s+(.+)$/` (CodeQL js/polynomial-redos:
 * the chained `\s+` runs are quadratic on tab-heavy input). The `(.+)$` is
 * replicated as a maximal run of non-newline chars terminated by end-of-string
 * or a single trailing newline (NOT dot-all) — matching the original, which
 * had no `s`/`m` flags. Proven by `__tests__/skills-redos-parity.test.ts`.
 */
export function parseSedReadCommand(
  seg: string,
): { lineCount: string; path: string } | null {
  let i = 0;
  const n = seg.length;
  const isDigit = (c: string) => c >= "0" && c <= "9";
  // "sed"
  if (seg.slice(0, 3) !== "sed") return null;
  i = 3;
  // \s+
  let ws = 0;
  while (i < n && WHITESPACE_RE.test(seg[i]!)) {
    i++;
    ws++;
  }
  if (ws === 0) return null;
  // "-n"
  if (seg.slice(i, i + 2) !== "-n") return null;
  i += 2;
  // \s+
  ws = 0;
  while (i < n && WHITESPACE_RE.test(seg[i]!)) {
    i++;
    ws++;
  }
  if (ws === 0) return null;
  // ['"]?  (optional opening quote)
  if (seg[i] === "'" || seg[i] === '"') i++;
  // (?:\d+,)?  (optional "<digits>,")
  const beforeOptional = i;
  let optDigits = 0;
  while (i < n && isDigit(seg[i]!)) {
    i++;
    optDigits++;
  }
  if (optDigits > 0 && seg[i] === ",") {
    i++; // consumed the optional "<digits>," group
  } else {
    i = beforeOptional; // the optional group did not match; rewind
  }
  // (\d+)
  const numStart = i;
  while (i < n && isDigit(seg[i]!)) i++;
  if (i === numStart) return null;
  const lineCount = seg.slice(numStart, i);
  // "p"
  if (seg[i] !== "p") return null;
  i++;
  // ['"]?  (optional closing quote)
  if (seg[i] === "'" || seg[i] === '"') i++;
  // \s+
  ws = 0;
  while (i < n && WHITESPACE_RE.test(seg[i]!)) {
    i++;
    ws++;
  }
  if (ws === 0) return null;
  // (.+)$  — maximal non-newline run; end-anchored allowing one final newline.
  const pathStart = i;
  let p = i;
  while (p < n && seg[p] !== "\n") p++;
  if (p === pathStart) return null; // `+` requires >=1 char
  if (!(p === n || (p === n - 1 && seg[p] === "\n"))) return null;
  return { lineCount, path: seg.slice(pathStart, p) };
}

/**
 * Path-confinement barrier for the local skill shell.
 *
 * The downstream `assertSkillFilePathInsideRoot` (skills package) bounds a
 * read to the shared skill ROOTS. That is not enough here: every mounted
 * skill lives under the same roots, so a traversal like
 * `/skills/<slug>/../<other-slug>/SKILL.md` stays inside them and lets one
 * skill read a SIBLING skill's files. This layer therefore runs at the
 * BUILDER, before a path is assembled and before anything is read:
 *
 *   1. `normalizeSkillTargetPath` refuses any `..` segment in the
 *      model-supplied path and normalizes what remains (so `//`, `.` and
 *      trailing-separator forms cannot smuggle a mismatch past the prefix
 *      comparisons below);
 *   2. `confineToSkillDirectory` re-asserts the assembled path against the
 *      directory of the MOUNTED SKILL it matched — not merely the roots.
 *
 * The downstream root check stays exactly as it is: defence in depth.
 */
function normalizeSkillTargetPath(targetPath: string): string {
  const segments = targetPath.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) {
    throw new Error(
      `Path '${targetPath}' is not within any mounted skill directory ` +
      `('..' path segments are not allowed).`,
    );
  }
  // Normalize on the POSIX separator: the virtual `/skills/<slug>` namespace
  // is posix-shaped, and skill directories are posix paths on every host the
  // shell runs on.
  return path.posix.normalize(targetPath.split("\\").join("/"));
}

/**
 * Canonicalize a path for containment comparison. A path that does not exist
 * cannot itself be a symlink, but one of its ANCESTORS can be, so the nearest
 * existing ancestor is canonicalized and the missing tail re-attached; the
 * read that follows fails on its own if the file is genuinely absent.
 */
async function canonicalizeForContainment(candidatePath: string): Promise<string> {
  try {
    return await fsPromises.realpath(candidatePath);
  } catch {
    const parent = path.dirname(candidatePath);
    if (parent === candidatePath) return candidatePath;
    return path.join(/* turbopackIgnore: true */ await canonicalizeForContainment(parent), path.basename(candidatePath));
  }
}

async function confineToSkillDirectory(
  candidatePath: string,
  skillDirectory: string,
  targetPath: string,
  /** The read comes from the revision store: links on disk say nothing about it. */
  stored = false,
): Promise<string> {
  const refuse = () => {
    throw new Error(
      `Path '${targetPath}' is not within any mounted skill directory.`,
    );
  };
  // Layer 1 — lexical containment against the matched skill's own directory.
  const resolved = path.resolve(candidatePath);
  const root = path.resolve(skillDirectory);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) refuse();
  if (stored) return resolved;
  // Layer 2 — canonical containment. A symlinked file or ancestor INSIDE the
  // matched skill passes the lexical check while its real target sits in a
  // SIBLING skill; both live under the same shared roots, so the downstream
  // root guard admits it too. Re-assert against the canonicalized pair.
  const realRoot = await canonicalizeForContainment(root);
  const realResolved = await canonicalizeForContainment(resolved);
  if (realResolved !== realRoot && !realResolved.startsWith(realRoot + path.sep)) refuse();
  return resolved;
}

async function executeLocalSkillCommand(
  command: string,
  mountedSkills: SkillSummary[],
  virtualToSkill: ReadonlyMap<string, SkillSummary>,
  onSkillRead?: (skillId: string) => void,
): Promise<string> {
  // Strip `cd "<dir>" &&` or `cd <dir> &&` prefix the LLM commonly emits.
  // Linear scanner equivalent to the retired `/^cd\s+"?([^"&]+)"?\s*&&\s*/`,
  // which CodeQL flags as polynomial-ReDoS (the `[^"&]+` run overlaps the
  // trailing `\s*&&`, causing O(n²) backtracking on tab-heavy input).
  let effectiveCommand = command.trim();
  const cdStrip = stripCdPrefix(effectiveCommand);
  if (cdStrip !== null) {
    effectiveCommand = cdStrip.trim();
  }

  // Scan all &&-chained segments for the first supported read command.
  // The LLM sometimes generates multi-step probes (e.g. `printf '%s\n' path && sed -n '1,220p' path`)
  // or chains commands after a cd. Find the first segment with a supported verb, or translate
  // `sed -n 'X,Yp' path` → `head -n Y path`. Falls back to the first segment on no match.
  const chainedSegments = splitOnAmpAmp(effectiveCommand);
  if (chainedSegments.length > 1) {
    let resolved: string | undefined;
    for (const seg of chainedSegments) {
      const segVerb = seg.trim().split(/\s+/)[0]?.toLowerCase();
      if (segVerb === "cat" || segVerb === "head" || segVerb === "tail") {
        resolved = seg.trim();
        break;
      }
      // Translate `sed -n 'X,Yp' path` or `sed -n X,Yp path` → `head -n Y path`
      const sed = parseSedReadCommand(seg.trim());
      if (sed) {
        resolved = `head -n ${sed.lineCount} ${sed.path.trim()}`;
        break;
      }
    }
    effectiveCommand = resolved ?? chainedSegments[0]?.trim() ?? effectiveCommand;
  }

  // Strip pipe suffix — piped transforms (| sed, | sort, | grep, etc.) are not executed here.
  // The full file content is returned as-is; use head/tail flags for line limits instead.
  const commandBeforePipe = effectiveCommand.split("|")[0].trim();

  // Parse command — accept: cat <path>, head [-n N] <path>, tail [-n N] <path>
  const parts = commandBeforePipe.split(/\s+/);
  const verb = parts[0]?.toLowerCase();

  if (verb !== "cat" && verb !== "head" && verb !== "tail") {
    // Self-correcting guidance. The model commonly probes with `find` / `ls`
    // / `grep` to discover where the mounted skills live, then echoes the
    // resulting error verbatim into its user-visible reply (cinatra#361). Make
    // the error actionable and non-alarming: name the exact supported verb and
    // path shape so even an echoed message reads as guidance, not a failure —
    // and so the next attempt uses `cat /skills/<slug>/SKILL.md`. The shell
    // contract stays read-only (cat/head/tail on skill files); we do NOT add
    // find/ls/grep.
    throw new Error(
      `This shell reads skill files only — use \`cat /skills/<slug>/SKILL.md\` ` +
      `(supported verbs: cat, head, tail). Do not use find, ls, grep, or other ` +
      `commands. To fetch web pages use the web_search tool. Unsupported command: ${verb}`,
    );
  }

  // Extract the file path (last non-flag, non-verb argument; strip surrounding quotes)
  const rawTarget = parts.filter((p) => !p.startsWith("-") && p !== verb).pop();
  const targetPath = rawTarget ? rawTarget.replace(/^["']|["']$/g, "") : undefined;
  if (!targetPath) {
    throw new Error(`No file path found in command: ${command}`);
  }

  // Resolve target path — virtual paths first, then real directoryPaths, then
  // relative. The path is normalized and refused any `..` segment BEFORE a
  // real path is built from it, and every branch confines its result to the
  // directory of the mounted skill it matched.
  const normalizedTarget = normalizeSkillTargetPath(targetPath);
  let resolvedPath: string | undefined;
  let matched: SkillSummary | undefined;
  const resolveIn = (skill: SkillSummary, candidatePath: string): Promise<string> =>
    confineToSkillDirectory(candidatePath, skill.directoryPath as string, targetPath, skill.pinned !== undefined);

  if (path.isAbsolute(normalizedTarget)) {
    // Check virtual path map (e.g. /skills/scrape-data/SKILL.md → real dir)
    for (const [virtual, skill] of virtualToSkill) {
      if (normalizedTarget === virtual || normalizedTarget.startsWith(virtual + "/")) {
        matched = skill;
        resolvedPath = await resolveIn(skill, `${skill.directoryPath}${normalizedTarget.slice(virtual.length)}`);
        break;
      }
    }
    // Fall back to real directory paths (legacy — real path exposed directly)
    if (!resolvedPath) {
      for (const skill of mountedSkills) {
        if (!skill.directoryPath) continue;
        // Compare host-native forms on BOTH sides: `normalizedTarget` was
        // folded onto the POSIX separator, so a native directory path must be
        // normalized too or a legitimate legacy read would stop matching.
        const nativeTarget = path.normalize(normalizedTarget);
        const nativeDirectory = path.normalize(skill.directoryPath);
        if (
          nativeTarget.startsWith(nativeDirectory + path.sep) ||
          nativeTarget === nativeDirectory
        ) {
          matched = skill;
          resolvedPath = await resolveIn(skill, nativeTarget);
          break;
        }
      }
    }
  } else {
    // Relative path — resolve against the first available skill directory,
    // and confine the join to that same directory.
    for (const skill of mountedSkills) {
      if (skill.directoryPath) {
        matched = skill;
        resolvedPath = await resolveIn(skill, path.join(skill.directoryPath, normalizedTarget));
        break;
      }
    }
  }

  if (!resolvedPath || !matched) {
    throw new Error(`Path '${targetPath}' is not within any mounted skill directory.`);
  }

  // Every file of a pinned skill reads as the pinned revision's stored one (cinatra#6966).
  const content = matched.pinned
    ? pinnedFileText(
        matched.pinned,
        path.relative(path.resolve(matched.directoryPath as string), resolvedPath).split(path.sep).join("/"),
      )
    : await readSkillFileContent(resolvedPath);
  if (content === null) {
    throw new Error(`Path '${targetPath}' is not a file of the skill revision chosen for this run.`);
  }

  // Attribute this successful read to the mounted skill that owns the resolved
  // path — an attributable per-skill invocation (S10 efficacy loop). Matched by
  // directory containment, robust across the virtual / real / relative resolve
  // branches above. Best-effort: a callback throw must never fail the read.
  if (onSkillRead) {
    for (const skill of mountedSkills) {
      if (!skill.directoryPath) continue;
      if (
        resolvedPath === skill.directoryPath ||
        resolvedPath.startsWith(skill.directoryPath + path.sep)
      ) {
        try {
          onSkillRead(skill.id);
        } catch {
          // never let invocation recording break a skill read
        }
        break;
      }
    }
  }

  // Apply head/tail line limits if requested.
  if (verb === "head" || verb === "tail") {
    const nFlag = parts.indexOf("-n");
    const lineCount = nFlag >= 0 ? parseInt(parts[nFlag + 1] ?? "10", 10) : 10;
    const lines = content.split("\n");
    return (verb === "head" ? lines.slice(0, lineCount) : lines.slice(-lineCount)).join("\n");
  }

  return content;
}

// ---------------------------------------------------------------------------
// staged skill snapshots — exec-plane S2 (cinatra#1707)
//
// The connector-owned Docker shell executor (`createShellTool` +
// `requireOpenAIShellTools`) is RETIRED: skill EXECUTION runs on the core
// execution plane (epic #1705 D7); the openai connector's `shellTools`
// capability removal is S5. Skill reads for execution-authorized requests run
// IN the sandbox against these staged snapshots; the in-process read-only
// reader above serves only the restricted `skill_file_read` function tool.
// ---------------------------------------------------------------------------

/** Bounds for a staged skill snapshot (defense against runaway skill dirs). */
const MAX_STAGED_FILES_PER_SKILL = 128;
const MAX_STAGED_BYTES_PER_SKILL = 4 * 1024 * 1024;

/** A skill whose SKILL.md alone is over the byte bound of a staged copy: there is nothing to deliver without it. */
class SkillRouterTooLargeError extends Error {
  constructor(skillId: string, bytes: number) {
    super(
      `The SKILL.md of the skill "${skillId}" is ${bytes} bytes; a skill's copy for a step may hold at most ` +
        `${MAX_STAGED_BYTES_PER_SKILL} bytes. The skill is not delivered without its SKILL.md.`,
    );
    this.name = "SkillRouterTooLargeError";
  }
}

/**
 * Resolve a skill directory into staged snapshot files (content + sha256),
 * lazily at stage time. Regular files only (symlinks are skipped — a staged
 * snapshot must not follow links out of the catalog directory); bounded by
 * file count and total bytes; deterministic order (sorted relative paths).
 *
 * SKILL.md is taken and counted first, so no other file can push it over a
 * bound; if it is over the byte bound on its own, this throws. Any other file
 * over a bound is left out.
 *
 * A skill the run pinned to a revision is staged from that revision's stored
 * files under the same bounds; its directory is not read (cinatra#6966).
 */
export async function resolveStagedSkillFiles(
  directoryPath: string,
  pinned?: PinnedSkillRevision,
  skillId: string = path.basename(directoryPath),
): Promise<SandboxStagedSkillFile[]> {
  type Candidate = { rel: string; read: () => string | Promise<string> };
  const routers: Candidate[] = [];
  const others: Candidate[] = [];
  const full = () => routers.length + others.length >= MAX_STAGED_FILES_PER_SKILL;
  const walk = async (dir: string, relBase: string): Promise<void> => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true });
    if (!relBase && entries.some((e) => e.name === SKILL_ROUTER_FILE && e.isFile())) {
      routers.push({ rel: SKILL_ROUTER_FILE, read: () => readSkillFileContent(path.join(dir, SKILL_ROUTER_FILE)) });
    }
    for (const entry of entries) {
      if (full()) return;
      const abs = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      // Dirent#isSymbolicLink: symlinks are skipped as such (never followed),
      // so a link cannot pull content from outside the skill directory.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile() && rel !== SKILL_ROUTER_FILE) {
        others.push({ rel, read: () => readSkillFileContent(abs) });
      }
    }
  };
  if (pinned) {
    routers.push({ rel: SKILL_ROUTER_FILE, read: () => pinned.body });
    for (const rel of [...pinned.files.keys()].sort()) {
      if (full()) break;
      others.push({ rel, read: () => pinnedFileText(pinned, rel) as string });
    }
  } else {
    await walk(directoryPath, "");
  }
  const byPath = (a: { rel: string }, b: { rel: string }) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

  const files: SandboxStagedSkillFile[] = [];
  let totalBytes = 0;
  for (const f of [...routers, ...others.sort(byPath)]) {
    const content = await f.read();
    const bytes = Buffer.byteLength(content, "utf8");
    if (totalBytes + bytes > MAX_STAGED_BYTES_PER_SKILL) {
      if (f.rel === SKILL_ROUTER_FILE) throw new SkillRouterTooLargeError(skillId, bytes);
      continue;
    }
    totalBytes += bytes;
    files.push({
      path: f.rel,
      content,
      digest: createHash("sha256").update(content, "utf8").digest("hex"),
    });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Helper: build skill tools for a given set of skill IDs
// ---------------------------------------------------------------------------

/**
 * Create the set of LlmTool definitions for a skill-aware task.
 *
 * Shell-only delivery is required for skill-aware tasks. Every skill ID in
 * `skillIds` MUST resolve to a real catalog entry with an on-disk `sourcePath`
 * (register via `upsertSkill` or `registerExtensionSkill`). If any skill
 * is undeliverable, this function throws fail-loud naming the offending IDs.
 *
 * - No `skillIds` (or empty array) → returns `[]`. No skill intent means
 *   no skill tool.
 * - All skills resolved + have `sourcePath` → returns the shell tool with
 *   those skills mounted.
 * - Any skill missing from catalog OR resolved without `sourcePath` →
 *   throws fail-loud naming the offending IDs.
 *
 * `providers/anthropic.ts` does not inject `read_skill`. Anthropic skill
 * delivery is exclusively `container.skills` via
 * `AnthropicContainerSkillDelivery`, and a fail-closed guard at the Anthropic
 * provider boundary throws if any shell/read_skill/bash skill tool reaches it.
 * The Anthropic provider never calls this builder.
 *
 * The Gemini adapter doesn't go through this builder either: it reads
 * skill content inline via `readSkillContent`.
 *
 * NOTE: MCP server access is provided independently via buildMcpTools() —
 * it is NOT gated on skills being present. Instructions, system prompts,
 * or user messages can reference MCP primitives without any skills.
 */
export async function buildSkillTools(input: {
  skillIds?: string[];
  /**
   * S10 efficacy loop (cinatra#1368): reports the catalog skill ids actually
   * MOUNTED as shell tools (requested ids without an on-disk sourcePath are
   * dropped and NOT reported). Called exactly once. Lets the OpenAI delivery
   * adapter record exposure without re-resolving the catalog.
   */
  onMounted?: (mountedSkillIds: string[]) => void;
  /** Forwarded to the local shell tool — fires on each attributable skill read. */
  onSkillRead?: (skillId: string) => void;
}): Promise<LlmTool[]> {
  const skillIds = input.skillIds ?? [];
  if (skillIds.length === 0) {
    input.onMounted?.([]);
    return [];
  }

  const skills = await resolveSkills(skillIds, { pinnedRevisions: true });
  const mounts = skillMounts(skills);
  const mountableSkills = [...mounts.values()];
  input.onMounted?.(mountableSkills.map((s) => s.id));

  // Guard: refuse to build a request when a skill file is missing on disk.
  for (const skill of mountableSkills) {
    if (skill.sourcePath && !existsSync(skill.sourcePath)) {
      throw new Error(
        `Skill file missing at ${skill.sourcePath}, so the skill cannot be used now. An administrator of the server can put the file back at this path. ` +
          "For a skill that comes with a skill or artifact extension, a restart of the application also writes the file again, with the text of the extension, if the extension still has its own copy of it.",
      );
    }
  }

  if (mountableSkills.length > 0) {
    // Diagnostic for partial-resolve mixed cases. Log (don't throw) when some
    // skills resolved via shell but others were unresolvable. The shell-mounted
    // skills still work; the unresolvable ones are silently dropped. Operators
    // see the warning and can fix catalog records.
    const mountedIds = new Set(mountableSkills.map((s) => s.id));
    const dropped = skillIds.filter((id) => !mountedIds.has(id));
    if (dropped.length > 0) {
      console.warn(
        `[buildSkillTools] partial skill delivery — shell tool emitted for ${mountableSkills.length} skill(s); ` +
          `dropped (catalog miss, no sourcePath or duplicate mount path): ${dropped.join(", ")}`,
      );
    }
    // Exec-plane S2 (cinatra#1707): the connector-Docker `includeShell`
    // branch is retired — every skill-delivery shell tool is the local
    // catalog-restricted reader + staged snapshot descriptors; the adapter
    // decides the wire surface (merged native shell when execution-authorized,
    // restricted named function tool otherwise).
    return [buildLocalSkillShell(mounts, input.onSkillRead)];
  }

  // No skill resolved with an on-disk sourcePath. The legacy
  // `read_skill` function-tool fallback was retired; we now log a
  // structured warning and return an empty tool array. Chat's shell-only
  // registration is enforced upstream by `ensureChatSkillRegistered`; bridge
  // / agent paths register via `registerExtensionSkill`. A
  // request that reaches here means the upstream registration failed.
  console.warn(
    `[buildSkillTools] no mountable skills resolved for skillIds=[${skillIds.join(", ")}] — ` +
      `skill tool delivery degrades (no fallback function-tool). ` +
      `Verify the upstream registration path ran (ensureChatSkillRegistered / registerExtensionSkill).`,
  );
  return [];
}

// ---------------------------------------------------------------------------
// MCP server tools — independent from skills
// ---------------------------------------------------------------------------

/**
 * Build MCP server tool(s) for the orchestration layer.
 *
 * MCP server access is provided independently from skills — system prompts,
 * user instructions, or SKILL.md files may all reference MCP primitives.
 * The LLM provider calls the Cinatra MCP server natively (OpenAI, Anthropic)
 * or via function tools (Gemini fallback).
 */
export function buildMcpTools(input: {
  serverUrl: string;
  headers?: Record<string, string>;
  authorization?: string;
  /** REQUIRED — see `createMcpServerTool` (the reserved first-party label). */
  serverLabel: string;
  allowedTools?: string[] | null;
}): LlmTool[] {
  return [createMcpServerTool(input)];
}

// ---------------------------------------------------------------------------
// readSkillContent — inline skill content for Gemini path
// ---------------------------------------------------------------------------

/**
 * Read the full content of a skill by ID. Returns the SKILL.md body (or null
 * if the skill is not found). Used by the orchestration layer to inline skill
 * content into the system prompt for providers that do not support tool-based
 * skill delivery (e.g. Gemini).
 *
 * Internal helper — not exported from the package public API.
 */
export async function readSkillContent(skillId: string): Promise<string | null> {
  const client = await getSkillsClient();
  const skill = await client.installed.get(skillId);
  if (!skill) return null;
  return skill.body ?? skill.content ?? null;
}

/**
 * Resolve the bytes CORE needs to inline a skill itself (cinatra#2091 S4).
 *
 * An inline-mechanism provider (Gemini) receives no shell tool and no
 * container reference, so core reads the router body AND its on-disk directory
 * so the one-hop reference expansion can reach `references/*`. Returns a null
 * body when the catalog cannot resolve the skill; the caller records that as a
 * whole-skill drop rather than emitting an empty skill.
 */
export async function resolveSkillInlineSource(
  skillId: string,
): Promise<{ body: string | null; directoryPath: string | null; installationEntry?: boolean }> {
  const client = await getSkillsClient();
  const skill = await client.installed.get(skillId);
  if (!skill) return { body: null, directoryPath: null };
  const body = skill.body ?? skill.content ?? null;
  const directoryPath = skill.sourcePath ? path.dirname(skill.sourcePath) : null;
  return { body, directoryPath, ...(skill.installationEntry ? { installationEntry: true } : {}) };
}

// ---------------------------------------------------------------------------
// Helper: build skill context for the system prompt
// ---------------------------------------------------------------------------

/**
 * Build a brief skill context listing for the system prompt.
 * Lists available skill IDs and descriptions so the LLM knows what to
 * request via the read_skill tool. Does NOT include full SKILL.md content.
 *
 * All skill information is resolved through the skills package library.
 */
export async function buildSkillContext(skillIds: string[]): Promise<string> {
  if (skillIds.length === 0) {
    return "";
  }

  const skills = await resolveSkills(skillIds);

  if (skills.length === 0) {
    return "";
  }

  return [
    "Available skills (use the read_skill tool to read their full instructions):",
    ...skills.map((s) => `- ${s.id}: ${s.description || s.name}`),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// MCP server tool — gives the LLM access to the Cinatra MCP server
// ---------------------------------------------------------------------------

/**
 * Create an LlmMcpServerTool that gives the LLM direct access to the
 * Cinatra MCP server. This is needed when skills reference MCP calls
 * (e.g. "call campaigns.list") — the LLM can invoke them natively
 * through the provider's MCP support (OpenAI, Anthropic).
 *
 * For providers without native MCP support (Gemini), MCP primitives
 * must be registered as function tools separately.
 */
// ---------------------------------------------------------------------------
// Web search tool — uses OpenAI's built-in web_search_preview
// ---------------------------------------------------------------------------

/**
 * Create a web search tool that gives the LLM native web access via
 * the OpenAI Responses API `web_search_preview` tool. The model can
 * fetch URLs, follow links, and read live page content within a single
 * multi-step conversation — no separate crawl step needed.
 *
 * Other providers ignore this tool type (no translation defined for them).
 */
export function createWebSearchTool(): LlmWebSearchTool {
  return { type: "web_search" };
}

export function createMcpServerTool(input: {
  serverUrl: string;
  headers?: Record<string, string>;
  authorization?: string;
  /**
   * REQUIRED (cinatra#2565). This used to default to `"cinatra"`, which is now
   * the RESERVED first-party self-MCP label and a trust signal: the lifecycle
   * typed-view producer only mints a card for a result carrying it. A helper
   * that hands that label to an arbitrary server URL by omission is a latent
   * card-forging trap, so the label must be stated. The first-party self-MCP
   * tool is built by `buildCinatraMcpServerTool`, not through here.
   */
  serverLabel: string;
  allowedTools?: string[] | null;
}): LlmMcpServerTool {
  return {
    type: "mcp",
    serverLabel: input.serverLabel,
    serverUrl: input.serverUrl,
    headers: input.headers,
    authorization: input.authorization,
    serverDescription:
      "Cinatra MCP server — exposes the platform's agents, workflows, data objects " +
      "(the workspace's objects, with the types the installed extensions declare), content publishing, " +
      "connectors, analytics, and skills. " +
      "Does NOT have access to permissions, settings, or auth functions.",
    allowedTools: input.allowedTools,
    approval: "auto_execute",
  };
}

// ---------------------------------------------------------------------------
// Core-owned INLINE skill delivery (cinatra#2091, epic #2086 S4)
//
// When a provider's declared mechanism is `inline` (Gemini today), CORE
// SHORT-CIRCUITS before any delivery adapter or connector surface is consulted:
// it reads each member's router body plus its ONE-HOP reference files, plans a
// budgeted whole-file expansion (`planInlineExpansion`, the pure core in
// `@cinatra-ai/skills/injection`), and merges the result into the system
// context. Nothing new crosses the v1 ABI — the completed system context flows
// through the request adapter exactly as it does today.
//
// Co-located with the other skill-reading primitives (rather than in its own
// module) because it IS one: it owns only the reads, and every decision — what
// expands, what fits, what is dropped — lives in the pure core so it is
// testable without a disk. The tracked dev-perf routes carry a monotonic
// reachable-module ceiling, and a read helper does not need its own module.
// ---------------------------------------------------------------------------

/** What a one-hop reference read produced. */
type ReferenceRead =
  | { kind: "content"; content: string }
  /** Present, in-bundle, but larger than the whole request budget. */
  | { kind: "oversized" }
  /** Absent, unreadable, or refused by containment. */
  | { kind: "absent" };

/**
 * Read a ONE-HOP reference file: of a pinned revision from its stored files, of
 * an installed skill from its directory (the two are never mixed, cinatra#6966),
 * refusing anything that leaves the skill directory.
 *
 * Containment is checked on the FULLY RESOLVED (symlink-followed) path, not
 * lexically: `lstat` alone only rejects a final-component symlink, so a
 * `references -> /outside` directory symlink would let `references/secret.md`
 * resolve to a perfectly ordinary regular file outside the bundle and pass a
 * lexical `path.relative` check. Both ends are realpath'd and compared, so a
 * symlink ANYWHERE in the chain is caught.
 */
export async function readSkillReferenceFile(
  from: PinnedSkillRevision | string,
  relativePath: string,
  maxBytes: number,
): Promise<ReferenceRead> {
  if (typeof from !== "string") {
    const stored = from.files.get(relativePath);
    if (!stored) return { kind: "absent" };
    return stored.byteLength > maxBytes
      ? { kind: "oversized" }
      : { kind: "content", content: stored.toString("utf8") };
  }
  let containedIn: string;
  try {
    containedIn = await fsPromises.realpath(path.resolve(from));
  } catch {
    return { kind: "absent" };
  }
  const candidate = path.resolve(containedIn, relativePath);
  let absolute: string;
  try {
    // Resolves EVERY component, so a symlinked parent directory cannot smuggle
    // an out-of-bundle file back in through a lexically-innocent path.
    absolute = await fsPromises.realpath(candidate);
  } catch {
    return { kind: "absent" };
  }
  const relative = path.relative(containedIn, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { kind: "absent" };
  }
  try {
    const stat = await fsPromises.stat(absolute);
    if (!stat.isFile()) return { kind: "absent" };
    // A single reference bigger than the WHOLE request budget can never fit;
    // report it so the caller drops the WHOLE skill rather than quietly
    // shipping a router whose reference is missing.
    if (stat.size > maxBytes) return { kind: "oversized" };
    return { kind: "content", content: await fsPromises.readFile(absolute, "utf8") };
  } catch {
    return { kind: "absent" };
  }
}

export type InlineSkillDeliveryResult = {
  /** The system-context fragment to merge. `""` when nothing was inlined. */
  systemContext: string;
  /** Exposure entries for the skills actually inlined. */
  exposure: SkillExposureEntry[];
  /** Whole-skill drops (budget overflow / unresolvable body). */
  dropped: InjectedSkillDrop[];
};

/**
 * Expand + inline the injected set for an inline-mechanism provider.
 *
 * Members arrive in DELIVERY order (personal delta first, then declared
 * dependencies, then recommendations) and the budget is consumed greedily in
 * that order, so an over-budget request drops the least important skills.
 */
export async function deliverInjectedSkillsInline(input: {
  set: ResolvedInjectedSkillSet;
  /** Defaults to the deployment-configured budget. Tests override. */
  budgetBytes?: number;
  /** Reads a pinned revision's stored files; a pinned member cannot be delivered without it. */
  readSkillRevisionFiles?: SkillRevisionFilesReader;
}): Promise<InlineSkillDeliveryResult> {
  return expandInlineMembers(injectedSkillMembers(input.set), input.budgetBytes, undefined, input.readSkillRevisionFiles);
}

export function inlineInstallations(paths: ReadonlyMap<string, string>, budgetBytes?: number) {
  const members = Array.from(paths.keys(), (skillId): InjectedSkillMember => ({
    skillId, rank: "recommendation", deliveryMode: "catalog", revisionId: null,
  }));
  return expandInlineMembers(members, budgetBytes, paths);
}

async function expandInlineMembers(
  members: readonly InjectedSkillMember[],
  budgetBytes = resolveInlineSkillBudgetBytes(process.env),
  paths?: ReadonlyMap<string, string>,
  readSkillRevisionFiles?: SkillRevisionFilesReader,
): Promise<InlineSkillDeliveryResult> {
  if (!members.length) return { systemContext: "", exposure: [], dropped: [] };
  const units: InlineExpansionUnit[] = [];
  for (const member of members) {
    if (member.deliveryMode === "inline") {
      // The personal delta: its body is already in hand and has no bundle.
      units.push({
        skillId: member.skillId,
        rank: member.rank,
        body: member.content ?? null,
        references: [],
      });
      continue;
    }
    // Revision pins apply to shared skills.
    const file = paths?.get(member.skillId);
    const installed = file
      ? {
          body: parseFrontmatter(await readSkillFileContent(file)).body.trim(),
          directoryPath: path.dirname(file),
          installationEntry: true,
        }
      : await resolveSkillInlineSource(member.skillId);
    // A pinned chosen skill is delivered as its pinned revision's stored text
    // and files, active or not; an unreadable pin fails the step (cinatra#6534).
    const pinned = installed.installationEntry ? null : readPinnedSkillRevision(member.skillId, member.revisionId, readSkillRevisionFiles);
    const body = pinned?.body ?? installed.body;
    const referencesFrom = pinned ?? installed.directoryPath;
    const references: Array<{ path: string; content: string }> = [];
    let oversized = false;
    if (body && referencesFrom) {
      for (const relativePath of extractOneHopReferences(body)) {
        const read = await readSkillReferenceFile(referencesFrom, relativePath, budgetBytes);
        // A named-but-ABSENT reference is simply not expanded; the router body
        // still ships (the file does not exist on this deployment). A reference
        // that EXISTS but cannot fit is different: shipping the router without
        // it would deliver instructions that route somewhere unreachable, so the
        // WHOLE skill is dropped and recorded.
        if (read.kind === "content") {
          references.push({ path: relativePath, content: read.content });
        } else if (read.kind === "oversized") {
          oversized = true;
        }
      }
    }
    units.push({
      skillId: member.skillId,
      rank: member.rank,
      body,
      references,
      oversized,
    });
  }

  const plan = planInlineExpansion({ units, budgetBytes });

  const included = new Set(plan.includedSkillIds);
  const exposure: SkillExposureEntry[] = members
    .filter((m) => included.has(m.skillId))
    .map((m) => ({
      skillId: m.skillId,
      deliveryMode:
        m.deliveryMode === "inline"
          ? ("personal_inline" as const)
          : ("system_prompt_inline" as const),
      // Inline delivery has no per-skill invocation signal on any provider.
      invocationAttributable: false,
    }));

  if (plan.dropped.length > 0) {
    console.warn(
      `[skill-injection] inline expansion dropped ${plan.dropped.length} whole ` +
        `skill(s) under a ${budgetBytes}-byte budget: ` +
        plan.dropped.map((d) => `${d.skillId} (${d.reason})`).join(", "),
    );
  }

  return {
    systemContext: plan.systemContext,
    exposure,
    dropped: plan.dropped,
  };
}

/**
 * cinatra#6456: the skills that skill reader shells carry, as instruction text.
 * For a provider that refuses a skill reader (the container way: its adapter
 * fails closed on a skill-bearing shell) the reader shells are taken out of the
 * tools and each mounted skill is inlined from its own files: its SKILL.md and
 * the one-hop references it names, under the same budget rule as the injected
 * set. Other tools are returned unchanged. A skill that cannot be inlined (over
 * the budget, or no SKILL.md) is returned in `dropped`, never silently lost.
 */
export async function inlineSkillReaderShells(input: {
  tools: readonly LlmTool[];
  budgetBytes?: number;
}): Promise<{ tools: LlmTool[]; systemContext: string; exposure: SkillExposureEntry[]; dropped: InjectedSkillDrop[] }> {
  const readers = input.tools.filter(
    (t): t is LlmShellTool => t.type === "shell" && (t as LlmShellTool).skills.length > 0,
  );
  const tools = input.tools.filter((t) => !readers.includes(t as LlmShellTool));
  if (readers.length === 0) return { tools, systemContext: "", exposure: [], dropped: [] };

  const budgetBytes = input.budgetBytes ?? resolveInlineSkillBudgetBytes(process.env);
  const units: InlineExpansionUnit[] = [];
  const tooLarge: InjectedSkillDrop[] = [];
  for (const staged of readers.flatMap((t) => t.stagedSkills ?? [])) {
    let files: SandboxStagedSkillFile[];
    try {
      files = await staged.resolveFiles();
    } catch (error) {
      if (!(error instanceof SkillRouterTooLargeError)) throw error;
      // Instruction text drops a skill that is over its size, by name; it does not stop the step.
      tooLarge.push({ skillId: staged.skillId, rank: "declared_dependency", reason: "inline_budget_exhausted" });
      continue;
    }
    const body = files.find((f) => f.path === "SKILL.md")?.content ?? null;
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    const references = body
      ? extractOneHopReferences(body).flatMap((p) =>
          byPath.has(p) ? [{ path: p, content: byPath.get(p)! }] : [],
        )
      : [];
    units.push({ skillId: staged.skillId, rank: "declared_dependency", body, references });
  }
  const plan = planInlineExpansion({ units, budgetBytes });
  return {
    tools,
    systemContext: plan.systemContext,
    exposure: plan.includedSkillIds.map((skillId) => ({
      skillId,
      deliveryMode: "system_prompt_inline" as const,
      invocationAttributable: false,
    })),
    dropped: [...tooLarge, ...plan.dropped],
  };
}

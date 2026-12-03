#!/usr/bin/env node
// Core's unit and integration suites with only the required extensions present
// (cinatra#5058).
//
// The jobs "Presence-degraded root unit suite", "Presence-degraded agents unit
// suite" and "Presence-degraded agents integration suite" (build-image.yml) each
// remove every extension outside `cinatra.extensions` and regenerate the maps.
// This script then runs one of core's suites there (`--suite`, default `root`;
// see SUITES), each with the exact command its required job runs, with the files
// of that suite's ONE list excluded:
//   root      `pnpm test:root` at the repository root ("Perpetual core invariants");
//   agents    `pnpm test` in packages/agents ("Typecheck and unit tests");
//   packages  `pnpm test` in each workspace package its list names, one after
//             the other, every package even after a red one, so one run prints
//             all failing files ("Workspace package unit suites");
//   agents-integration
//             `pnpm test:integration` in packages/agents with the arguments of
//             "Agents integration — gated set" (no coverage, no file
//             parallelism and that job's own known-red carve-out, SUITES.args),
//             against the database of its own job. Next stage: these
//             arguments are written in this script; that they stay equal to
//             the gated job's step is not checked yet.
//   root-integration
//             `pnpm <script>` at the repository root for each root integration
//             tier its list names (`test:<name>`, each a plain `vitest run
//             --config vitest/integration/<n>.config.ts`), one after the other,
//             against the database and Redis of its own job ("Presence-degraded
//             root integration suites").
//   a2a-integration, dashboards-integration
//             `vitest run --config vitest.integration.config.ts` in packages/a2a
//             and in packages/dashboards (no coverage, no file parallelism), in
//             the job of the root integration tiers, after them, against its
//             database and Redis. No full-tree job runs these two suites today;
//             the command is the one each config's header names.
//
// THE ROOT INTEGRATION LIST (required-only-root-integration-suite.list.json)
// is a group list like the packages list below, keyed by root package script
// instead of package folder: a tier joins by a list change, no file is added
// against the base to a tier the base lists, and no tier the base lists leaves.
// One further member is `job:extension-lifecycle-db-tests`: the root
// integration test files that full-tree job runs one by one. Its files, and
// each file's step env, are READ FROM THAT JOB in build-image.yml on every
// --check and --run, so they cannot drift from it; each runs in its own vitest
// process as `vitest run <file>` with that env. A step of that job that runs
// vitest in any other form fails the check (a form it does not read).
// THE TIER DRIFT CHECK (--check of root-integration): every root script that a
// workflow step runs as `pnpm test:<name>` (alone on its line or after `run:`)
// and that runs a vitest/integration config, followed through `pnpm test:<x>`
// `&&` chains, is a member; a script that chains such a run with any other
// command fails (split it into one script per tier); a step that runs
// `vitest ... --config vitest/integration/...` itself fails (run it through a
// root script). Limits, stated: a tier run with a prefix (`timeout ... pnpm
// test:x`) or inside a longer shell line is not read; another vitest config
// family than vitest/integration is not read.
//
// THE PACKAGES LIST (required-only-packages-suite.list.json) is DATA: it names
// the packages (`packages/<name>`, each with a plain `vitest run` test script; a bare
// `vitest` script runs as `vitest run`, the same suite without watch mode)
// and, per package, the files that cannot pass with only the required
// extensions present. A package joins the run by a list change only. It only
// shrinks the same way: no file is added against the base to a package the
// base lists, and no package the base lists leaves it. A package that fails
// with an empty list turns the run red and prints its failing files.
//
// EACH LIST (required-only-<suite>-suite.list.json, next to this file) holds the
// core test FILES of its suite that cannot pass while the optional extensions
// are absent, each with the issue that moves that proof into the extension. It
// names test files (repository-relative), never extensions. It only shrinks:
//   - a file added against the base branch fails (lib/floor-base-guard.mjs, base
//     from REQUIRED_ONLY_LIST_BASE, else the pull request's base branch);
//   - a listed file that is not on disk fails;
//   - a listed file that PASSES with only the required extensions fails: the
//     listed files run in a second pass, which may fail per file, and every
//     file that passes there must leave the list.
//
// EARLY RETURNS ON AN ABSENT EXTENSION (required-only-extension-early-returns.list.json):
// a test file that RETURNS early from a test or hook when an extension path is
// absent passes in the pruned tree without running those cases. The --check of
// the root suite runs this reading.
//   What it reads. Files: every file git tracks or would track whose name ends
// in `.test.` + js, mjs, cjs, jsx, ts, mts, cts or tsx and whose text holds both
// `existsSync` and `extensions`, parsed with the TypeScript parser (a comment
// is never read). Positions: the statements directly in the body of a function
// passed to a call of `it`, `test`, `beforeAll` or `beforeEach` (also
// `it.each(...)(...)`, `test.skipIf(...)(...)` and the like); there, a statement
// `if (<cond>) return;` (no value; a block holding only that return counts).
// An EXTENSION PATH is an expression in which a literal part holds the path
// segment `extensions` (a string, every part of a template, every string
// operand of a `+` chain, every string argument of `path.join`/`path.resolve`)
// or an identifier of a same-file constant initialised from one. A PRESENCE
// ATOM is a call `existsSync(<extension path>)` (or `<x>.existsSync(...)`) or an
// identifier of a same-file PRESENCE CONSTANT: one initialised (parentheses
// aside) with a presence atom, or with an `&&` chain whose operands are
// presence atoms or expressions holding none (as in `RUN = HAS_DB && HAS_PKG`).
// <cond> is then read by its polarity: `!<atom>`, or an `||` chain of operands
// that are `!<atom>` or hold no atom, returns when the extension is ABSENT: a
// finding. `<atom>`, or an `&&`/`||` chain of operands that are atoms or hold
// none, returns when it is PRESENT: no finding. Any other <cond> holding an atom
// or a constant initialised in another form with one (a negated chain, a
// ternary, a comparison, `!a && b`, a call around it) is UNREAD: it counts as
// a finding too, so the file must be listed or the guard rewritten as
// `if (!existsSync(<path>)) return;` or as `it.skipIf(...)`. A file with a
// finding must stand on that list, each line with the issue that moves the
// proof into the extension (or "not run in this job: <reason>" when that is the
// truth); an unlisted file fails with its path and lines, a listed file with no
// finding fails as stale, and the list only shrinks against the base.
//   Limits, stated: a guard that reaches the path through another module or a
// helper; a ternary or `&&` short-circuit used as a statement instead of a
// return, or a return nested deeper than the callback's own statements; a
// `skipIf` on a single case (that case is skipped and the file still passes:
// the partial-skip limit below); a conditional `expect`; a return on what a
// file under `extensions/` holds rather than on whether it is there; an early
// return in a `describe` callback or an `afterAll`/`afterEach` hook; a caught
// error of a missing file; and cases generated only for the extensions on disk
// (a loop or filter over the tree), where an absent extension makes no case at
// all.
//
// A FULLY SKIPPED FILE DID NOT PASS (FULLY_SKIPPED_DID_NOT_PASS). The runner
// reads vitest's JSON report per file: `testResults[].status` ("passed" or
// "failed") and each test's `testResults[].assertionResults[].status`
// ("passed", "failed", "skipped", "pending", "todo"). A file passes only when
// its status is "passed" AND at least one of its tests has status "passed". A
// file in which no test ran (every test skipped, pending or todo, or its suite
// skipped; also a report row without tests) did not pass: in pass 1 it is
// reported like a failing file, and in pass 2 a listed file that did not pass
// stays listed. So a test that skips itself when an optional extension is
// absent can no longer pass there without proving anything. Limit, stated: a
// file that skips only SOME of its cases for lack of an extension still
// passes when one of its cases ran; it is not seen.
//   A file skipped for a reason that is not a missing extension (an env flag
// this job does not set, a platform, a `describe.skip` left in) is reported
// the same way. Its list line then names that reason instead of an issue:
// `"not run in this job: <reason>"`. An issue on a line says the proof moves
// into the extension; only a skip for a missing extension takes one.
//   The change that brings in this rule may add to the lists the files it
// names, and only those, with proof. A list may carry `fullySkipped`: listed
// files that this rule reports as fully skipped. Against a base whose copy of
// this script does not hold the rule (the word FULLY_SKIPPED_DID_NOT_PASS),
// --check accepts a grown list only when every added row is named in
// `fullySkipped`; any other added row fails as growth. Pass 2 then proves the
// claim: a listed file named in `fullySkipped` that pass 2 does not report as
// fully skipped fails. From the next change on every list only shrinks again.
//
// SHARDS. `--run --shard <i>/<n>` runs pass 1 as vitest's own `--shard=<i>/<n>`:
// every shard has the same command, config and list, so each test file of the
// suite runs in exactly one shard. Pass 2 (the listed files, which must still
// fail) is not split: it runs whole in shard 1, because its verdict names a
// listed file that did not run and a split would call the other shard's files
// "not run". The list check runs at the start of every shard (it is a read of
// the same files; both shards give the same verdict).
//
// THE SIGNAL. Both passes run vitest with REQUIRED_ONLY_VAR set to "1"
// (suiteEnv). A test case that reads the whole extension tree and fails closed
// when an extension is missing (cinatra#5323) skips when requiredOnlyTree() is
// true. Only this runner sets it; the full-tree job runs `pnpm test:root`
// without it, so there those cases run and still fail on a missing extension.
//
// THE SIGNAL'S READERS (required-only-signal-readers.list.json) are the files
// that read the signal, each with its issue; the list only shrinks. The --check
// of the root suite (every shard of "Presence-degraded root unit suite") runs
// this reading and fails on a reader that is not listed, on a listed file that
// no longer reads it, and on a list that grew against the base.
//   What it reads. Files: every file git tracks or would track whose name ends
// in .js, .mjs, .cjs, .jsx, .ts, .mts, .cts or .tsx and whose text holds this
// script's file name or the variable's name, except this script and its own
// test file; parsed with the TypeScript parser (a comment is never read).
// Positions, ES modules only: an `import` declaration of this script by a
// relative path naming requiredOnlyTree, REQUIRED_ONLY_VAR or suiteEnv, or a
// namespace import of it read as <ns>.<that name>; an `export ... from` it
// naming one of them (or `export *`); an `import()` of it destructured to one
// of them, or bound and read as .<that name>; and anywhere, the variable's name
// as a whole string or as an identifier (`process.env.<NAME>`,
// `process.env["<NAME>"]`, `const { <NAME> } = ...`). A READER is a file with
// one of these. Any other load of this script, `require(...)`,
// `require.resolve(...)`, `createRequire(...)(...)` or `import x =
// require(...)`, is UNREAD and fails with its file and line: CommonJS forms are
// not read. Limits, stated: a name assembled at run time; a file git ignores;
// an import through a path alias, an absolute path or a computed specifier; a
// helper re-exported under another name is caught in the re-exporting file only
// (re-exports are not followed); a namespace read as <ns>["<that name>"].
//
// NEXT STAGE (not built): packages/a2a/src/__tests__/round-trip.integration.test.ts
// can pass without running its round trip when no published agent template
// exists (it returns early after resolveFirstPublishedAgent throws); neither
// reading above sees that form.
//
// Modes (each takes `--suite <name>`, default `root`; `--run` also `--shard <i>/<n>`):
//   --check   the list: readable, every file on disk and in the suite's folder,
//             no growth against the base.
//   --run     pass 1: the suite without the listed files (must pass; one shard
//             of it with --shard); pass 2: the listed files alone (each must
//             still fail; with --shard, in shard 1 only).
//             Each failure prints the exact file list to add or remove.
//   --derive  print a candidate list: every test file of the suite whose strings
//             name an optional extension (a pinned package outside
//             `cinatra.extensions`) by package name or by `extensions/` path,
//             read the way scripts/audit/core-pack-pin-gate.mjs reads them.
//             A static, conservative seed; the CI run of --run is the proof.
//
// Exit 0 ok, 1 failed, 2 error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareFloorWithBase, newKeys, readFileAtBase } from "../audit/lib/floor-base-guard.mjs";

/** The TypeScript parser, loaded synchronously (the --check is synchronous). */
const requireTs = () => createRequire(import.meta.url)("typescript");

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SCRIPT_REL = "scripts/ci/required-only-root-suite.mjs";
/**
 * The suites: the list, the folder the suite runs in, the package.json script of
 * that folder it runs, and the arguments added to that script (`args`, optional).
 */
export const SUITES = {
  root: { list: "scripts/ci/required-only-root-suite.list.json", dir: ".", script: "test:root" },
  agents: { list: "scripts/ci/required-only-agents-suite.list.json", dir: "packages/agents", script: "test" },
  // A group: the packages and their folders come from the list (parsePackagesList).
  packages: { list: "scripts/ci/required-only-packages-suite.list.json", group: true, key: "packages", script: "test" },
  // A group of root package scripts: each member is a script of the root
  // package.json, run at the repository root (parseGroupList, key "scripts").
  "root-integration": { list: "scripts/ci/required-only-root-integration-suite.list.json", group: true, key: "scripts" },
  // The arguments of the step "Agents integration tests — gated set
  // (packages/agents)" after its script's own `vitest run --config ...`: the
  // files it excludes are that job's known-red carve-out (not files that need an
  // optional extension), so they are left out here too and are not on the list.
  // Next stage: these arguments are written here; that they stay equal to the
  // gated job's step is not checked yet.
  "agents-integration": {
    list: "scripts/ci/required-only-agents-integration-suite.list.json",
    dir: "packages/agents",
    script: "test:integration",
    args: [
      "--no-coverage",
      "--no-file-parallelism",
      ...[
        "extension-handler",
        "lifecycle-repair-dispatch",
        "lifecycle-repair-successor-batch",
        "store-auth-policy",
        "trigger-gate",
        "trigger-gate-integration",
        "trigger-handlers",
        "trigger-schedule",
      ].flatMap((name) => ["--exclude", `**/${name}.integration.test.ts`]),
    ],
  },
  // The integration configs of packages/a2a and packages/dashboards, one file at
  // a time (the dashboards files share the job's SUPABASE_SCHEMA). packages/
  // dashboards has no integration script, so its plain `test` script takes the
  // config as an argument.
  "a2a-integration": {
    list: "scripts/ci/required-only-a2a-integration-suite.list.json",
    dir: "packages/a2a",
    script: "test:integration",
    args: ["--no-coverage", "--no-file-parallelism"],
  },
  "dashboards-integration": {
    list: "scripts/ci/required-only-dashboards-integration-suite.list.json",
    dir: "packages/dashboards",
    script: "test",
    args: ["--config", "vitest.integration.config.ts", "--no-coverage", "--no-file-parallelism"],
  },
};
export const LIST_REL = SUITES.root.list;
export const BASE_VAR = "REQUIRED_ONLY_LIST_BASE";
export const DEFAULT_ISSUE = "cinatra#4853";
export const REQUIRED_ONLY_VAR = "CINATRA_REQUIRED_ONLY_SUITE";

/** True only when the environment says the suite runs with only the required extensions (set by suiteEnv, never by default). */
export const requiredOnlyTree = (env = process.env) => env?.[REQUIRED_ONLY_VAR] === "1";

/** The environment of both passes: the caller's, with the signal set. */
export const suiteEnv = (env = process.env) => ({ ...env, [REQUIRED_ONLY_VAR]: "1" });

/** The list of the files that read the signal, and this script's own test file (not read for readers). */
export const READERS_LIST = "scripts/ci/required-only-signal-readers.list.json";
export const SCRIPT_TEST_REL = "scripts/ci/__tests__/required-only-root-suite.test.mjs";
/** The exports of this script that carry the signal. */
export const SIGNAL_EXPORTS = ["REQUIRED_ONLY_VAR", "requiredOnlyTree", "suiteEnv"];
const SCRIPT_EXTS = ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"];

/** A suite by name; throws on an unknown one. */
export function suiteOf(name = "root") {
  if (!Object.hasOwn(SUITES, name)) throw new Error(`unknown suite "${name}" (known: ${Object.keys(SUITES).join(", ")})`);
  return { name, tag: `[required-only-${name}-suite]`, ...SUITES[name] };
}

/** A listed (repository-relative) file as a path relative to the suite's folder; null when it is outside it. */
export function suitePath(suite, file) {
  if (suite.dir === ".") return file;
  return file.startsWith(`${suite.dir}/`) ? file.slice(suite.dir.length + 1) : null;
}
const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;
/** The second form of a list line: a fully skipped file whose skip is not a missing extension. */
const NOT_RUN_RE = /^not run in this job: \S.*$/;
/** The word the base's copy of this script holds once the fully-skipped rule is in (see the header). */
export const SKIP_RULE = "FULLY_SKIPPED_DID_NOT_PASS";
const NOTE =
  "Core test files that cannot pass with only the required extensions present (cinatra#5058), each with the issue that moves its proof into the extension. " +
  "Shrink-only: no file is added against the base branch, and a file that passes without the optional extensions must leave the list.";

/** The list as `{ file: issue }`; throws on a list that is not one. */
export function parseList(text) {
  const doc = JSON.parse(text);
  if (!doc?.files || typeof doc.files !== "object" || Array.isArray(doc.files)) throw new Error("the list has no `files` object");
  for (const [file, issue] of Object.entries(doc.files)) {
    if (typeof issue !== "string" || (!ISSUE_RE.test(issue) && !NOT_RUN_RE.test(issue))) throw new Error(`the issue of ${file} is not of the form repo#N or "not run in this job: <reason>"`);
    if (file.startsWith("/") || file.includes("\\") || file.split("/").includes("..")) throw new Error(`${file} is not a repository-relative path`);
  }
  return doc.files;
}

/**
 * A list's `fullySkipped` (see A FULLY SKIPPED FILE DID NOT PASS): a set of
 * listed files; throws when it is not an array of listed files.
 */
export function parseFullySkipped(text, listedFiles) {
  const doc = JSON.parse(text);
  if (doc?.fullySkipped === undefined) return new Set();
  if (!Array.isArray(doc.fullySkipped) || doc.fullySkipped.some((f) => typeof f !== "string")) throw new Error("its `fullySkipped` is not a list of files");
  const outside = doc.fullySkipped.filter((f) => !listedFiles.includes(f));
  if (outside.length) throw new Error(`its \`fullySkipped\` names file(s) the list does not hold: ${outside.join(", ")}`);
  return new Set(doc.fullySkipped);
}

/** Pass 2's proof of `fullySkipped`: the named files the run reported as anything but fully skipped. */
export function judgeFullySkipped(proven, statuses) {
  return [...proven].filter((f) => statuses.has(f) && statuses.get(f) !== "skipped").sort();
}

/** The two kinds of group: the members' key in the list, the form of a member, and the word for one. */
const GROUP_KINDS = {
  packages: { re: /^packages\/[a-z0-9][a-z0-9._-]*$/, form: "a workspace package folder of the form packages/<name>", noun: "package" },
  scripts: { re: /^(?:test:[a-z0-9][a-z0-9:-]*|job:extension-lifecycle-db-tests)$/, form: "a root package script of the form test:<name> (or job:extension-lifecycle-db-tests)", noun: "tier" },
};

/** The full-tree job whose root integration files run one by one, as a member of root-integration. */
export const FULL_TREE_JOB = "extension-lifecycle-db-tests";
export const JOB_MEMBER = `job:${FULL_TREE_JOB}`;
export const WORKFLOW_REL = ".github/workflows/build-image.yml";
const WORKFLOWS_DIR = ".github/workflows";
const INTEGRATION_CONFIG_PREFIX = "vitest/integration/";

/**
 * The test files a job of the workflow runs as `pnpm exec vitest run <file>`,
 * each with its step's `env:` (`{ files: [{ file, env, ifExists }], refused }`).
 * `refused` names every step that runs vitest in another form, or whose env
 * is not a plain value; null when the job is absent.
 */
export function jobVitestFiles(workflow, job = FULL_TREE_JOB) {
  const start = workflow.indexOf(`\n  ${job}:\n`);
  if (start < 0) return null;
  const rest = workflow.slice(start + job.length + 5);
  const end = rest.search(/\n {2}[a-z0-9_-]+:\s*\n/);
  const body = end < 0 ? rest : rest.slice(0, end);
  const files = [];
  const refused = [];
  for (const step of body.split(/\n {6}- /).slice(1)) {
    const name = step.match(/^name: (.+)$/m)?.[1] ?? step.split("\n")[0];
    const runLine = step.match(/^ {8}run: (.*)$/m)?.[1] ?? (step.startsWith("run: ") ? step.split("\n")[0].slice(5) : null);
    if (runLine === null) continue;
    const block = runLine.trim() === "|" || runLine.trim() === ">";
    const text = block ? step.slice(step.indexOf(runLine)) : runLine;
    if (!/\bvitest\b/.test(text)) continue;
    const m = /^pnpm exec vitest run (\S+)$/.exec(runLine.trim());
    if (block || !m || m[1].startsWith("-") || !/\.test\.tsx?$/.test(m[1])) {
      refused.push(`${name}: \`${runLine.trim()}\``);
      continue;
    }
    const env = {};
    const envBlock = step.match(/^ {8}env:\n((?: {10}.*\n?)+)/m)?.[1] ?? "";
    for (const line of envBlock.split("\n").filter(Boolean)) {
      const kv = /^ {10}([A-Za-z_][A-Za-z0-9_]*): (.+)$/.exec(line);
      const raw = kv?.[2].trim();
      const value = raw && /^(['"])(.*)\1$/.exec(raw)?.[2] || raw;
      if (!kv || /\$\{\{/.test(raw) || /^['"]/.test(value)) {
        refused.push(`${name}: env line \`${line.trim()}\``);
        continue;
      }
      env[kv[1]] = value;
    }
    const ifExists = /^ {8}if: \$\{\{ hashFiles\('([^']+)'\) != '' \}\}$/m.exec(step)?.[1] === m[1];
    if (/^ {8}if: /m.test(step) && !ifExists) {
      refused.push(`${name}: a condition this check does not read`);
      continue;
    }
    files.push({ file: m[1], env, ifExists });
  }
  return { files, refused };
}

/**
 * The root integration tiers the workflows run: `{ tiers, refused }`. A tier is
 * a root script whose whole command is `vitest run --config
 * vitest/integration/...`, reached from a `pnpm test:<name>` step through
 * `pnpm test:<x>` `&&` chains. `refused` names a script that chains a tier
 * run with any other command, and a step that runs an integration config
 * itself.
 */
export function workflowTiers(workflows, scripts) {
  const tiers = new Set();
  const refused = new Set();
  const seen = new Set();
  const isTier = (cmd) => /^vitest run --config vitest\/integration\/[^\s;&|<>$`]+(?: [^;&|<>$`]*)?$/.test(cmd.trim());
  const follow = (name, from) => {
    if (seen.has(name)) return;
    seen.add(name);
    const cmd = scripts?.[name];
    if (typeof cmd !== "string") return;
    if (isTier(cmd)) {
      tiers.add(name);
      return;
    }
    const parts = cmd.split("&&").map((x) => x.trim());
    if (parts.length < 2) return;
    const refs = parts.map((x) => /^pnpm (?:run )?(test:[a-z0-9:-]+)$/.exec(x)?.[1] ?? null);
    if (refs.every(Boolean)) {
      for (const r of refs) follow(r, from);
    } else if (parts.some((x) => x.includes(INTEGRATION_CONFIG_PREFIX))) {
      refused.add(`${name} (${from}) runs a vitest/integration tier and another command in one script; split it into one script per tier`);
    }
  };
  for (const [file, text] of workflows) {
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (t.startsWith("#")) continue;
      const m = /^(?:- )?(?:run: )?pnpm (?:run )?(test:[a-z0-9:-]+)$/.exec(t);
      if (m) follow(m[1], file);
      if (/\bvitest\b.*--config[ =]vitest\/integration\//.test(t)) refused.add(`${file}: \`${t}\` runs a vitest/integration config itself; run it through a root script`);
    }
  }
  return { tiers: [...tiers].sort(), refused: [...refused].sort() };
}

/** The workflow files, as `[[relative path, text]]`. */
function readWorkflows(root) {
  const dir = join(root, WORKFLOWS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => [`${WORKFLOWS_DIR}/${f}`, readFileSync(join(dir, f), "utf8")]);
}

/** A group list as `{ member: { file: issue } }` (members under `key`); throws on a list that is not one. */
export function parseGroupList(text, key = "packages") {
  const kind = GROUP_KINDS[key];
  const doc = JSON.parse(text);
  if (!doc?.[key] || typeof doc[key] !== "object" || Array.isArray(doc[key])) throw new Error(`the list has no \`${key}\` object`);
  const out = {};
  for (const [member, files] of Object.entries(doc[key])) {
    if (!kind.re.test(member)) throw new Error(`${member} is not ${kind.form}`);
    out[member] = parseList(JSON.stringify({ files }));
  }
  return out;
}

/** The packages list as `{ "packages/<name>": { file: issue } }`; throws on a list that is not one. */
export const parsePackagesList = (text) => parseGroupList(text, "packages");

/** Growth of a group list: a file added to a member the base lists, or a member the base lists that is gone. */
export function groupGrowth(base, head, noun = "package") {
  const out = [];
  for (const [member, files] of Object.entries(base)) {
    if (!Object.hasOwn(head, member)) out.push(`${member} (the ${noun} left the run)`);
    else out.push(...newKeys(Object.keys(files), Object.keys(head[member])));
  }
  return out.sort();
}

/** Growth of the packages list. */
export const packagesGrowth = (base, head) => groupGrowth(base, head, "package");

/**
 * The list compared with its copy on the base. A base without the list, whose
 * copy of this script is absent or does not name the list, is the introducing
 * change; a base whose script names the list but lacks it fails closed.
 */
export function checkBase({ root, env, files, suite = suiteOf(), proven = new Set() }) {
  const result = compareFloorWithBase({
    gate: `required-only-${suite.name}-suite`,
    envVar: BASE_VAR,
    floorPath: suite.list,
    headFloor: files,
    parse: suite.group ? (text) => parseGroupList(text, suite.key) : parseList,
    grown: suite.group ? (base, head) => groupGrowth(base, head, GROUP_KINDS[suite.key].noun) : (base, head) => newKeys(Object.keys(base), Object.keys(head)),
    repoRoot: root,
    env,
  });
  if (result.status === "unreadable" && result.ref && !readFileAtBase(root, result.ref, suite.list).ok) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    const introducing = scriptAtBase.ok ? !scriptAtBase.text.includes(suite.list) : /is not on the base/.test(scriptAtBase.reason);
    if (introducing) {
      return { ok: true, lines: [`${suite.tag} the base "${result.ref}" holds neither the list ${suite.list} nor a script that names it: the introducing change; nothing to compare.`] };
    }
  }
  if (result.status === "grew" && result.ref && Object.hasOwn(SUITES, suite.name.split(" ")[0])) {
    const scriptAtBase = readFileAtBase(root, result.ref, SCRIPT_REL);
    if (scriptAtBase.ok && !scriptAtBase.text.includes(SKIP_RULE)) {
      const growth = result.growth ?? [];
      const unproven = growth.filter((g) => !proven.has(g));
      if (unproven.length === 0) {
        return {
          ok: true,
          grewByRule: true,
          lines: [`${suite.tag} the base "${result.ref}" counts a fully skipped file as passing: this change brings in the rule that it did not pass, and every added row is named in the list's \`fullySkipped\` (pass 2 proves each one):`, ...growth.map((g) => `  + ${g}`)],
        };
      }
      return {
        ...result,
        ok: false,
        lines: [...result.lines, `${suite.tag} FAIL — against a base without the fully-skipped rule, only rows named in the list's \`fullySkipped\` may be added; these are not:`, ...unproven.map((g) => `  + ${g}`)],
      };
    }
  }
  return result;
}

/**
 * A member of a group as a suite of its own: a package (its folder, the group's
 * script) or a root script (the repository root, that script).
 */
export function packageSuite(group, member) {
  const where = group.key === "scripts" ? { dir: ".", script: member } : { dir: member, script: group.script };
  return { name: `${group.name} ${member}`, tag: `[required-only-${group.name}-suite ${member}]`, list: group.list, ...where };
}

/** The job member read from the workflow: `{ ok, lines, files }` (the files on disk, each with its env). */
export function jobMember(root, one) {
  const p = join(root, WORKFLOW_REL);
  const read = existsSync(p) ? jobVitestFiles(readFileSync(p, "utf8")) : null;
  if (!read) return { ok: false, lines: [`${one.tag} FAIL — ${WORKFLOW_REL} has no job ${FULL_TREE_JOB}; the member cannot be read.`], files: [] };
  const lines = [];
  let ok = true;
  if (read.refused.length) {
    ok = false;
    lines.push(`${one.tag} FAIL — ${read.refused.length} step(s) of ${FULL_TREE_JOB} run vitest in a form this check does not read (one \`pnpm exec vitest run <file>\` per step, plain env values):`, ...read.refused.map((r) => `  - ${r}`));
  }
  const gone = read.files.filter((x) => !x.ifExists && !existsSync(join(root, x.file))).map((x) => x.file);
  if (gone.length) {
    ok = false;
    lines.push(`${one.tag} FAIL — ${gone.length} file(s) the job runs are not on disk:`, ...gone.map((f) => `  - ${f}`));
  }
  const files = read.files.filter((x) => existsSync(join(root, x.file)));
  if (!files.length) {
    ok = false;
    lines.push(`${one.tag} FAIL — the job ${FULL_TREE_JOB} runs no test file this check reads.`);
  }
  return { ok, lines, files };
}

/** --check of a group: `{ ok, lines, members, files }` (and `packages` for the packages group). */
function checkGroup({ root, env, suite }) {
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  const { noun } = GROUP_KINDS[suite.key];
  let packages;
  let proven;
  try {
    const text = readFileSync(p, "utf8");
    packages = parseGroupList(text, suite.key);
    proven = parseFullySkipped(text, Object.values(packages).flatMap((f) => Object.keys(f)));
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files: packages, suite, proven });
  const lines = [...guard.lines];
  let ok = guard.ok;
  for (const [dir, files] of Object.entries(packages)) {
    const one = packageSuite(suite, dir);
    if (dir === JOB_MEMBER) {
      const job = jobMember(root, one);
      lines.push(...job.lines);
      if (!job.ok) ok = false;
      const outside = Object.keys(files).filter((f) => !job.files.some((x) => x.file === f)).sort();
      if (outside.length) {
        ok = false;
        lines.push(`${one.tag} FAIL — ${outside.length} listed file(s) are not run by the job ${FULL_TREE_JOB}; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
      }
      continue;
    }
    try {
      testArgv(root, one);
    } catch (e) {
      ok = false;
      lines.push(`${one.tag} FAIL — ${e.message}; a ${noun} runs here only with a plain \`vitest run\` (or bare \`vitest\`) script.`);
    }
    const outside = Object.keys(files).filter((f) => suitePath(one, f) === null).sort();
    if (outside.length) lines.push(`${one.tag} FAIL — ${outside.length} listed file(s) are outside ${one.dir}/; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
    const gone = Object.keys(files).filter((f) => !existsSync(join(root, f))).sort();
    if (gone.length) lines.push(`${one.tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
    if (outside.length || gone.length) ok = false;
  }
  if (suite.key === "scripts") {
    let pkgScripts = {};
    try {
      pkgScripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.scripts ?? {};
    } catch {
      // no root package.json: no tier is read, the members' own checks above fail
    }
    const drift = workflowTiers(readWorkflows(root), pkgScripts);
    const missing = drift.tiers.filter((t) => !Object.hasOwn(packages, t));
    if (missing.length) lines.push(`${tag} FAIL — ${missing.length} root integration tier(s) a workflow runs on the full tree are not members; ADD them to ${list}:`, ...missing.map((t) => `  - ${t}`));
    if (drift.refused.length) lines.push(`${tag} FAIL — the tier drift check cannot read:`, ...drift.refused.map((r) => `  - ${r}`));
    if (missing.length || drift.refused.length) ok = false;
  }
  const count = Object.values(packages).reduce((n, f) => n + Object.keys(f).length, 0);
  if (ok) lines.push(`${tag} OK — ${Object.keys(packages).length} ${noun}(s), ${count} listed file(s), all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  return { ok, lines, members: packages, ...(suite.key === "packages" ? { packages } : {}), files: Object.assign({}, ...Object.values(packages)), proven };
}

/** --check: `{ ok, lines, files }` (and `packages` for the packages group). */
export function runCheck({ root = REPO_ROOT, env = process.env, suite: name = "root" } = {}) {
  const suite = suiteOf(name);
  if (suite.group) return checkGroup({ root, env, suite });
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  let files;
  let proven;
  try {
    const text = readFileSync(p, "utf8");
    files = parseList(text);
    proven = parseFullySkipped(text, Object.keys(files));
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files, suite, proven });
  const lines = [...guard.lines];
  const outside = Object.keys(files).filter((f) => suitePath(suite, f) === null).sort();
  if (outside.length) lines.push(`${tag} FAIL — ${outside.length} listed file(s) are outside ${suite.dir}/, the suite's folder; REMOVE them from ${list}:`, ...outside.map((f) => `  - ${f}`));
  const gone = Object.keys(files).filter((f) => !existsSync(join(root, f))).sort();
  if (gone.length) lines.push(`${tag} FAIL — ${gone.length} listed file(s) are not on disk; REMOVE them from ${list}:`, ...gone.map((f) => `  - ${f}`));
  let ok = guard.ok && outside.length === 0 && gone.length === 0;
  if (ok) lines.push(`${tag} OK — ${Object.keys(files).length} listed file(s), all on disk, ${guard.grewByRule ? "the list grew only by the rule's introducing change" : "the list does not grow"}.`);
  if (name === "root") {
    for (const r of [checkReaders({ root, env }), checkEarlyReturns({ root, env })]) {
      ok = ok && r.ok;
      lines.push(...r.lines);
    }
  }
  return { ok, lines, files, proven };
}

/** True when `spec`, written in the file `rel`, is a relative path to this script. */
const namesScript = (rel, spec) => typeof spec === "string" && spec.startsWith(".") && posix.normalize(posix.join(posix.dirname(rel), spec)) === SCRIPT_REL;

/** True when a script file reads the signal (see THE SIGNAL'S READERS). Parsed, so a comment is never a reader. */
export function readsSignal(rel, text, ts) {
  return readSignal(rel, text, ts).reads;
}

/** A script file's reading of the signal: `{ reads, unread }` (unread: the lines of a load of this script in a form not read). */
export function readSignal(rel, text, ts) {
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.jsx$/.test(rel) ? ts.ScriptKind.JSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
  const signal = new Set(SIGNAL_EXPORTS);
  const spec = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && namesScript(rel, n.text);
  const namespaces = new Set();
  let viaModule = false; // a module of this script bound to a name and read as <it>.<signal name>
  let hit = false;
  const unread = [];
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const bindingNames = (pattern) => (ts.isObjectBindingPattern(pattern) ? pattern.elements.map((e) => (e.propertyName ?? e.name).getText(sf)) : []);
  const assignedNames = (target) => {
    while (ts.isParenthesizedExpression(target)) target = target.expression;
    return ts.isObjectLiteralExpression(target) ? target.properties.map((p) => (p.name ? p.name.getText(sf) : "")) : null;
  };
  const visit = (node) => {
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && spec(node.moduleReference.expression)) {
      unread.push(lineOf(node));
    } else if (ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword && spec(node.arguments[0])) {
      const e = node.expression;
      const requireCall = (ts.isIdentifier(e) && e.text === "require") || (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "require") || ts.isCallExpression(e);
      if (requireCall) unread.push(lineOf(node));
    }
    if (ts.isImportDeclaration(node) && spec(node.moduleSpecifier)) {
      const b = node.importClause?.namedBindings;
      if (b && ts.isNamedImports(b) && b.elements.some((e) => signal.has((e.propertyName ?? e.name).text))) hit = true;
      if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    } else if (ts.isExportDeclaration(node) && spec(node.moduleSpecifier)) {
      const c = node.exportClause;
      if (!c || (ts.isNamedExports(c) && c.elements.some((e) => signal.has((e.propertyName ?? e.name).text)))) hit = true;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && spec(node.arguments[0])) {
      let up = node.parent;
      while (up && (ts.isAwaitExpression(up) || ts.isParenthesizedExpression(up))) up = up.parent;
      const names = up && ts.isVariableDeclaration(up) ? (ts.isObjectBindingPattern(up.name) ? bindingNames(up.name) : null) : up && ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken ? assignedNames(up.left) : null;
      if (names) {
        if (names.some((n) => signal.has(n))) hit = true;
      } else viaModule = true;
    } else if ((ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === REQUIRED_ONLY_VAR) {
      hit = true;
    } else if (ts.isPropertyAccessExpression(node) && signal.has(node.name.text) && ts.isIdentifier(node.expression) && (namespaces.has(node.expression.text) || viaModule)) {
      hit = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { reads: hit, unread };
}

/** The script files under `root` that git tracks or would track and that name this script or the variable (a fixed-string prefilter; the parser decides). */
function signalCandidates(root) {
  const r = spawnSync("git", ["grep", "-l", "-F", "--untracked", "-e", posix.basename(SCRIPT_REL), "-e", REQUIRED_ONLY_VAR, "--", ...SCRIPT_EXTS.map((x) => `*.${x}`)], { cwd: root, encoding: "utf8" });
  if (r.status === 1) return [];
  if (r.status !== 0) throw new Error(`git grep exited ${r.status}: ${(r.stderr ?? "").trim()}`);
  return r.stdout.split("\n").filter(Boolean).filter((f) => f !== SCRIPT_REL && f !== SCRIPT_TEST_REL).sort();
}

/** The list of the test files that return early on an absent extension path (see the header). */
export const EARLY_RETURNS_LIST = "scripts/ci/required-only-extension-early-returns.list.json";
const HOOK_CALLS = new Set(["it", "test", "beforeAll", "beforeEach"]);

/** The lines of a file's early returns on an absent extension path (see EARLY RETURNS ON AN ABSENT EXTENSION). */
export function extensionEarlyReturns(rel, text, ts) {
  return readEarlyReturns(rel, text, ts).absent;
}

/** A file's early-return guards on an extension path: `{ absent, unread }` (line numbers; see the header). */
export function readEarlyReturns(rel, text, ts) {
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.jsx$/.test(rel) ? ts.ScriptKind.JSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
  const decls = [];
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) decls.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const pathConsts = new Set();
  const presenceConsts = new Set(); // initialised in a read form
  const otherPresenceConsts = new Set(); // initialised in another form holding an atom
  const holds = (e, pred) => {
    let hit = false;
    const v = (n) => {
      if (hit) return;
      if (pred(n)) hit = true;
      else ts.forEachChild(n, v);
    };
    v(e);
    return hit;
  };
  const SEGMENT = /(?:^|\/)extensions(?:\/|$)/;
  const literalPart = (n) =>
    ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && SEGMENT.test(n.text)) ||
    (ts.isIdentifier(n) && pathConsts.has(n.text));
  const isPath = (e) => holds(e, literalPart);
  const strip = (e) => {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    return e;
  };
  const isExists = (n) => {
    if (!ts.isCallExpression(n) || !n.arguments[0]) return false;
    const e = n.expression;
    const named = (ts.isIdentifier(e) && e.text === "existsSync") || (ts.isPropertyAccessExpression(e) && e.name.text === "existsSync");
    return named && isPath(n.arguments[0]);
  };
  const isAtom = (e) => {
    e = strip(e);
    return isExists(e) || (ts.isIdentifier(e) && presenceConsts.has(e.text));
  };
  const holdsAtom = (e) => holds(e, (n) => isExists(n) || (ts.isIdentifier(n) && (presenceConsts.has(n.text) || otherPresenceConsts.has(n.text))));
  const chain = (e, op) => {
    e = strip(e);
    return ts.isBinaryExpression(e) && e.operatorToken.kind === op ? [...chain(e.left, op), ...chain(e.right, op)] : [e];
  };
  const AND = ts.SyntaxKind.AmpersandAmpersandToken;
  const OR = ts.SyntaxKind.BarBarToken;
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of decls) {
      const name = d.name.text;
      if (presenceConsts.has(name) || otherPresenceConsts.has(name)) continue;
      const init = strip(d.initializer);
      if (isAtom(init) || (chain(init, AND).length > 1 && chain(init, AND).every((o) => isAtom(o) || !holdsAtom(o)) && chain(init, AND).some(isAtom))) {
        presenceConsts.add(name);
        grew = true;
      } else if (holdsAtom(init)) {
        otherPresenceConsts.add(name);
        grew = true;
      } else if (!pathConsts.has(name) && isPath(init)) {
        pathConsts.add(name);
        grew = true;
      }
    }
  }
  const negatedAtom = (e) => {
    e = strip(e);
    return ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken && isAtom(e.operand);
  };
  /** "absent" | "present" | "unread" | null (no atom). */
  const polarity = (cond) => {
    if (!holdsAtom(cond)) return null;
    if (negatedAtom(cond)) return "absent";
    if (isAtom(cond)) return "present";
    const ors = chain(cond, OR);
    if (ors.length > 1 && ors.every((o) => negatedAtom(o) || isAtom(o) || !holdsAtom(o))) {
      if (ors.some(negatedAtom)) return "absent";
      return "present";
    }
    const ands = chain(cond, AND);
    if (ands.length > 1 && ands.every((o) => isAtom(o) || !holdsAtom(o))) return "present";
    return "unread";
  };
  const hookName = (e) => {
    while (ts.isCallExpression(e) || ts.isPropertyAccessExpression(e)) e = e.expression;
    return ts.isIdentifier(e) ? e.text : null;
  };
  const absent = [];
  const unread = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) && HOOK_CALLS.has(hookName(n.expression))) {
      for (const fn of n.arguments) {
        if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body || !ts.isBlock(fn.body)) continue;
        for (const st of fn.body.statements) {
          if (!ts.isIfStatement(st)) continue;
          const t = st.thenStatement;
          const ret = ts.isReturnStatement(t) ? t : ts.isBlock(t) && t.statements.length === 1 && ts.isReturnStatement(t.statements[0]) ? t.statements[0] : null;
          if (!ret || ret.expression) continue;
          const pol = polarity(st.expression);
          const line = sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
          if (pol === "absent") absent.push(line);
          else if (pol === "unread") unread.push(line);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { absent, unread };
}

/** The test files that return early on an absent extension path, against their list: `{ ok, lines, findings }`. */
export function checkEarlyReturns({ root = REPO_ROOT, env = process.env } = {}) {
  const suite = { name: "extension-early-returns", tag: "[required-only-extension-early-returns]", list: EARLY_RETURNS_LIST };
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  let listed;
  try {
    listed = parseList(readFileSync(p, "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const findings = {};
  const unreadGuards = {};
  try {
    const ts = requireTs();
    const r = spawnSync("git", ["grep", "-l", "-F", "--untracked", "-e", "existsSync", "--", ...SCRIPT_EXTS.map((x) => `*.test.${x}`)], { cwd: root, encoding: "utf8" });
    if (r.status !== 0 && r.status !== 1) throw new Error(`git grep exited ${r.status}: ${(r.stderr ?? "").trim()}`);
    for (const f of (r.stdout ?? "").split("\n").filter(Boolean).sort()) {
      const text = readFileSync(join(root, f), "utf8");
      if (!text.includes("extensions")) continue;
      const at = readEarlyReturns(f, text, ts);
      if (at.absent.length) findings[f] = at.absent;
      if (at.unread.length) unreadGuards[f] = at.unread;
    }
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the test files cannot be read (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files: listed, suite });
  const lines = [...guard.lines];
  const unlisted = Object.keys(findings).filter((f) => !Object.hasOwn(listed, f));
  const unlistedUnread = Object.keys(unreadGuards).filter((f) => !Object.hasOwn(listed, f) && !Object.hasOwn(findings, f)).sort();
  const stale = Object.keys(listed).filter((f) => !Object.hasOwn(findings, f) && !Object.hasOwn(unreadGuards, f)).sort();
  if (unlisted.length) lines.push(`${tag} FAIL — ${unlisted.length} test file(s) return early when an extension path is absent and are not on ${list}; such a case passes in the pruned tree without running. Use \`it.skipIf\` or move the proof into the extension; a new file is refused (the list only shrinks):`, ...unlisted.map((f) => `  - ${f} (line ${findings[f].join(", ")})`));
  if (unlistedUnread.length) lines.push(`${tag} FAIL — ${unlistedUnread.length} test file(s) return early on a condition about an extension path in a form this check does not read (it cannot tell whether the return is for an absent extension); rewrite the guard as \`if (!existsSync(<path>)) return;\` or \`it.skipIf(...)\`, or list the file:`, ...unlistedUnread.map((f) => `  - ${f} (line ${unreadGuards[f].join(", ")})`));
  if (stale.length) lines.push(`${tag} FAIL — ${stale.length} listed file(s) no longer return early on an absent extension path or are gone; REMOVE them from ${list}:`, ...stale.map((f) => `  - ${f}`));
  const ok = guard.ok && unlisted.length === 0 && unlistedUnread.length === 0 && stale.length === 0;
  if (ok) lines.push(`${tag} OK — ${Object.keys(findings).length} file(s) with an early return on an absent extension path, ${Object.keys(unreadGuards).length} with a guard in a form not read, all listed, none stale, the list does not grow.`);
  return { ok, lines, findings, unread: unreadGuards };
}

/** The readers of the signal against their list: `{ ok, lines, readers }`. */
export function checkReaders({ root = REPO_ROOT, env = process.env } = {}) {
  const suite = { name: "signal-readers", tag: "[required-only-signal-readers]", list: READERS_LIST };
  const { tag, list } = suite;
  const p = join(root, list);
  if (!existsSync(p)) return { ok: false, lines: [`${tag} FAIL — the list ${list} is missing; an absent list is not an empty one.`] };
  let listed;
  try {
    listed = parseList(readFileSync(p, "utf8"));
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the list ${list} is not readable (${e.message}).`] };
  }
  const readers = [];
  const unread = {};
  try {
    const ts = requireTs();
    for (const f of signalCandidates(root)) {
      const r = readSignal(f, readFileSync(join(root, f), "utf8"), ts);
      if (r.reads) readers.push(f);
      if (r.unread.length) unread[f] = r.unread;
    }
  } catch (e) {
    return { ok: false, lines: [`${tag} FAIL — the readers cannot be read (${e.message}).`] };
  }
  const guard = checkBase({ root, env, files: listed, suite });
  const lines = [...guard.lines];
  const unlisted = readers.filter((f) => !Object.hasOwn(listed, f));
  const stale = Object.keys(listed).filter((f) => !readers.includes(f)).sort();
  if (unlisted.length) lines.push(`${tag} FAIL — ${unlisted.length} file(s) read the required-only signal (${REQUIRED_ONLY_VAR}) and are not on ${list}; a new reader is refused (the list only shrinks): run the case in the full tree, or move its proof into the extension:`, ...unlisted.map((f) => `  - ${f}`));
  if (stale.length) lines.push(`${tag} FAIL — ${stale.length} listed file(s) no longer read the signal or are gone; REMOVE them from ${list}:`, ...stale.map((f) => `  - ${f}`));
  const unreadFiles = Object.keys(unread).sort();
  if (unreadFiles.length) lines.push(`${tag} FAIL — ${unreadFiles.length} file(s) load ${SCRIPT_REL} in a form this check does not read (only ES module imports, re-exports and import() are read; CommonJS forms are not): load it with \`import\`:`, ...unreadFiles.map((f) => `  - ${f} (line ${unread[f].join(", ")})`));
  const ok = guard.ok && unlisted.length === 0 && stale.length === 0 && unreadFiles.length === 0;
  if (ok) lines.push(`${tag} OK — ${readers.length} reader(s), all listed, none stale, the list does not grow.`);
  return { ok, lines, readers, unread };
}

/** A path as a glob that matches only itself (vitest --exclude takes globs). */
export const literalGlob = (rel) => rel.replace(/[\\[\]{}()*?!+@]/g, "\\$&");

/** Per-file verdicts of a vitest JSON report: `Map<relPath, "passed" | "failed">`. */
export function fileStatuses(report, root) {
  const out = new Map();
  const real = existsSync(root) ? realpathSync(root) : root;
  for (const r of report?.testResults ?? []) {
    const name = String(r.name);
    const rel = relative(name.startsWith(real + sep) ? real : root, name).split(sep).join("/");
    out.set(rel, fileStatus(r));
  }
  return out;
}

/**
 * One report row as "passed", "failed" or "skipped" (no test ran: see A FULLY
 * SKIPPED FILE DID NOT PASS). A row without an `assertionResults` array is
 * read as one where no test ran.
 */
export function fileStatus(row) {
  const tests = Array.isArray(row?.assertionResults) ? row.assertionResults : [];
  if (row?.status !== "passed" || tests.some((t) => t?.status === "failed")) return "failed";
  return tests.some((t) => t?.status === "passed") ? "passed" : "skipped";
}

/** Pass 1 verdict: the files that did not pass are the ones to add (or fix). */
export function judgeFirstPass(statuses) {
  return [...statuses].filter(([, s]) => s !== "passed").map(([f]) => f).sort();
}

/** Pass 2 verdict: listed files that passed (remove) and listed files that did not run (not in the root suite). */
export function judgeSecondPass(listed, statuses) {
  const passed = [];
  const notRun = [];
  for (const f of listed) {
    if (!statuses.has(f)) notRun.push(f);
    else if (statuses.get(f) === "passed") passed.push(f);
  }
  return { passed: passed.sort(), notRun: notRun.sort() };
}

/** The suite's script (in its folder's package.json) as argv after `pnpm exec`; a bare `vitest` becomes `vitest run`; refuses any other script. */
export function testArgv(root, suite = suiteOf()) {
  const pkg = join(suite.dir, "package.json");
  const script = JSON.parse(readFileSync(join(root, pkg), "utf8"))?.scripts?.[suite.script];
  const argv = typeof script === "string" ? script.trim().split(/\s+/) : [];
  if (argv.length === 1 && argv[0] === "vitest") argv.push("run"); // a bare `vitest` watches on a terminal: run it once
  if (argv[0] !== "vitest" || argv[1] !== "run" || /[;&|<>$`]/.test(script)) {
    throw new Error(`${pkg} "${suite.script}" is not a plain \`vitest run ...\` command (${JSON.stringify(script)})`);
  }
  return argv;
}

/** The suite's whole command after `pnpm exec`: its script, then its `args`. */
export function suiteArgv(root, suite = suiteOf()) {
  if (suite.argv) return [...suite.argv];
  return [...testArgv(root, suite), ...(suite.args ?? [])];
}

function vitest(cwd, argv, out, extraEnv = {}) {
  const r = spawnSync("pnpm", ["exec", ...argv, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`], { cwd, stdio: "inherit", env: { ...suiteEnv(), ...extraEnv } });
  let report = null;
  try {
    report = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    // no report: vitest died before writing it
  }
  return { status: r.status, report };
}

const snippet = (files, issue = DEFAULT_ISSUE) => files.map((f) => `    ${JSON.stringify(f)}: ${JSON.stringify(issue)},`);

/** A `--shard` value `<i>/<n>` as `{ index, count }`; throws on anything else. */
export function parseShard(value) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(value));
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`--shard takes <i>/<n> with 1 <= i <= n, not ${JSON.stringify(value)}`);
  return { index: Number(m[1]), count: Number(m[2]) };
}

/** --run: both passes (one shard of pass 1 when `shard` is given; pass 2 then runs in shard 1 only); a group runs each member in turn. */
export function runSuite({ root = REPO_ROOT, env = process.env, suite: name = "root", shard = null } = {}) {
  const suite = suiteOf(name);
  if (suite.group && shard) throw new Error(`--shard is not taken by the suite "${name}"`);
  const check = runCheck({ root, env, suite: name });
  if (!check.ok) return check;
  if (!suite.group) {
    const r = runPasses({ root, suite, files: check.files, shard, proven: check.proven });
    return { ok: r.ok, lines: [...check.lines, ...r.lines] };
  }
  let ok = true;
  const lines = [];
  for (const member of Object.keys(check.members).sort()) {
    for (const [s, files] of memberRuns(root, suite, member, check.members[member])) {
      const r = runPasses({ root, suite: s, files, shard: null, proven: check.proven });
      ok = ok && r.ok;
      lines.push(...r.lines);
    }
  }
  return { ok, lines: [...check.lines, ...lines] };
}

/**
 * The runs of one member of a group: `[[suite, listed files]]`. The job member
 * gives one run per file of the full-tree job, each in its own vitest process
 * as `vitest run <file>` with its step's env, as that job runs it.
 */
export function memberRuns(root, group, member, listed) {
  const one = packageSuite(group, member);
  if (member !== JOB_MEMBER) return [[one, listed]];
  return jobMember(root, one).files.map(({ file, env }) => [
    { ...one, name: `${one.name} ${file}`, tag: `[required-only-${group.name}-suite ${member} ${file}]`, argv: ["vitest", "run", file], env, only: file },
    Object.hasOwn(listed, file) ? { [file]: listed[file] } : {},
  ]);
}

/** Both passes of one suite (one folder) over its listed `files`. */
function runPasses({ root, suite, files, shard, proven = new Set() }) {
  const { tag, list } = suite;
  const listed = Object.keys(files).sort();
  const local = listed.map((f) => suitePath(suite, f));
  const base = suiteArgv(root, suite);
  const cwd = join(root, suite.dir);
  const dir = mkdtempSync(join(tmpdir(), "required-only-"));
  const lines = [];
  let ok = true;

  const part = shard ? ` shard ${shard.index}/${shard.count}` : "";
  const shardArgs = shard ? [`--shard=${shard.index}/${shard.count}`] : [];
  console.log(`${tag} pass 1${part}: \`${base.join(" ")}${shardArgs.length ? ` ${shardArgs[0]}` : ""}\` in ${suite.dir} without the ${listed.length} listed file(s)`);
  // A one-file run whose file is listed has nothing left for pass 1.
  const first = suite.only && listed.includes(suite.only) ? { skipped: true } : vitest(cwd, [...base, ...shardArgs, ...local.flatMap((f) => ["--exclude", literalGlob(f)])], join(dir, "pass1.json"), suite.env);
  if (first.skipped) {
    lines.push(`${tag} pass 1: its one file is listed; nothing else runs.`);
  } else if (!first.report) {
    ok = false;
    lines.push(`${tag} FAIL — pass 1 wrote no report (vitest exit ${first.status}).`);
  } else if (first.status !== 0 || judgeFirstPass(fileStatuses(first.report, root)).length) {
    ok = false;
    const statuses = fileStatuses(first.report, root);
    const failed = [...statuses].filter(([, st]) => st === "failed").map(([f]) => f).sort();
    const skipped = [...statuses].filter(([, st]) => st === "skipped").map(([f]) => f).sort();
    if (first.status !== 0 || failed.length) {
      lines.push(
        `${tag} FAIL — pass 1 (vitest exit ${first.status}): ${failed.length} file(s) fail with only the required extensions present${failed.length ? "" : " (the report names none: read the vitest output above)"}.`,
        `${tag} Fix them, or ADD them to ${list} with the issue that moves the proof into the extension:`,
        ...snippet(failed),
      );
    }
    if (skipped.length) {
      lines.push(
        `${tag} FAIL — pass 1: ${skipped.length} file(s) ran no test with only the required extensions present (every test skipped): they prove nothing here.`,
        `${tag} ADD them to ${list}: with the issue that moves the proof into the extension when the skip is for a missing extension, else with "not run in this job: <reason>":`,
        ...snippet(skipped),
      );
    }
  } else {
    lines.push(`${tag} pass 1${part} OK — ${fileStatuses(first.report, root).size} test file(s) ran and pass with only the required extensions, ${listed.length} listed file(s) excluded.`);
  }

  if (shard && shard.index !== 1) {
    lines.push(`${tag} pass 2 (the ${listed.length} listed file(s) alone) runs in shard 1, not in${part}.`);
  } else if (listed.length) {
    console.log(`${tag} pass 2: the ${listed.length} listed file(s) alone; each must still fail`);
    const second = vitest(cwd, suite.only ? base : [...base, ...local], join(dir, "pass2.json"), suite.env);
    if (!second.report) {
      ok = false;
      lines.push(`${tag} FAIL — pass 2 wrote no report (vitest exit ${second.status}).`);
    } else {
      const statuses = fileStatuses(second.report, root);
      const { passed, notRun } = judgeSecondPass(listed, statuses);
      const unproven = judgeFullySkipped(new Set(listed.filter((f) => proven.has(f))), statuses);
      if (unproven.length) {
        ok = false;
        lines.push(`${tag} FAIL — ${unproven.length} file(s) named in the list's \`fullySkipped\` are not reported fully skipped by pass 2; REMOVE them from \`fullySkipped\` in ${list}:`, ...unproven.map((f) => `  - ${f} (${statuses.get(f)})`));
      }
      if (passed.length) {
        ok = false;
        lines.push(`${tag} FAIL — ${passed.length} listed file(s) PASS without the optional extensions; REMOVE them from ${list}:`, ...passed.map((f) => `  - ${f}`));
      }
      if (notRun.length) {
        ok = false;
        lines.push(`${tag} FAIL — ${notRun.length} listed file(s) are not in the suite (not run); REMOVE them from ${list}:`, ...notRun.map((f) => `  - ${f}`));
      }
      if (!passed.length && !notRun.length && !unproven.length) lines.push(`${tag} pass 2 OK — every listed file still fails without the optional extensions.`);
    }
  }
  return { ok, lines };
}

/** The optional extensions: every package the two locks pin that `cinatra.extensions` does not declare. */
export function optionalPackages(root) {
  const declared = new Set(
    (JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.cinatra?.extensions ?? []).map((e) => {
      const t = String(e).trim();
      const at = t.lastIndexOf("@");
      return at <= 0 ? t : t.slice(0, at);
    }),
  );
  if (declared.size === 0) throw new Error("cinatra.extensions is empty or absent");
  const all = new Set();
  for (const lock of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    for (const r of JSON.parse(readFileSync(join(root, lock), "utf8"))?.packages ?? []) if (r?.packageName) all.add(r.packageName);
  }
  return [...all].filter((n) => !declared.has(n)).sort();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * True when a test file LOADS or READS an optional extension: a module
 * specifier (import / export from / import() / require() / require.resolve /
 * vi.importActual / vi.importMock) that is an optional package or a subpath of
 * it, or any string that STARTS with a relative `extensions/<scope>/<name>` or
 * `node_modules/@<scope>/<name>` path of one (`./` and `../` steps allowed: the
 * form a read through join(process.cwd(), ...) or path.resolve(__dirname, ...)
 * takes). Not counted: a type-only import (erased), vi.mock (a factory stands
 * in for the module), an absolute or URL path (a made-up path of a mocked file
 * system or an error message), and a package name used as a label.
 * Strings are read with the TypeScript parser, as core-pack-pin-gate.mjs does.
 */
export async function loadsOptional(rel, text, optional) {
  const { default: ts } = await import("typescript");
  const { stringsOfScript } = await import("../audit/core-pack-pin-gate.mjs");
  const lower = optional.map((n) => n.toLowerCase());
  const pathRe = lower.map((n) => {
    const [scope, short] = n.slice(1).split("/");
    return new RegExp(`^(?:\\.{1,2}[/\\\\])*(?:extensions[/\\\\]${esc(scope)}|node_modules[/\\\\]@${esc(scope)})[/\\\\]${esc(short)}(?![a-z0-9_-]|\\.[a-z0-9_-])`, "i");
  });
  const isOptionalSpecifier = (s) => {
    const t = s.toLowerCase();
    return lower.some((n) => t === n || t.startsWith(`${n}/`)) || pathRe.some((re) => re.test(s));
  };
  for (const s of stringsOfScript(rel, text)) if (pathRe.some((re) => re.test(s))) return true;
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
  let hit = false;
  const lit = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && isOptionalSpecifier(n.text);
  const loader = (call) => {
    const e = call.expression;
    if (e.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(e)) return e.text === "require";
    if (ts.isPropertyAccessExpression(e)) {
      const head = e.expression;
      if (ts.isIdentifier(head) && head.text === "require") return true; // require.resolve
      return ts.isIdentifier(head) && (head.text === "vi" || head.text === "vitest") && /^import(?:Actual|Mock)$/.test(e.name.text);
    }
    return false;
  };
  const visit = (node) => {
    if (hit) return;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && lit(node.moduleSpecifier)) hit = true;
    else if (ts.isCallExpression(node) && loader(node) && lit(node.arguments[0])) hit = true;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hit;
}

/** --derive: the candidate list document. `files` are the suite's test files (repo-relative). */
export async function derive({ root = REPO_ROOT, files } = {}) {
  const optional = optionalPackages(root);
  const out = {};
  for (const rel of files) {
    let loads;
    try {
      loads = await loadsOptional(rel, readFileSync(join(root, rel), "utf8"), optional);
    } catch {
      loads = true; // a file that cannot be read is listed: the CI run decides
    }
    if (loads) out[rel] = DEFAULT_ISSUE;
  }
  const sorted = Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
  return { note: NOTE, files: sorted };
}

function suiteFiles(root, suite) {
  const out = join(mkdtempSync(join(tmpdir(), "required-only-")), "files.json");
  const r = spawnSync("pnpm", ["exec", ...suiteArgv(root, suite), "--filesOnly", `--json=${out}`].map((a) => (a === "run" ? "list" : a)), { cwd: join(root, suite.dir), stdio: "ignore" });
  if (r.status !== 0) throw new Error(`vitest list exited ${r.status}`);
  return JSON.parse(readFileSync(out, "utf8")).map((x) => relative(root, x.file).split(sep).join("/"));
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const opt = (flag) => {
    const at = rest.indexOf(flag);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const name = opt("--suite") ?? "root";
  const shardValue = opt("--shard");
  const shard = shardValue === undefined ? null : parseShard(shardValue);
  const given = ["--suite", "--shard"].filter((f) => rest.includes(f)).length * 2;
  if (rest.length !== given || (shard && mode !== "--run")) throw new Error("usage: --check | --run [--shard <i>/<n>] | --derive [--suite <name>]");
  const suite = suiteOf(name);
  if (mode === "--derive") {
    if (suite.group) throw new Error(`--derive takes a suite with one folder, not "${name}"`);
    console.log(JSON.stringify(await derive({ files: suiteFiles(REPO_ROOT, suite) }), null, 2));
    return 0;
  }
  const result = mode === "--check" ? runCheck({ suite: name }) : mode === "--run" ? runSuite({ suite: name, shard }) : null;
  if (!result) {
    console.error(`${suite.tag} usage: --check | --run [--shard <i>/<n>] | --derive [--suite <name>]`);
    return 2;
  }
  for (const line of result.lines) (result.ok ? console.log : console.error)(line);
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`[required-only-suite] ${e?.message ?? e}`);
      process.exit(2);
    },
  );
}

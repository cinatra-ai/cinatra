import path from "node:path";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { defaultRepoSyncDeps, normalizeRepositoryRemote, syncOneRepo } from "./dev-repo-sync.mjs";

// ---------------------------------------------------------------------------
// `cinatra setup` dev-extension clone bootstrap.
//
// Dev consumes each extension from a git checkout under
// `extensions/<scope>/<name>/` (git-ignored after the cutover). This module
// clones-or-fast-forwards each entry of `package.json` `cinatra.devExtensions`
// (the `cinatra.devExtensions` map, placed under the `cinatra` key for
// consistency with `devApps`/`extensions`) into its slot.
//
// It REUSES the proven five-state tree-safety model from
// `dev-repo-sync.mjs` (`syncOneRepo`): absent/empty → clone; clean
// + correct origin/branch → fetch + ff-only (force: hard reset); dirty → skip
// unless force; wrong origin/branch → hard fail even with force; non-empty
// non-git → hard fail.
//
// `--pinned` (CI; cinatra#141) swaps tip-tracking for detached checkouts at
// the shas committed in the two lock files (see `loadDevExtensionPins`), so a
// companion-repo merge can never change what a host CI run validates. Local
// `cinatra setup` keeps tip-tracking — devs want tips.
//
// `syncCinatraDevExtensions` returns `{ skipped: true, reason: "no-config" }` on
// an empty map, or `{ results: [...] }` with one entry per selected extension
// (`{ pkgName, action, kind, dest }`). A caller that materializes new checkouts
// (a fresh clone or a `--force` reset) MUST re-run `pnpm install` afterward so the
// newly-present extension packages are linked into the pnpm workspace — pnpm only
// creates an extension's per-extension `node_modules` (and links its transitive
// deps) when the package exists on disk at install time, so a package cloned in
// AFTER the initial install stays unlinked until the next install. See
// `installAfterExtensionSync` in index.mjs (the `setup dev` / `setup clone` flows).
// ---------------------------------------------------------------------------

// The kinds an extension may declare. The same list as `EXTENSION_KINDS` in
// packages/extensions/src/canonical-types.ts, which this plain-node package
// cannot import (TypeScript source, and no dependency edge to that package).
const EXTENSION_KINDS = ["agent", "connector", "artifact", "skill", "workflow"];

// An extension's kind is the one its config entry, its lock entry or its
// manifest (`cinatra.kind`) declares, never the ending of its package name
// (cinatra#5466). A declared kind outside EXTENSION_KINDS, or a manifest that
// declares none, fails with the package and the place named.
function checkedKind(pkgName, kind, where) {
  if (typeof kind === "string" && EXTENSION_KINDS.includes(kind)) return kind;
  const found = kind === undefined ? "declares no kind" : `declares the unknown kind ${JSON.stringify(kind)}`;
  throw new Error(
    `[cinatra dev-extensions] "${pkgName}": ${where} ${found}; expected one of ${EXTENSION_KINDS.join(", ")}. ` +
      `The kind is never read from the package name.`,
  );
}

/** The kind a `cinatra.devExtensions` entry or its lock entry declares, or
 * undefined when neither declares one. An entry naming a `skillFolder` is a
 * skill: its manifest is derived with kind skill (prod-extension-acquisition). */
function declaredKindOf(pkgName, spec, pin) {
  if (spec.kind !== undefined) return checkedKind(pkgName, spec.kind, "its cinatra.devExtensions entry");
  if (pin?.kind !== undefined) return checkedKind(pkgName, pin.kind, `its ${pin.source} entry`);
  if (spec.skillFolder !== undefined) return "skill";
  return undefined;
}

/** The kind the checkout's manifest declares (`cinatra.kind` of `<dir>/package.json`). */
function manifestKindOf(pkgName, dir, readFile = readFileSync) {
  const manifestPath = path.join(dir, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(readFile(manifestPath, "utf8"));
  } catch (err) {
    const why = err?.code === "ENOENT" ? "has no checkout with a package.json there yet" : `is unreadable (${err.message})`;
    throw new Error(
      `[cinatra dev-extensions] "${pkgName}": its kind is read from ${manifestPath}, which ${why}. ` +
        `The kind is never read from the package name.`,
    );
  }
  return checkedKind(pkgName, pkg?.cinatra?.kind, `the cinatra.kind of ${manifestPath}`);
}

// A real scoped npm name: @scope/name with conservative segment chars — NO "/"
// inside the name segment, no "..", no leading dot. Blocks path-traversal config
// keys like `@cinatra-ai/../../outside` from escaping the extensions tree.
const SAFE_SCOPED_PKG_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

/** Throw unless `dest` resolves to a path strictly INSIDE `rootDir`. */
function assertContainedIn(rootDir, dest, pkgName, label) {
  const rel = path.relative(path.resolve(rootDir), dest);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `[cinatra dev-extensions] refusing a destination outside ${label}: "${pkgName}" → "${dest}".`,
    );
  }
  return dest;
}

/** `@scope/name` → `<targetRoot>/extensions/<scope>/<name>` (or spec.path).
 * Hardened: an explicit `spec.path` may live anywhere UNDER the repo/worktree
 * root but never escape it (blocks absolute paths + `../` traversal); a derived
 * path requires a valid scoped package name + is contained to `extensions/`. */
export function destDirForExtension(pkgName, spec, targetRoot) {
  if (spec?.path) {
    const dest = path.resolve(targetRoot, spec.path);
    return assertContainedIn(targetRoot, dest, pkgName, "the repo root");
  }
  if (!SAFE_SCOPED_PKG_RE.test(String(pkgName))) {
    throw new Error(
      `[cinatra dev-extensions] invalid extension package name "${pkgName}" — expected @scope/name ` +
        `(lowercase; no "/" in the name segment, no "..").`,
    );
  }
  const m = String(pkgName).match(/^@([^/]+)\/(.+)$/);
  const dest = path.resolve(targetRoot, "extensions", m[1], m[2]);
  return assertContainedIn(path.join(targetRoot, "extensions"), dest, pkgName, "extensions/");
}

/**
 * Shallow pinned mode only (cinatra#4484, CI only): before any checkout is
 * synced, remove every entry under `extRoot` that is not a declared checkout
 * or a scope directory holding one — undeclared directories, files, symlinks
 * (a symlinked scope directory or checkout too) and dot entries. In CI the
 * tree under extensions/ may come from the actions/cache entry, and no git
 * command may ever run inside an undeclared restored directory (the stale
 * checkout prune of scripts/ci/sync-dev-extensions.mjs runs `git status` in
 * each one). Nothing here runs git or follows a link. Returns the removed
 * paths, relative to `extRoot`.
 */
export function pruneToDeclaredCheckouts({ extRoot, declaredDests, log = () => {} }) {
  const removed = [];
  const isRealDir = (p) => {
    try {
      return lstatSync(p).isDirectory();
    } catch (err) {
      // Only an absent path is absent; any other read error fails the sync.
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };
  const remove = (p) => {
    rmSync(p, { recursive: true, force: true });
    const rel = path.relative(extRoot, p) || ".";
    removed.push(rel);
    // The name comes from the restored tree: logged escaped, so a newline in
    // it can never start a log line (or a workflow command) of its own.
    log(`  extensions/ entry ${JSON.stringify(rel)}: removed — not a declared checkout (a --shallow sync keeps only the declared checkouts).`);
  };
  const root = isRealDir(extRoot);
  if (root === null) return removed;
  if (root === false) {
    remove(extRoot);
    return removed;
  }
  const declared = new Set([...declaredDests].map((d) => path.resolve(d)));
  const scopes = new Set([...declared].filter((d) => path.dirname(path.dirname(d)) === path.resolve(extRoot)).map((d) => path.dirname(d)));
  for (const scope of readdirSync(extRoot)) {
    const scopeDir = path.resolve(extRoot, scope);
    if (!scopes.has(scopeDir) || isRealDir(scopeDir) !== true) {
      remove(scopeDir);
      continue;
    }
    for (const name of readdirSync(scopeDir)) {
      const dest = path.join(scopeDir, name);
      if (!declared.has(dest) || isRealDir(dest) !== true) remove(dest);
    }
  }
  return removed;
}

export function readDevExtensionsConfig(repoRoot, readFile = readFileSync) {
  try {
    const pkg = JSON.parse(readFile(path.join(repoRoot, "package.json"), "utf8"));
    // The dev-extension clone set lives under `cinatra.devExtensions`
    // (consistent with `cinatra.devApps`).
    const cfg = pkg?.cinatra?.devExtensions;
    return cfg && typeof cfg === "object" ? cfg : null;
  } catch {
    return null;
  }
}

const shortName = (pkgName) => String(pkgName).replace(/^@[^/]+\//, "");

// ---------------------------------------------------------------------------
// Pinned mode (cinatra#141): CI checks out every dev extension DETACHED at a
// committed lock sha instead of tracking branch tips, so a companion-repo
// merge can never change what a host CI run validates.
//
// The pin set is PARTITIONED across two committed locks, with no overlap:
//   - cinatra-required-extensions.lock.json — the prod bootable set (also the
//     image build's acquisition source; it stays the SINGLE authority for
//     those packages — never duplicated into the dev lock);
//   - cinatra-dev-extensions.lock.json — every OTHER cinatra.devExtensions
//     entry (regenerated by scripts/extensions/update-dev-extension-lock.mjs).
// ---------------------------------------------------------------------------

// Kept in lockstep with prod-extension-acquisition.mjs `LOCK_FILENAME` (not
// imported from there: that module imports `destDirForExtension` from THIS
// one, and the consistency test asserts the strings stay equal).
export const REQUIRED_EXTENSIONS_LOCK_FILENAME = "cinatra-required-extensions.lock.json";
export const DEV_EXTENSIONS_LOCK_FILENAME = "cinatra-dev-extensions.lock.json";

const PIN_SHA_RE = /^[0-9a-f]{40}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readPinLock(repoRoot, filename, readFile, { allowEmpty = false } = {}) {
  let raw;
  try {
    raw = readFile(path.join(repoRoot, filename), "utf8");
  } catch {
    throw new Error(
      `[cinatra dev-extensions] pinned sync requires the committed ${filename}, which could not be read. ` +
        `Regenerate it (scripts/extensions/update-${filename.includes("-dev-") ? "dev" : "required"}-extension-lock.mjs) and commit it.`,
    );
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new Error(`[cinatra dev-extensions] ${filename} is not valid JSON: ${err.message}`);
  }
  const packages = Array.isArray(doc?.packages) ? doc.packages : null;
  if (!packages || (packages.length === 0 && !allowEmpty)) {
    throw new Error(`[cinatra dev-extensions] ${filename} has no "packages" entries — refusing pinned sync.`);
  }
  const seen = new Set();
  for (const [i, p] of packages.entries()) {
    const tag = `${filename} packages[${i}]`;
    if (!p || typeof p !== "object" || typeof p.packageName !== "string") {
      throw new Error(`[cinatra dev-extensions] ${tag}: not an object with a packageName.`);
    }
    if (typeof p.resolvedSha !== "string" || !PIN_SHA_RE.test(p.resolvedSha)) {
      throw new Error(`[cinatra dev-extensions] ${tag} (${p.packageName}): resolvedSha must be a 40-hex lowercase commit sha.`);
    }
    if (typeof p.repo !== "string" || !REPO_SLUG_RE.test(p.repo) || p.repo.includes("..")) {
      throw new Error(`[cinatra dev-extensions] ${tag} (${p.packageName}): repo must be an "owner/name" GitHub slug.`);
    }
    // Duplicates WITHIN one lock would make the later merge order-dependent
    // (last entry silently wins) — refuse them here, fail-closed.
    if (seen.has(p.packageName)) {
      throw new Error(`[cinatra dev-extensions] ${tag}: duplicate pin for "${p.packageName}" in ${filename}.`);
    }
    seen.add(p.packageName);
  }
  return packages;
}

const configUrlOf = (spec) => (spec && typeof spec === "object" ? spec.url : String(spec));

/**
 * Build the fail-closed pkgName -> { sha, repo, source } pin map for pinned
 * sync. Throws (never degrades to tip-tracking) when:
 *   - either lock is missing/malformed;
 *   - a package is pinned in BOTH locks (two authorities = divergence risk);
 *   - a dev-lock entry is not in `cinatra.devExtensions` (stale pin);
 *   - a config entry has no pin in either lock (unpinnable universe);
 *   - a lock `repo` slug contradicts the COMMITTED config URL (a
 *     CINATRA_*_REPO_URL env override is deliberately NOT consulted here — an
 *     override is only an alternate remote that must still serve the pin).
 */
export function loadDevExtensionPins(repoRoot, readFile = readFileSync) {
  const config = readDevExtensionsConfig(repoRoot, readFile);
  if (!config || Object.keys(config).length === 0) {
    throw new Error("[cinatra dev-extensions] pinned sync requires a non-empty `cinatra.devExtensions` config.");
  }
  const required = readPinLock(repoRoot, REQUIRED_EXTENSIONS_LOCK_FILENAME, readFile);
  // An empty dev lock is legal IFF the required lock covers the whole
  // universe (the per-entry completeness check below still enforces that).
  const dev = readPinLock(repoRoot, DEV_EXTENSIONS_LOCK_FILENAME, readFile, { allowEmpty: true });

  const pins = new Map();
  for (const p of required) {
    pins.set(p.packageName, { sha: p.resolvedSha, repo: p.repo, source: REQUIRED_EXTENSIONS_LOCK_FILENAME, kind: p.kind });
  }
  for (const p of dev) {
    if (pins.has(p.packageName)) {
      throw new Error(
        `[cinatra dev-extensions] "${p.packageName}" is pinned in BOTH locks — the required lock is the sole ` +
          `authority for its packages; remove the duplicate from ${DEV_EXTENSIONS_LOCK_FILENAME} ` +
          `(regenerate it via scripts/extensions/update-dev-extension-lock.mjs).`,
      );
    }
    if (!(p.packageName in config)) {
      throw new Error(
        `[cinatra dev-extensions] ${DEV_EXTENSIONS_LOCK_FILENAME} pins "${p.packageName}", which is not a ` +
          `cinatra.devExtensions entry — stale pin; regenerate the dev lock.`,
      );
    }
    pins.set(p.packageName, { sha: p.resolvedSha, repo: p.repo, source: DEV_EXTENSIONS_LOCK_FILENAME, kind: p.kind });
  }

  for (const [pkgName, spec] of Object.entries(config)) {
    const pin = pins.get(pkgName);
    if (!pin) {
      throw new Error(
        `[cinatra dev-extensions] "${pkgName}" has no pin in ${REQUIRED_EXTENSIONS_LOCK_FILENAME} or ` +
          `${DEV_EXTENSIONS_LOCK_FILENAME} — pinned sync is fail-closed. Regenerate the dev lock ` +
          `(scripts/extensions/update-dev-extension-lock.mjs) and commit it.`,
      );
    }
    // Repo-slug cross-check against the COMMITTED config URL. Local remotes
    // (file:// / absolute path — test fixtures) normalize to null and skip it.
    const want = normalizeRepositoryRemote(configUrlOf(spec));
    if (want !== null && pin.repo.toLowerCase() !== want) {
      throw new Error(
        `[cinatra dev-extensions] "${pkgName}": lock pins repo "${pin.repo}" but the committed config URL ` +
          `resolves to "${want}" — retargeted repo without a re-pin; regenerate the lock entry.`,
      );
    }
  }
  return pins;
}

export function parseDevExtensionFlags(argv = []) {
  const val = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
  };
  const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
  const jobs = parseInt(val("--jobs") ?? "1", 10);
  return {
    select: list(val("--select")),
    kinds: list(val("--kind")),
    exclude: list(val("--exclude")),
    jobs: Number.isFinite(jobs) && jobs > 0 ? jobs : 1,
    force: argv.includes("--force"),
    // CI mode (cinatra#141): detached checkouts at the committed lock shas
    // instead of branch tips. Mutually exclusive with --force by design — the
    // pinned path has no stash/reset semantics.
    pinned: argv.includes("--pinned"),
    // CI only, with --pinned (cinatra#4484): every checkout is made new at
    // depth 1 from its pin; an existing one (in CI, restored from the
    // actions/cache entry) is moved aside and read only as a source of objects.
    shallow: argv.includes("--shallow"),
  };
}

/**
 * Apply `--select` / `--exclude` (match full or short name), then `--kind`.
 * An entry's `kind` is the one its config entry or lock entry (`pins`)
 * declares, else undefined until the sync reads its manifest. `--kind` decides
 * before the sync, so an entry that declares no kind is read from the manifest
 * of its existing checkout under `targetRoot`; with no checkout there is no
 * manifest to read, and the selection fails with the package named.
 */
export function selectEntries(config, flags, { targetRoot, pins, readFile = readFileSync } = {}) {
  const entries = Object.entries(config).map(([pkgName, spec]) => {
    const normalized = spec && typeof spec === "object" ? spec : { url: String(spec) };
    return { pkgName, spec: normalized, kind: declaredKindOf(pkgName, normalized, pins?.get(pkgName)) };
  });
  const matches = (set, e) => set.includes(e.pkgName) || set.includes(shortName(e.pkgName));
  return entries.filter((e) => {
    if (flags.select.length && !matches(flags.select, e)) return false;
    if (flags.exclude.length && matches(flags.exclude, e)) return false;
    if (flags.kinds.length) {
      let kind = e.kind;
      if (kind === undefined) {
        if (!targetRoot) {
          throw new Error(
            `[cinatra dev-extensions] --kind: "${e.pkgName}" declares no kind in its cinatra.devExtensions or lock entry, ` +
              `and no checkout root was given to read its manifest from.`,
          );
        }
        kind = manifestKindOf(e.pkgName, destDirForExtension(e.pkgName, e.spec, targetRoot), readFile);
      }
      if (!flags.kinds.includes(kind)) return false;
    }
    return true;
  });
}

/** "@cinatra-ai/foo-agent" → "CINATRA_FOO_AGENT_REPO_URL" */
export function extensionEnvOverrideVarFor(pkgName) {
  return `CINATRA_${shortName(pkgName).replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}_REPO_URL`;
}

/**
 * Clone-or-pull every selected `cinatra.devExtensions` entry into its
 * `extensions/<scope>/<name>` slot under `targetRoot`. Sequential (the clone
 * correctness is the point; `--jobs` is parsed + reserved for a later perf pass,
 * since the underlying git is synchronous and the dev config is empty today).
 */
export async function syncCinatraDevExtensions({
  repoRoot,
  targetRoot,
  argv = [],
  env = process.env,
  log = console.log,
  deps,
} = {}) {
  const config = readDevExtensionsConfig(repoRoot, deps?.readFile);
  if (!config || Object.keys(config).length === 0) {
    return { skipped: true, reason: "no-config" };
  }
  const flags = parseDevExtensionFlags(argv);
  if (flags.pinned && flags.force) {
    throw new Error(
      "[cinatra dev-extensions] --pinned and --force are mutually exclusive — pinned sync never stashes or resets local work.",
    );
  }
  if (flags.shallow && !flags.pinned) {
    throw new Error("[cinatra dev-extensions] --shallow requires --pinned — only a pinned commit is fetched at depth 1.");
  }
  // The shallow road replaces every existing checkout, local edits included:
  // CI only (GitHub Actions sets CI=true).
  if (flags.shallow && env.CI !== "true") {
    throw new Error(
      "[cinatra dev-extensions] --shallow runs in CI only (CI=true): it replaces every existing checkout, local edits included.",
    );
  }
  // The shallow road keeps every declared checkout it finds (in CI, restored
  // from the actions/cache entry), so it must rebuild every one of them: a
  // filter would keep an unselected restored checkout unverified, and an empty
  // selection would return before the prune.
  if (flags.shallow && (flags.select.length > 0 || flags.kinds.length > 0 || flags.exclude.length > 0)) {
    throw new Error(
      "[cinatra dev-extensions] --shallow rebuilds every declared checkout: --select, --kind and --exclude are refused.",
    );
  }
  // Fail-closed BEFORE any git work: every config entry must be pinnable, or
  // pinned sync refuses outright (a partially-pinned universe would mix
  // committed state with floating tips).
  const pins = flags.pinned ? loadDevExtensionPins(repoRoot, deps?.readFile) : null;
  // Non-pinned (tip-tracking) mode still resolves the committed lock pins
  // BEST-EFFORT (cinatra#1136): a companion left DETACHED by a pinned
  // `make setup` is the committed-lock state, and when a `git pull` moved the
  // lock, the reconcile (`cinatra instance refresh` / `instance setup dev`)
  // must move that checkout to the CURRENT pin — leaving it at the old sha
  // 500s every server-rendered page against the committed generated import
  // maps. Tip-tracking branch checkouts are untouched (syncOneRepo consults
  // `lockSha` only for detached checkouts); a missing/invalid lock degrades to
  // the previous leave-as-is behavior — only explicit --pinned is fail-closed.
  let detachedRepinPins = null;
  if (!flags.pinned) {
    try {
      detachedRepinPins = loadDevExtensionPins(repoRoot, deps?.readFile);
    } catch {
      detachedRepinPins = null;
    }
  }
  const readFile = deps?.readFile ?? readFileSync;
  const selected = selectEntries(config, flags, { targetRoot, pins: pins ?? detachedRepinPins, readFile });
  if (selected.length === 0) {
    log("- Dev extensions: nothing matched the --select/--kind/--exclude filters.");
    return { results: [] };
  }
  // Merge over defaults so a caller can inject ONE dep (e.g. `readFile` for
  // config, or a fake `git` in tests) without having to supply the whole git-op
  // surface (`exists`/`git`/`mkdirp`/`readdir`) that `syncOneRepo` needs.
  const realDeps = deps ? { ...defaultRepoSyncDeps(), ...deps } : defaultRepoSyncDeps();
  if (flags.shallow) {
    // Every declared entry keeps its checkout; with no filter (refused above)
    // every one of them is selected and rebuilt below.
    const declaredDests = Object.entries(config).map(([pkgName, spec]) => destDirForExtension(pkgName, spec, targetRoot));
    const prune = deps?.pruneToDeclaredCheckouts ?? pruneToDeclaredCheckouts;
    prune({ extRoot: path.join(targetRoot, "extensions"), declaredDests, log });
  }
  const results = [];
  log(
    `- Dev extensions (${selected.length} selected${flags.pinned ? ", pinned to the committed lock shas" : ""}${flags.jobs > 1 ? `, --jobs ${flags.jobs} reserved` : ""}):`,
  );
  for (const { pkgName, spec, kind } of selected) {
    const dest = destDirForExtension(pkgName, spec, targetRoot);
    if (spec.skillFolder !== undefined) {
      // A pinned skill folder (cinatra#5320) has no repository of its own to
      // clone: it is acquired from its required-lock entry by the production
      // acquisition's own per-entry road, in every mode. Imported lazily: that
      // module imports `destDirForExtension` from this one.
      const { acquireDevSkillFolderEntry } = await import("./prod-extension-acquisition.mjs");
      const r = await acquireDevSkillFolderEntry({ repoRoot, targetRoot, pkgName, spec, dest, fetchImpl: deps?.fetchImpl, log });
      results.push({ ...r, kind: "skill", dest });
      continue;
    }
    const url = env[extensionEnvOverrideVarFor(pkgName)] || spec.url;
    const branch = spec.branch || "main";
    const r = syncOneRepo({
      pkgName,
      url,
      branch,
      // An env-override remote (fork/mirror) must still SERVE the pinned sha;
      // it never unpins (loadDevExtensionPins validated the lock against the
      // committed config URL, not the override).
      sha: pins ? pins.get(pkgName).sha : undefined,
      lockSha: detachedRepinPins?.get(pkgName)?.sha,
      shallow: flags.shallow,
      dest,
      force: flags.force,
      deps: realDeps,
      log,
      forceFlagHint: "--force",
      stashLabel: "cinatra setup --force (devExtensions)",
    });
    // A kind no entry declares is read from the checkout the sync just made.
    results.push({ ...r, kind: kind ?? manifestKindOf(pkgName, dest, readFile), dest });
  }
  return { results };
}

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path, { join } from "node:path";

import { ScannerError } from "../../../packages/extensions/check/src/conformance-rules.mjs";

// Fail-closed guard for the cloned-back extension source.
//
// The extension SOURCE tree is not committed to this
// tree — it is cloned back from the companion repos (cinatra-ai/<slug>)
// before build/gate jobs run (CI: the `clone-extensions` composite action /
// `scripts/ci/sync-dev-extensions.mjs`; dev: `cinatra setup dev`). An IoC /
// inventory gate that scans an ABSENT or UNDER-POPULATED `extensions/` tree
// would derive an empty banned-set and pass VACUOUSLY — a silent protection
// regression. This asserts the tree carries at least as many extension packages
// as `cinatra.devExtensions` declares, so a job that forgot the clone-back step
// fails LOUDLY instead of greenwashing.
//
// Floor = the declared `cinatra.devExtensions` count (not a bare "0 extensions"
// check): a job that cloned back only SOME of the declared extensions still
// fails loudly, which a "found 0" check would miss.
export function assertExtensionsPresent(repoRoot, gateName) {
  let expected = 0;
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    expected = Object.keys(pkg.cinatra?.devExtensions || {}).length;
  } catch {
    return; // no/unreadable package.json — not our concern here
  }
  if (expected === 0) return; // pre-cutover / unconfigured — nothing to assert

  const extRoot = path.join(repoRoot, "extensions");
  let found = 0;
  if (existsSync(extRoot)) {
    for (const scope of readdirSync(extRoot)) {
      const scopeDir = path.join(extRoot, scope);
      try {
        if (!statSync(scopeDir).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const slug of readdirSync(scopeDir)) {
        if (existsSync(path.join(scopeDir, slug, "package.json"))) found++;
      }
    }
  }

  if (found < expected) {
    console.error(
      `[${gateName}] FAIL-CLOSED: found ${found} extension package(s) under extensions/, but ` +
        `cinatra.devExtensions declares ${expected}. The extension source must be cloned back before ` +
        `this gate runs (CI: the clone-extensions action / scripts/ci/sync-dev-extensions.mjs; ` +
        `dev: cinatra setup dev). Refusing to run vacuously.`,
    );
    process.exit(1);
  }
}

// The pinned packs, read from their pinned commits. The universe is every package
// of both extension locks plus every key of `cinatra.devExtensions`; the commit is
// the lock's `resolvedSha`; the checkout is `extensions/<scope>/<name>`, a git
// repository of its own. Only git objects are read, never the working tree or the
// index. What cannot be found, read or verified is a ScannerError, never a pass.

export const LOCK_FILES = ["cinatra-dev-extensions.lock.json", "cinatra-required-extensions.lock.json"];

const SAFE_SCOPED_PKG_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BLOB_MODES = new Set(["100644", "100755"]);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const attempt = (fn, onError) => {
  try {
    return fn();
  } catch (e) {
    return onError(e);
  }
};
const fail = (what) => (e) => {
  throw new ScannerError(`${what}: ${e?.code ?? e?.message ?? e}`);
};

const readJson = (path, label) => {
  const text = attempt(() => readFileSync(path, "utf8"), fail(`cannot read ${label}`));
  return attempt(() => JSON.parse(text), fail(`${label} is not JSON`));
};

/**
 * The pinned packs, sorted by name: `{ name, sha }` for every entry of both
 * locks and every key of `cinatra.devExtensions`. The commit is the lock's
 * `resolvedSha`; a name without one, or with two different ones, is a scanner
 * error.
 */
export function pinnedPacks(root) {
  const shas = new Map();
  const checkName = (n, where) => {
    if (typeof n !== "string" || !SAFE_SCOPED_PKG_RE.test(n)) throw new ScannerError(`${where} names an invalid package ${JSON.stringify(n)}`);
  };
  for (const f of LOCK_FILES) {
    const lock = readJson(join(root, f), f);
    if (!Array.isArray(lock?.packages)) throw new ScannerError(`${f} carries no packages array`);
    for (const p of lock.packages) {
      checkName(p?.packageName, f);
      if (typeof p.resolvedSha !== "string" || !SHA_RE.test(p.resolvedSha)) throw new ScannerError(`${f} pins ${p.packageName} to no full commit hash (resolvedSha ${JSON.stringify(p.resolvedSha)})`);
      if (shas.has(p.packageName) && shas.get(p.packageName) !== p.resolvedSha) throw new ScannerError(`${p.packageName} is pinned to two different commits`);
      shas.set(p.packageName, p.resolvedSha);
    }
  }
  const dev = readJson(join(root, "package.json"), "package.json")?.cinatra?.devExtensions;
  if (!isPlainObject(dev)) throw new ScannerError("package.json carries no cinatra.devExtensions object");
  for (const n of Object.keys(dev)) {
    checkName(n, "cinatra.devExtensions");
    if (!shas.has(n)) throw new ScannerError(`cinatra.devExtensions names ${n}, which no lock pins to a commit`);
  }
  if (shas.size === 0) throw new ScannerError("the pinned universe is empty; refusing to pass vacuously");
  return [...shas.keys()].sort().map((name) => ({ name, sha: shas.get(name) }));
}

// Git reads only objects: no GIT_* variable from the caller redirects it, no
// replace ref swaps an object, no lazy fetch completes a partial clone.
const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" };
const gitIn = (dir, args, what, encoding = "utf8") =>
  attempt(
    () => execFileSync("git", ["--no-replace-objects", "-C", dir, ...args], { encoding, env: GIT_ENV, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }),
    (e) => {
      throw new ScannerError(`${what}: ${String(e?.stderr ?? "").trim() || e?.code || e?.message || e}`);
    },
  );

/** Whether anything of `name` is there to be read: its git checkout, also without its manifest on disk, or a folder with a manifest (then `packCheckout` refuses it). */
export function packIsThere(root, name) {
  const dir = join(root, `extensions/${name.slice(1)}`);
  return existsSync(join(dir, ".git")) || existsSync(join(dir, "package.json"));
}

/** The git checkout of `name` (`extensions/<scope>/<name>`), holding `sha` as a commit. */
export function packCheckout(root, name, sha) {
  const rel = `extensions/${name.slice(1)}`;
  const dir = join(root, rel);
  if (!packIsThere(root, name)) throw new ScannerError(`the pinned pack ${name} is not checked out at ${rel}`);
  const notCheckout = `${rel} is not a git checkout of its own (CI materialises each pack with clone-extensions, i.e. \`node scripts/ci/sync-dev-extensions.mjs --pinned --shallow\`: a depth-1 git checkout at the pinned commit)`;
  if (!existsSync(join(dir, ".git"))) throw new ScannerError(notCheckout);
  const top = gitIn(dir, ["rev-parse", "--show-toplevel"], `${rel}: git rev-parse failed`).trim();
  if (attempt(() => realpathSync(top), () => top) !== realpathSync(dir)) throw new ScannerError(notCheckout);
  attempt(
    () => gitIn(dir, ["cat-file", "-e", `${sha}^{commit}`], "git"),
    (e) => {
      const head = attempt(() => gitIn(dir, ["rev-parse", "HEAD"], "git").trim(), () => "no commit");
      throw new ScannerError(`${rel} does not contain the pinned commit ${sha} of ${name}; the checkout is at ${head} (${e.message})`);
    },
  );
  return { dir, rel };
}

/** Every entry of the pinned commit's tree as `{ rel, mode, link }` (mode 120000 a link, 160000 a gitlink: `link`). */
export function packFiles(dir, sha, label) {
  const out = gitIn(dir, ["ls-tree", "-r", "--full-tree", "-z", sha], `git ls-tree of ${sha} failed in ${label}`);
  // `<mode> <type> <object>\t<path>`
  return out.split("\0").filter(Boolean).map((line) => {
    const mode = line.slice(0, line.indexOf(" "));
    return { rel: line.slice(line.indexOf("\t") + 1), mode, link: !BLOB_MODES.has(mode) };
  });
}

/** The text of a regular file of the pinned commit. */
function readPinnedText(dir, sha, entry, label) {
  if (!entry || !BLOB_MODES.has(entry.mode)) throw new ScannerError(`${label} is ${entry ? `not a regular file (mode ${entry.mode})` : "missing"} at the pinned commit ${sha}`);
  return gitIn(dir, ["cat-file", "blob", `${sha}:${entry.rel}`], `cannot read ${label} at the pinned commit ${sha}`);
}

/** A regular file of the pinned commit, parsed as JSON. */
export function readPinnedJson(dir, sha, entry, label) {
  const text = readPinnedText(dir, sha, entry, label);
  return attempt(() => JSON.parse(text), fail(`${label} at the pinned commit is not JSON`));
}

/** One pinned pack as its pinned commit holds it: its manifest, its regular files and a reader of their text. */
export function readPinnedPack(root, { name, sha }) {
  const { dir, rel } = packCheckout(root, name, sha);
  const entries = new Map(packFiles(dir, sha, rel).map((entry) => [entry.rel, entry]));
  return {
    pkg: readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`),
    files: [...entries.values()].filter((entry) => !entry.link).map((entry) => entry.rel),
    readText: (file) => readPinnedText(dir, sha, entries.get(file), `${rel}/${file}`),
  };
}

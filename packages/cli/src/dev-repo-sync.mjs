import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { allowedGitHosts, escapedHostPattern } from "./extension-source-hosts.mjs";

// ---------------------------------------------------------------------------
// Generic dev-time git repo sync.
//
// Shared clone/fast-forward machinery used by BOTH `dev-apps.mjs` (the external
// WordPress plugin + Drupal module clones) and `cinatra-dev-extensions.mjs` (the
// cinatra extension checkouts). Lives in its own module so neither consumer has
// to import the other's surface.
//
// Five explicit states per target (never silently destroys local work):
//   - absent OR empty non-git dir            -> clone
//   - clean git, correct origin + branch     -> fetch + ff-only (force: reset)
//   - dirty git, correct origin + branch     -> skip + warn (force: stash+reset)
//   - wrong origin OR wrong branch           -> fail with remediation (never reset)
//   - non-empty non-git dir                  -> fail with remediation
//
// Per-repo URL overrides via env: CINATRA_<NAME>_REPO_URL (HTTPS or SSH).
// ---------------------------------------------------------------------------

/** "@cinatra-ai/wordpress-plugin" -> "CINATRA_WORDPRESS_PLUGIN_REPO_URL" */
export function envOverrideVarFor(pkgName) {
  const base = String(pkgName)
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .toUpperCase();
  return `CINATRA_${base}_REPO_URL`;
}

/**
 * Normalize a GitHub remote (HTTPS or SSH) to "owner/repo" (lowercased, no
 * trailing slash, no .git) so HTTPS ↔ SSH forms of the same repo compare equal.
 * Returns null for non-GitHub / unparseable URLs.
 */
export function normalizeRepositoryRemote(url, hosts = allowedGitHosts()) {
  if (!url) return null;
  const s = String(url).trim().replace(/\.git$/i, "");
  const h = escapedHostPattern(hosts);
  const m =
    s.match(new RegExp(`^git@(?:${h}):(.+)$`, "i")) ||
    s.match(new RegExp(`^ssh://(?:[^@/]+@)?(?:${h})/(.+)$`, "i")) ||
    // Accept an optional `user@`/`token@` credential before the host so a
    // credentialed URL still normalizes to owner/repo (otherwise it
    // returned null → the origin check degraded to a raw path compare).
    s.match(new RegExp(`^https?://(?:[^@/]+@)?(?:${h})/(.+)$`, "i"));
  if (!m) return null;
  return m[1].replace(/\/+$/, "").toLowerCase();
}

// A local (non-network) git remote: file:// or an absolute filesystem path.
// Used to confine the path-equality origin fallback to local remotes ONLY.
export function isLocalGitRemote(url) {
  if (typeof url !== "string") return false;
  const u = url.trim();
  return u.startsWith("file://") || path.isAbsolute(u);
}

// Strip credentials embedded in a URL before logging (e.g. a
// `https://<token>@<host>/...` override leaks a PAT into CI/dev logs):
// the whole user info of a scheme URL (a password may hold "@"), and the
// query and fragment (`?access_token=`) of a scheme URL, of an scp-style
// remote and of an absolute path (POSIX, Windows drive or UNC); the user
// info of an scp-style remote (`<token>@<host>:`), except the
// conventional `git@`. Works on a bare URL and on a git failure line.
export function redactGitUrl(url) {
  if (typeof url !== "string") return String(url);
  const hideQuery = (rest) => rest.replace(/([?#])[^\s'"]*$/, "$1***");
  return url
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s'"]*@/gi, "$1***@")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#'"]*)([?#])[^\s'"]*/gi, "$1$2***")
    .replace(/(^|[\s'"(])([^\s'"()/]+)@([a-z0-9.-]+):([^\s'"]*)/gi, (m, pre, user, host, rest) =>
      `${pre}${user === "git" ? "git" : "***"}@${host}:${hideQuery(rest)}`,
    )
    .replace(/(^|[\s'"(])(\/[^\s'"?#]*)([?#])[^\s'"]*/g, "$1$2$3***")
    .replace(/(^|[\s'"(])((?:[a-z]:[\\/]|\\\\)[^\s'"?#]*)([?#])[^\s'"]*/gi, "$1$2$3***");
}

// Whitespace and control characters: C0, DEL, C1 (NEL), every Unicode
// space or line separator, and every Unicode format character (Cf: a soft
// hyphen, a zero-width character, a bidi mark, embedding or isolate, a word
// joiner, a byte order mark). A remote that holds one is never printed: a line
// break would let it print a line of its own (a workflow command in CI), the
// redaction rules stop at whitespace, and a format character can change how a
// printed line reads.
function hasSpaceOrControl(text) {
  return /[\s\p{Cf}]/u.test(text) || [...text].some((c) => {
    const n = c.codePointAt(0);
    return n < 0x20 || (n >= 0x7f && n <= 0x9f);
  });
}

// How a remote URL the sync names in a message is shown: redacted, with any
// query or fragment hidden whatever its form, and not at all when it holds
// whitespace or a control character.
export function shownGitUrl(url) {
  const u = String(url);
  if (hasSpaceOrControl(u)) return "(not shown: it holds whitespace or a control character)";
  return redactGitUrl(u).replace(/([?#]).*$/s, "$1***");
}

// The shallow road stores the URL in a checkout that CI saves to the
// actions/cache entry, so only a plain form is accepted there: a source host
// over https (no user info), ssh://git@ or git@<host>:, file:// or an absolute
// path, with no further "@", no query and no fragment, and with no
// whitespace or control character anywhere: the value checked here is the
// value passed to git and logged, never a trimmed copy. The source hosts are
// those of extension-source-hosts.mjs. Returns why a URL is refused, or null.
export function shallowRemoteRefusal(url, hosts = allowedGitHosts()) {
  if (typeof url !== "string") return "it is not a string";
  if (hasSpaceOrControl(url)) return "it holds whitespace or a control character";
  const u = url;
  const h = escapedHostPattern(hosts);
  const m = u.match(new RegExp(`^(?:https://(?:${h})/|ssh://git@(?:${h})/|git@(?:${h}):|file://)(.*)$`, "s"));
  const rest = m ? m[1] : path.isAbsolute(u) ? u : null;
  if (rest === null) {
    return `it is not in a plain form (https://<host>/, ssh://git@<host>/, git@<host>:, file:// or an absolute path; the hosts: ${hosts.join(", ")}) that can be checked for them`;
  }
  if (/[@?#]/.test(rest)) return "it carries user info, a query or a fragment";
  return null;
}

// Remote allowlist: a source host over https/ssh/scp (real extension + app
// repos; the hosts of extension-source-hosts.mjs) OR a local filesystem path /
// file:// (local mirrors + test fixtures). Anything else is refused BEFORE
// `git clone` so a malicious config can't make git contact an arbitrary remote.
export function isAllowedGitRemote(url, hosts = allowedGitHosts()) {
  if (typeof url !== "string" || url.trim() === "") return false;
  const u = url.trim();
  const h = escapedHostPattern(hosts);
  if (new RegExp(`^https://([^/@\\s]+@)?(?:${h})/`, "i").test(u)) return true;
  if (new RegExp(`^ssh://git@(?:${h})/`, "i").test(u)) return true;
  if (new RegExp(`^git@(?:${h}):`, "i").test(u)) return true;
  if (u.startsWith("file://")) return true;
  if (path.isAbsolute(u)) return true; // local bare repo / mirror
  return false;
}

export function defaultRepoSyncDeps() {
  return {
    git: (args, cwd) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).toString(),
    exists: (p) => existsSync(p),
    readdir: (p) => readdirSync(p),
    mkdirp: (p) => mkdirSync(p, { recursive: true }),
    unlink: (p) => rmSync(p, { force: true }),
    removeTree: (p) => rmSync(p, { recursive: true, force: true }),
    sleep: (ms) => sleepSync(ms),
  };
}

// Synchronous wait (the whole sync is synchronous): blocks this thread only.
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------
// Bounded retry for the git calls that talk to the remote (clone and fetch).
//
// A CI runner's DNS or connection can drop for a moment ("Could not resolve
// host"); one such drop used to fail the whole job. Only a
// TRANSIENT network failure is retried, at most NETWORK_RETRY_DELAYS_MS.length
// more times with these waits between attempts. Every other failure fails on
// its first attempt exactly as before — above all an unreachable pin ("not our
// ref"), the bump-the-lock signal, which must stay loud even when git also
// prints "the remote end hung up unexpectedly" beside it.
// ---------------------------------------------------------------------------

export const NETWORK_RETRY_DELAYS_MS = Object.freeze([2000, 8000]);

// Checked FIRST: a failure that names one of these is never transient, whatever
// else its output says.
export const DEFINITIVE_GIT_FAILURE_PATTERNS = Object.freeze([
  /not our ref/i,
  /unadvertised object/i,
  /couldn't find remote ref/i,
  /not found in upstream/i,
  /Repository not found/i,
  /Authentication failed/i,
  /could not read Username/i,
  /returned error: 4(?!29)\d\d/i,
  /HTTP 4(?!29)\d\d/i,
]);

// The transient network failures, each with the reason a retry line names; the
// first match names the reason (an HTTP answer before the "RPC failed" around it).
export const TRANSIENT_GIT_NETWORK_PATTERNS = Object.freeze([
  Object.freeze({ reason: "could not resolve host", pattern: /Could not resolve host/i }),
  Object.freeze({ reason: "failed to connect", pattern: /Failed to connect to/i }),
  Object.freeze({ reason: "connection reset", pattern: /Connection reset/i }),
  Object.freeze({ reason: "connection timed out", pattern: /Connection timed out|Operation timed out/i }),
  Object.freeze({ reason: "early EOF", pattern: /early EOF/i }),
  Object.freeze({ reason: "remote end hung up", pattern: /the remote end hung up unexpectedly/i }),
  Object.freeze({ reason: "HTTP 5xx", pattern: /returned error: 5\d\d|HTTP 5\d\d/i }),
  Object.freeze({ reason: "HTTP 429", pattern: /returned error: 429|HTTP 429/i }),
  // curl's answer when GIT_HTTP_LOW_SPEED_LIMIT/TIME stop a crawling transfer
  // (the clone-extensions action sets them; cinatra#4484).
  Object.freeze({ reason: "transfer too slow", pattern: /Operation too slow/i }),
  Object.freeze({ reason: "RPC failed", pattern: /RPC failed/i }),
]);

/**
 * The reason a failed git call is a transient network failure, or null when it
 * is not one. Reads the error's captured stderr and its message (execFileSync
 * puts the stderr into both).
 */
export function transientGitNetworkReason(err) {
  if (err === null || err === undefined) return null;
  const text = `${String(err.stderr ?? "")}\n${String(err.message ?? "")}`;
  if (DEFINITIVE_GIT_FAILURE_PATTERNS.some((re) => re.test(text))) return null;
  const hit = TRANSIENT_GIT_NETWORK_PATTERNS.find(({ pattern }) => pattern.test(text));
  return hit ? hit.reason : null;
}

/**
 * Run one network git call with the bounded retry. `beforeRetry` runs after a
 * transient failure and before the next attempt (the clone uses it to remove
 * what the failed attempt left); when it answers false the call is not retried
 * and that failure's error is thrown. The last error is thrown unchanged.
 */
export function withNetworkRetry({ run, what, pkgName, deps, log, beforeRetry }) {
  const sleep = deps.sleep ?? sleepSync;
  const attempts = NETWORK_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return run();
    } catch (err) {
      const reason = transientGitNetworkReason(err);
      if (reason === null) throw err;
      if (attempt >= attempts) {
        log(`  ${pkgName}: ${what} failed ${attempts} times on a transient network error (${reason}) — giving up.`);
        throw err;
      }
      if (beforeRetry && beforeRetry() === false) {
        log(
          `  ${pkgName}: ${what} failed on a transient network error (${reason}); not retried — ` +
            `what the failed attempt left could not be told apart from what was there before.`,
        );
        throw err;
      }
      const waitMs = NETWORK_RETRY_DELAYS_MS[attempt - 1];
      log(
        `  ${pkgName}: ${what} failed on a transient network error (${reason}); ` +
          `attempt ${attempt + 1} of ${attempts} in ${waitMs / 1000} s.`,
      );
      sleep(waitMs);
    }
  }
}

// Runtime-written published-marker debris (cinatra#1136). Older app releases'
// boot-time agent published-marker backfill wrote `.cinatra-published.json`
// into every agent companion checkout under extensions/ (the marker the agent
// runtime's loader gates on; the app regenerates it whenever it is needed —
// current releases write it into the runtime mount instead, and the
// create-extension scaffold gitignores it). It is TOOL-GENERATED DEBRIS, not
// local work: an UNTRACKED top-level marker must never read as "uncommitted
// changes" (it blocked the pinned recovery sync across 33 companion checkouts
// on the documented update path), so the dirty computation ignores it and the
// pinned/re-pin paths delete it before detaching.
export const PUBLISHED_MARKER_BASENAME = ".cinatra-published.json";

// Exact `git status --porcelain` line for an UNTRACKED top-level marker. A
// TRACKED (committed, then modified/deleted) marker is deliberately NOT
// matched — that is a real tree divergence, not debris.
const STRAY_MARKER_STATUS_LINE = `?? ${PUBLISHED_MARKER_BASENAME}`;

function dirIsEmpty(dir, deps) {
  try {
    return deps.readdir(dir).filter((n) => n !== ".DS_Store").length === 0;
  } catch {
    return true;
  }
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

// The last non-empty line git printed for a failed call, credentials redacted.
function gitFailLine(err) {
  const text = String(err?.stderr || err?.message || err).trim();
  return redactGitUrl(text.split("\n").filter((l) => l.trim() !== "").pop() ?? "");
}

// Where the shallow road moves an existing checkout while it rebuilds the
// destination: a dot-name beside it, so no `extensions/*/*` glob reads it.
export function shallowSourceDirFor(dest) {
  return path.join(path.dirname(dest), `.${path.basename(dest)}.restored`);
}

// Why a moved copy is not offered as a source of objects, or null. Only a
// plain repository directory is: itself and its `.git` real directories, with a real
// `objects` directory, no alternates (which would make upload-pack serve
// objects from another store), no `commondir` (a linked worktree's pointer
// to another repository), nothing in `.git` but real directories and regular
// files (a symlink would make upload-pack read outside the copy, and a FIFO
// or another special file could block it before any fallback), no
// `config.worktree` (git reads it as a second config file when
// `extensions.worktreeConfig` is set), and a config with no `[include` text
// anywhere (git reads an `[include]` or `[includeIf]` header after another
// header on the same line or after a byte order mark too, and an include
// makes it read another config file). Other config keys of the copy are read
// as they stand. Nothing here runs git; only an absent path is absent, any
// other read error refuses the copy.
const SOURCE_ENTRY_LIMIT = 100000;
function shallowSourceRefusal(source, { lstat, readdir, readFile }) {
  const kind = (p) => {
    try {
      const st = lstat(p);
      return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "special";
    } catch (err) {
      return err?.code === "ENOENT" ? "absent" : "unreadable";
    }
  };
  const gitDir = path.join(source, ".git");
  if (kind(source) !== "dir") return "it is not a directory";
  if (kind(gitDir) !== "dir") return ".git is not a directory";
  if (kind(path.join(gitDir, "objects")) !== "dir") return ".git/objects is not a directory";
  for (const rel of [["objects", "info", "alternates"], ["objects", "info", "http-alternates"], ["commondir"], ["config.worktree"]]) {
    if (kind(path.join(gitDir, ...rel)) !== "absent") return `it has .git/${rel.join("/")}`;
  }
  const named = (p) => JSON.stringify(`.git/${path.relative(gitDir, p).split(path.sep).join("/")}`.replace(/\/$/, ""));
  const pending = [gitDir];
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    let names;
    try {
      names = readdir(dir);
    } catch {
      return `${named(dir)} cannot be listed`;
    }
    for (const name of names) {
      seen += 1;
      if (seen > SOURCE_ENTRY_LIMIT) return `.git holds more than ${SOURCE_ENTRY_LIMIT} entries`;
      const p = path.join(dir, name);
      const k = kind(p);
      if (k === "dir") pending.push(p);
      else if (k === "link") return `${named(p)} is a symbolic link`;
      else if (k === "special") return `${named(p)} is not a regular file`;
      else if (k !== "file") return `${named(p)} cannot be read`;
    }
  }
  const config = path.join(gitDir, "config");
  if (kind(config) === "file") {
    let text;
    try {
      text = String(readFile(config));
    } catch {
      return ".git/config cannot be read";
    }
    if (/\[[ \t\r\n]*include/i.test(text)) return ".git/config includes another file";
  }
  return null;
}

/**
 * Shallow pinned sync of one repository (cinatra#4484, CI only). The
 * destination is always made new: `git init`, `git remote add origin <url>`, a
 * depth-1 fetch of exactly `sha`, a detached checkout and a HEAD read.
 *
 * An existing checkout (in CI, one the clone-extensions action restored from
 * the actions/cache entry) is never the cwd or git dir of a git call of this
 * sync: every call runs in the new destination or its parent, so no checkout,
 * status or index command ever runs in it. It is moved aside and, when it is
 * a plain repository directory (shallowSourceRefusal), offered only as a
 * SOURCE of objects over `file://`. That fetch starts `git upload-pack` in the
 * moved copy, the one git process that opens it: upload-pack reads the copy's
 * config, refs, shallow file and object store (a copy with a symlink, a
 * special file, a config include or a config.worktree is not offered; other
 * config keys of the copy are read as they stand), and a hostile copy can
 * make that fetch fail, which falls back to origin. What
 * holds is on the receiving side: it hashes every object it receives, checks
 * that the pin's commit and its whole tree are present, and the checkout's
 * HEAD must equal the pin. When the copy
 * cannot serve the pin, the pin is fetched from origin. The moved copy is
 * removed after a success and after a failure. A move that answers EXDEV
 * (possible inside one directory, for example on overlayfs) is not a failure:
 * the checkout is removed instead and the pin is fetched from origin. Four
 * removals or moves can fail and stop the sync with what they touched left in
 * place: a failing removal of a stale copy, a failing removal of an empty
 * destination or of a checkout that could not be moved, a move that fails
 * other than with EXDEV, and a failing removal of the copy after a verified
 * checkout (the sync then throws with the new checkout and the copy both
 * present). A
 * removal that fails after a git failure leaves what it could not remove and
 * throws the git failure.
 *
 * Returns the result, or null when origin answered the depth-1 fetch with
 * anything but a transient network failure (for example a server that refuses
 * a fetch by sha): the destination is then absent again and the caller takes
 * the full clone, where an unreachable pin still fails loud. A transient
 * failure that outlasts the bounded retry, and every other failure, is thrown
 * with the destination and the moved copy removed.
 */
function syncShallowPinned({ pkgName, url, sha, dest, deps, log }) {
  const { git } = deps;
  const removeTree = deps.removeTree ?? ((p) => rmSync(p, { recursive: true, force: true }));
  // Only moveAside below calls it: a move that answers EXDEV is handled there.
  const doRename = deps.rename ?? renameSync;
  const sourceFs = {
    lstat: deps.lstat ?? ((p) => lstatSync(p)),
    readdir: deps.readdir ?? ((p) => readdirSync(p)),
    readFile: deps.readFile ?? ((p) => readFileSync(p, "utf8")),
  };
  const pin12 = sha.slice(0, 12);
  const source = shallowSourceDirFor(dest);
  // The EXDEV-safe move of the existing checkout to its sibling `source`.
  // rename(2) can answer EXDEV even inside one directory (overlayfs, for a
  // directory of a lower layer when redirect_dir is off). The moved copy is
  // only a source of objects, so on EXDEV the checkout is removed and the pin
  // is fetched from origin. Any other throw (another code, an error with no
  // code, a value that is not an Error) is rethrown unchanged. Answers whether
  // the checkout was moved.
  const moveAside = () => {
    try {
      doRename(dest, source);
      return true;
    } catch (err) {
      if (err?.code !== "EXDEV") throw err;
    }
    // Logged only after the removal: a failing removal throws without it.
    removeTree(dest);
    log(`  ${pkgName}: the existing checkout could not be moved aside (EXDEV) and was removed; ${pin12} is fetched from origin at depth 1.`);
    return false;
  };
  // A moved copy left by an interrupted earlier run is this road's own.
  if (deps.exists(source)) removeTree(source);
  let haveSource = false;
  if (deps.exists(dest)) {
    // Unlike dirIsEmpty, an unreadable destination is not taken for empty: it
    // is moved aside like any other existing checkout.
    let empty = false;
    try {
      empty = deps.readdir(dest).filter((n) => n !== ".DS_Store").length === 0;
    } catch {
      empty = false;
    }
    if (empty) {
      removeTree(dest);
    } else {
      haveSource = moveAside();
    }
  }
  log(
    haveSource
      ? `  ${pkgName}: rebuilding ${dest} at ${pin12} at depth 1; the existing checkout is read only as a source of objects.`
      : `  ${pkgName}: fetching ${shownGitUrl(url)} at ${pin12} at depth 1 -> ${dest}`,
  );
  let stage = "init";
  try {
    deps.mkdirp(path.dirname(dest));
    git(["init", "--quiet", "--", dest], path.dirname(dest));
    git(["remote", "add", "origin", url], dest);
    let fetched = false;
    const refused = haveSource ? shallowSourceRefusal(source, sourceFs) : null;
    if (refused !== null) {
      log(`  ${pkgName}: the existing checkout is not read as a source of objects (${refused}); fetching ${pin12} from origin at depth 1.`);
    } else if (haveSource) {
      stage = "source";
      try {
        git(["fetch", "--quiet", "--depth", "1", "--no-tags", `file://${path.resolve(source)}`, sha], dest);
        fetched = true;
      } catch (err) {
        log(`  ${pkgName}: the existing checkout does not serve ${pin12} (${gitFailLine(err)}); fetching it from origin at depth 1.`);
      }
    }
    if (!fetched) {
      stage = "origin";
      withNetworkRetry({
        run: () => git(["fetch", "--quiet", "--depth", "1", "--no-tags", "origin", sha], dest),
        what: `git fetch at depth 1 of the pinned commit ${pin12}`,
        pkgName,
        deps,
        log,
      });
    }
    stage = "checkout";
    git(["checkout", "--quiet", "--detach", sha], dest);
    const head = git(["rev-parse", "HEAD"], dest).trim();
    if (head !== sha) {
      throw new Error(`${pkgName}: pinned checkout verification failed — HEAD is ${head}, expected ${sha}.`);
    }
  } catch (err) {
    // Both removals are tried; a removal that fails never hides the git
    // failure, and it stops the fallback (the full clone needs dest absent).
    let cleaned = true;
    for (const p of haveSource ? [dest, source] : [dest]) {
      try {
        removeTree(p);
      } catch (rmErr) {
        cleaned = false;
        log(`  ${pkgName}: could not remove ${p} after the failure (${rmErr?.message ?? rmErr}).`);
      }
    }
    if (cleaned && stage === "origin" && transientGitNetworkReason(err) === null) {
      log(`  ${pkgName}: origin did not serve ${pin12} at depth 1 (${gitFailLine(err)}); falling back to the full clone.`);
      return null;
    }
    throw err;
  }
  if (haveSource) removeTree(source);
  return { pkgName, action: "cloned", changed: true, pinnedSha: sha };
}

/**
 * Sync a single target repo. `deps` is injectable for tests. Returns
 * { pkgName, action } or throws on a fail-state. `forceFlagHint` / `stashLabel`
 * let each caller surface the right force-flag advice (dev-apps vs extensions).
 *
 * Pinned mode (`sha` set): the target is checked out DETACHED at exactly that
 * commit instead of tracking `origin/<branch>`. Used by CI so the validated
 * extension universe is the COMMITTED lock state, not whatever the companion
 * repos' tips say at run time (cinatra#141). Pinned semantics per state:
 *   - absent/empty            -> clone (delegates partial-state cleanup to
 *                                `git clone`), ensure the commit is present
 *                                (fetch the exact sha only when the cloned
 *                                branch does not already contain it), then
 *                                `checkout --detach <sha>` + assert HEAD==sha.
 *                                A failure after the clone leaves a valid
 *                                branch-mode checkout that the existing-git
 *                                path below re-pins on retry.
 *   - existing git, clean     -> verify origin (branch-name check does NOT
 *                                apply — detached HEAD is the expected state),
 *                                no-op when HEAD already equals the pin,
 *                                otherwise fetch-if-missing + re-detach.
 *   - existing git, dirty     -> HARD FAIL. Pinned mode never stashes or
 *                                resets local work (no --force semantics).
 *   - wrong origin / non-git  -> hard fail (unchanged from branch mode).
 *
 * Shallow pinned mode (`shallow` set with `sha`, CI only; cinatra#4484): every
 * state is rebuilt as a new depth-1 checkout of the sha, and an existing
 * checkout is read only as a source of objects (see syncShallowPinned). A
 * refused depth-1 fetch falls back to the absent/empty road above.
 */
export function syncOneRepo({
  pkgName,
  url,
  branch,
  sha,
  lockSha,
  shallow = false,
  dest,
  force,
  deps,
  log,
  forceFlagHint = "--force",
  stashLabel = "cinatra setup --force",
}) {
  const { git } = deps;
  // Pinned mode accepts ONLY a full lowercase 40-hex commit sha — anything
  // else (branch name, short sha, flag-like string) is refused before any git
  // invocation. The regex also subsumes the leading-dash argument guard.
  if (sha !== undefined && (typeof sha !== "string" || !COMMIT_SHA_RE.test(sha))) {
    throw new Error(
      `${pkgName}: pinned sync requires a full lowercase 40-hex commit sha (got "${sha}").`,
    );
  }
  // `lockSha` (non-pinned mode only): the committed lock pin for this repo,
  // resolved BEST-EFFORT by the caller. Consulted ONLY for a detached,
  // origin-matching checkout (see below); same sha grammar as `sha`.
  if (lockSha !== undefined && (typeof lockSha !== "string" || !COMMIT_SHA_RE.test(lockSha))) {
    throw new Error(
      `${pkgName}: lockSha must be a full lowercase 40-hex commit sha (got "${lockSha}").`,
    );
  }
  // Git argument-injection defense-in-depth: a `url`/`branch` (from package.json
  // config or a CINATRA_*_REPO_URL env override) that begins with "-" would be
  // parsed by git as an option, not a positional. execFileSync already blocks
  // shell metachars; this blocks flag-like git args. A leading-dash repo URL or
  // branch is never legitimate here.
  for (const [label, val] of [["url", url], ["branch", branch]]) {
    if (typeof val === "string" && val.startsWith("-")) {
      throw new Error(`${pkgName}: refusing a "${label}" that begins with "-" (not shown) — flag-like git arguments are not allowed.`);
    }
  }
  // Remote allowlist: never let a config entry make git contact an arbitrary host.
  if (!isAllowedGitRemote(url)) {
    throw new Error(
      `${pkgName}: refusing a git remote that is not GitHub or a local path: "${shownGitUrl(url)}". ` +
        `Allowed: https/ssh to ${allowedGitHosts().join(", ")}, file://, or an absolute local path.`,
    );
  }
  // Shallow pinned mode (CI only, cinatra#4484): see syncShallowPinned. A
  // refused depth-1 fetch falls through to the full clone below.
  if (shallow) {
    if (sha === undefined) {
      throw new Error(`${pkgName}: a shallow sync requires a pinned sha (--shallow needs --pinned).`);
    }
    // The URL is stored in the new checkout's .git/config, and in CI that tree
    // is saved to the actions/cache entry: never with a credential in it.
    const why = shallowRemoteRefusal(url);
    if (why !== null && hasSpaceOrControl(String(url))) {
      throw new Error(
        `${pkgName}: refusing a shallow sync of a remote URL that holds whitespace or a control character ` +
          `(not shown) — the value checked is the value git would get, and the checkout is cached in CI.`,
      );
    }
    if (why !== null) {
      throw new Error(
        `${pkgName}: refusing a shallow sync of a remote URL that carries credentials, a query or a fragment ` +
          `("${shownGitUrl(url)}": ${why}) — the checkout is cached in CI.`,
      );
    }
    const done = syncShallowPinned({ pkgName, url, sha, dest, deps, log });
    if (done !== null) return done;
  }

  const wantRemote = normalizeRepositoryRemote(url);
  const exists = deps.exists(dest);
  const isGit = deps.exists(path.join(dest, ".git"));

  // Ensure the pinned commit exists locally, fetching the EXACT sha only when
  // the checkout does not already contain it (the common case — a recorded
  // branch head — is already present after a branch clone/earlier fetch, so
  // this avoids a per-repo network round-trip). GitHub serves reachable-sha
  // fetches; an unreachable pin (force-pushed companion history) fails loud
  // here — that is the bump-the-lock signal, never a silent fallback to tip.
  const ensurePinnedCommitTo = (pin) => {
    let present = true;
    try {
      git(["cat-file", "-e", `${pin}^{commit}`], dest);
    } catch {
      present = false;
    }
    if (!present) {
      withNetworkRetry({
        run: () => git(["fetch", "origin", pin], dest),
        what: `git fetch of the pinned commit ${pin.slice(0, 12)}`,
        pkgName,
        deps,
        log,
      });
    }
    git(["checkout", "--detach", pin], dest);
    const head = git(["rev-parse", "HEAD"], dest).trim();
    if (head !== pin) {
      throw new Error(
        `${pkgName}: pinned checkout verification failed — HEAD is ${head}, expected ${pin}.`,
      );
    }
  };
  const ensurePinnedCommit = () => ensurePinnedCommitTo(sha);

  // Tree state, with the untracked published-marker debris classified apart
  // from real local work (see PUBLISHED_MARKER_BASENAME above).
  const readTreeState = () => {
    const lines = git(["status", "--porcelain"], dest)
      .split("\n")
      .map((l) => l.replace(/\r$/, ""))
      .filter((l) => l.trim() !== "");
    const strayMarkers = lines.filter((l) => l === STRAY_MARKER_STATUS_LINE);
    return {
      dirty: lines.length > strayMarkers.length,
      hasStrayMarker: strayMarkers.length > 0,
    };
  };
  const dropStrayPublishedMarker = () => {
    log(
      `  ${pkgName}: removing stray untracked ${PUBLISHED_MARKER_BASENAME} ` +
        `(runtime-written marker debris, regenerated by the app — not local work).`,
    );
    const unlink = deps.unlink ?? ((p) => rmSync(p, { force: true }));
    unlink(path.join(dest, PUBLISHED_MARKER_BASENAME));
  };

  // absent OR empty non-git dir -> clone
  if (!exists || (!isGit && dirIsEmpty(dest, deps))) {
    log(
      sha
        ? `  ${pkgName}: cloning ${shownGitUrl(url)} (pinned ${sha.slice(0, 12)}) -> ${dest}`
        : `  ${pkgName}: cloning ${shownGitUrl(url)} (${branch}) -> ${dest}`,
    );
    deps.mkdirp(path.dirname(dest));
    // A failed clone attempt may leave a partial destination. Before the next
    // attempt remove ONLY what this call created: the whole destination when it
    // was absent, else the entries that were not in the empty directory before.
    // When those entries cannot be read (before the call or after the attempt)
    // nothing is removed and the call is not retried: it fails closed.
    const destExisted = exists;
    let entriesBefore = new Set();
    let baselineRead = true;
    if (destExisted) {
      try {
        entriesBefore = new Set(deps.readdir(dest));
      } catch {
        baselineRead = false;
      }
    }
    const removeTree = deps.removeTree ?? ((p) => rmSync(p, { recursive: true, force: true }));
    withNetworkRetry({
      run: () => git(["clone", "--branch", branch, "--single-branch", "--", url, dest], path.dirname(dest)),
      what: "git clone",
      pkgName,
      deps,
      log,
      beforeRetry: () => {
        if (!deps.exists(dest)) return true;
        if (!destExisted) {
          removeTree(dest);
          return true;
        }
        if (!baselineRead) return false;
        let entriesNow;
        try {
          entriesNow = deps.readdir(dest);
        } catch {
          return false;
        }
        for (const name of entriesNow) {
          if (!entriesBefore.has(name)) removeTree(path.join(dest, name));
        }
        return true;
      },
    });
    if (sha) {
      ensurePinnedCommit();
      return { pkgName, action: "cloned", changed: true, pinnedSha: sha };
    }
    return { pkgName, action: "cloned" };
  }

  // non-empty non-git dir -> fail
  if (!isGit) {
    throw new Error(
      `${pkgName}: "${dest}" is a non-empty, non-git directory. ` +
        `Move it aside (or delete it), then re-run \`cinatra setup\`. ` +
        `Expected a clean clone of ${shownGitUrl(url)}.`,
    );
  }

  // git checkout: verify origin + branch (HTTPS ↔ SSH normalized)
  const originRaw = git(["remote", "get-url", "origin"], dest).trim();
  const haveRemote = normalizeRepositoryRemote(originRaw);
  const curBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], dest).trim();

  // For GitHub remotes, compare the normalized owner/repo. For local remotes
  // `normalizeRepositoryRemote` returns null for BOTH — comparing null===null would
  // treat two DIFFERENT repos as the same origin — so fall back to a resolved-path
  // comparison ONLY when BOTH sides are genuinely local (file:// / absolute path).
  // A non-GitHub, non-local remote is impossible here (the allowlist rejected it).
  const originMatches =
    wantRemote !== null
      ? haveRemote === wantRemote
      : isLocalGitRemote(url) && isLocalGitRemote(originRaw) && path.resolve(originRaw) === path.resolve(url);

  // A detached HEAD reports "HEAD" as its branch. In PINNED mode that is the
  // expected state (handled in full below). In NON-PINNED mode a detached,
  // origin-matching companion is the committed-lock state a pinned fresh-clone
  // left behind (`make setup` → scripts/ci/sync-dev-extensions.mjs --pinned,
  // cinatra#489) — NOT a wrong branch. Leave it AT the validated pin instead of
  // throwing, and instead of dragging it to the branch tip (which would
  // reintroduce the #489 lockfile/generated-maps drift). cinatra#835: this is
  // exactly what `cinatra instance refresh` (and `instance setup dev`) hit after
  // a pinned `make setup` — without this the non-pinned sync exits non-zero with
  // a confusing `tracks ... on branch "HEAD"` error even though the checkout sits
  // at precisely the lock the committed tree was built against. A WRONG origin
  // (checked below) still hard-fails; a NON-detached wrong branch still hard-fails.
  if (sha === undefined && originMatches && curBranch === "HEAD") {
    const head = git(["rev-parse", "HEAD"], dest).trim();
    // cinatra#1136 (update path): when the caller resolved a committed lock
    // pin for this repo and the detached checkout is NOT at it, the lock has
    // MOVED since the pinned clone (a `git pull` advanced the tree). Leaving
    // the companion at the old pin breaks the reconcile contract — its modules
    // no longer match the committed generated import maps, and every
    // server-rendered page 500s. Re-pin to the CURRENT lock (still never a
    // drag to the branch tip). Real local work blocks the move with a
    // non-fatal skip, mirroring the branch-mode dirty path; stray
    // published-marker debris does not.
    if (lockSha !== undefined && lockSha !== head) {
      const tree = readTreeState();
      if (tree.dirty) {
        log(
          `  ${pkgName}: SKIP — uncommitted changes in ${dest} (detached at ${head.slice(0, 12)}; ` +
            `the committed lock expects ${lockSha.slice(0, 12)}). Commit or stash them, then re-run.`,
        );
        return { pkgName, action: "skipped-dirty" };
      }
      // LOCAL-COMMIT guard (codex review): `status --porcelain` cannot see a
      // COMMIT made while detached that no branch/tag/remote ref reaches —
      // re-pinning would strand it (git's "leaving N commits behind" warning
      // is swallowed by the captured subprocess). Only an OLD MANAGED PIN
      // (reachable from some ref) may be moved; anything unreachable is local
      // work → non-fatal skip with remediation.
      let unreachableTip = "";
      try {
        unreachableTip = git(
          ["rev-list", "-n", "1", "HEAD", "--not", "--branches", "--remotes", "--tags"],
          dest,
        ).trim();
      } catch {
        unreachableTip = "unverifiable";
      }
      if (unreachableTip !== "") {
        log(
          `  ${pkgName}: SKIP — detached HEAD ${head.slice(0, 12)} carries commits no branch/tag/remote ` +
            `ref reaches (local work made while detached). Branch it (git -C ${dest} branch <name>) or ` +
            `move it aside, then re-run.`,
        );
        return { pkgName, action: "skipped-local-commits" };
      }
      if (tree.hasStrayMarker) dropStrayPublishedMarker();
      log(
        `  ${pkgName}: re-pinning ${head.slice(0, 12)} -> ${lockSha.slice(0, 12)} (detached; the committed lock moved)`,
      );
      ensurePinnedCommitTo(lockSha);
      return { pkgName, action: "repinned", changed: true, pinnedSha: lockSha };
    }
    log(
      `  ${pkgName}: detached at ${head.slice(0, 12)} (committed-lock fresh-clone state) — leaving as-is.`,
    );
    // When the caller-resolved lock CONFIRMS this checkout is at the pin,
    // report the verified pin (callers use it to classify the SOURCE CONTENT
    // as committed-lock state, e.g. the local-registry seed's skew policy).
    // `pinnedSha` asserts the WORKING TREE matches the pin, so it is only
    // emitted when the tree is clean (codex review: local edits at the
    // current pin must never be classified as committed content — the seed
    // packs the working tree). Stray marker debris is dropped first, exactly
    // like the pinned at-pin path.
    if (lockSha !== undefined && lockSha === head) {
      const tree = readTreeState();
      if (!tree.dirty) {
        if (tree.hasStrayMarker) dropStrayPublishedMarker();
        return { pkgName, action: "skipped-detached", changed: false, pinnedSha: lockSha };
      }
    }
    return { pkgName, action: "skipped-detached", changed: false };
  }

  // Pinned mode skips the branch-name check (a detached HEAD reports "HEAD",
  // and a pre-existing branch checkout is simply re-pinned below) — the origin
  // check still applies in full.
  if (!originMatches || (sha === undefined && curBranch !== branch)) {
    // Wrong origin or branch is NEVER auto-reset, even with --force.
    throw new Error(
      `${pkgName}: "${dest}" tracks ${originRaw ? shownGitUrl(originRaw) : "(no origin)"} on branch "${curBranch}", ` +
        `but ${shownGitUrl(url)} on "${branch}" is expected. ` +
        `Fix the remote/branch or move the directory aside; this is never auto-reset. ` +
        `(Use ${envOverrideVarFor(pkgName)} to point at a fork/SSH URL.)`,
    );
  }

  // clean+correct origin+branch: check dirty (stray published-marker debris
  // is classified apart — it never counts as local work).
  const tree = readTreeState();
  const dirty = tree.dirty;

  if (sha) {
    // Pinned mode has NO stash/reset path: a dirty tree is a hard fail (CI
    // checkouts are always fresh; a local pinned run must never destroy work).
    if (dirty) {
      throw new Error(
        `${pkgName}: "${dest}" has uncommitted changes — pinned sync never stashes or resets local work. ` +
          `Clean the tree (or move the directory aside), then re-run.`,
      );
    }
    // The pinned contract is the EXACT committed-lock tree: drop the
    // runtime-written marker debris (cinatra#1136 — 33 stray markers made the
    // pinned recovery sync fail closed on the documented update path).
    if (tree.hasStrayMarker) dropStrayPublishedMarker();
    const headBefore = git(["rev-parse", "HEAD"], dest).trim();
    if (headBefore === sha) {
      // The pinned contract is "AT the pin and DETACHED" — a warm checkout
      // sitting on a branch that happens to point at the pin is still
      // detached here (cheap; content unchanged, so `changed` stays false).
      if (curBranch !== "HEAD") git(["checkout", "--detach", sha], dest);
      return { pkgName, action: "pinned", changed: false, pinnedSha: sha };
    }
    log(`  ${pkgName}: re-pinning ${headBefore.slice(0, 12)} -> ${sha.slice(0, 12)} (detached)`);
    ensurePinnedCommit();
    return { pkgName, action: "repinned", changed: true, pinnedSha: sha };
  }
  if (dirty) {
    if (!force) {
      log(
        `  ${pkgName}: SKIP — uncommitted changes in ${dest}. ` +
          `Commit or stash them, or re-run with ${forceFlagHint}.`,
      );
      return { pkgName, action: "skipped-dirty" };
    }
    log(`  ${pkgName}: --force — stashing local changes, then hard-reset to origin/${branch}`);
    git(["stash", "push", "--include-untracked", "-m", stashLabel], dest);
    log(`  ${pkgName}: local changes stashed as "${stashLabel}" — recover via: git -C ${dest} stash list && git -C ${dest} stash pop`);
  }

  const headBefore = git(["rev-parse", "HEAD"], dest).trim();
  withNetworkRetry({ run: () => git(["fetch", "origin", branch], dest), what: "git fetch", pkgName, deps, log });
  if (force) {
    git(["reset", "--hard", `origin/${branch}`], dest);
    return { pkgName, action: "force-reset" };
  }
  git(["merge", "--ff-only", `origin/${branch}`], dest);
  const headAfter = git(["rev-parse", "HEAD"], dest).trim();
  // `updated` covers BOTH a no-op pull and a real fast-forward. `changed`
  // distinguishes them so a post-sync workspace re-link runs only when HEAD
  // actually moved (a ff that may have added/changed deps), not on every warm run.
  return { pkgName, action: "updated", changed: headBefore !== headAfter };
}

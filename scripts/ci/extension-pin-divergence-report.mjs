#!/usr/bin/env node
// HEAD-vs-pin divergence report for the companion extension repos
// (cinatra#141; the floating-HEAD canary's first step).
//
// CI clone-back is pinned to the committed lock shas
// (cinatra-required-extensions.lock.json + cinatra-dev-extensions.lock.json),
// so companion-repo drift no longer reds host `main` — it accumulates
// silently until a deliberate bump PR. This report makes that drift VISIBLE:
// for every `cinatra.devExtensions` entry it resolves the companion repo's
// current branch head (`git ls-remote`) and compares it to the committed pin,
// emitting one `::warning::` annotation per diverged repo and a summary
// table. Exit code is 0 by default (a report, not a gate); the
// `--fail-on-divergence` flag turns divergence (or an unresolvable head) into
// a non-zero exit for callers that want a hard signal.
//
// SECOND MODE, A GATE: `--pins-on-main` (cinatra#4905). It asks another
// question: is every pinned commit on the `main` branch of its extension's
// repository? A pin may be BEHIND main. A commit that is only on another
// branch, or on no branch, is refused: work merged to that extension's main
// would never reach the product. There is no exception list.
//   - It reads `repo` and `resolvedSha` of every `packages[]` entry in the two
//     lock files, and always asks about `main`; the optional `branch` of a
//     `cinatra.devExtensions` entry is not consulted.
//   - One GitHub compare request per pin, and one more when that answer is 404.
//   - `--changed-since <commit>` reads only the pins that commit does not hold.
//     With an empty or unreadable <commit> every pin is read.
//   - `--all-if-changed` reads every pin as soon as one of them changed.
//   - GITHUB_TOKEN is used when set; the repositories are public, so it only
//     raises the request limit.
// Exit codes of this mode: 0 every pin read is on main; 2 a pin is not on
// main; 3 no wrong pin was found, but an answer could not be read, which says
// nothing about the pin. Any other failure (a malformed lock file) exits 1.
//
// Pre-install-safe (node builtins + `git` only) — it runs before `pnpm
// install` in the canary, exactly like the clone-back itself.

import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  DEV_EXTENSIONS_LOCK_FILENAME,
  REQUIRED_EXTENSIONS_LOCK_FILENAME,
  loadDevExtensionPins,
  readDevExtensionsConfig,
} from "../../packages/cli/src/cinatra-dev-extensions.mjs";

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Pure comparison (CLI shell below; tests exercise this directly).
 * `entries`: [{ pkgName, url, branch, pinnedSha, source }]
 * `lsRemoteHead({ url, branch })`: returns the 40-hex head sha or throws.
 * Returns rows with status "match" | "diverged" | "unresolvable".
 */
export function computeDivergence({ entries, lsRemoteHead }) {
  const rows = [];
  for (const e of entries) {
    let headSha = null;
    let status;
    try {
      headSha = lsRemoteHead({ url: e.url, branch: e.branch });
      if (typeof headSha !== "string" || !COMMIT_SHA_RE.test(headSha)) {
        status = "unresolvable";
        headSha = null;
      } else {
        status = headSha === e.pinnedSha ? "match" : "diverged";
      }
    } catch {
      status = "unresolvable";
    }
    rows.push({ ...e, headSha, status });
  }
  return rows;
}

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;

/**
 * One GET. Returns `{ status, body }` for an answer about the thing asked, or
 * `{ unreadable, stop }` when GitHub gave none. `stop` means that the next
 * request would fare no better (rate limit, outage).
 */
async function githubGet(url, { fetchImpl, token, sleep }) {
  let reason = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (attempt > 1) await sleep(1000 * (attempt - 1));
    let res;
    let body = null;
    try {
      res = await fetchImpl(url, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "extension-pins-on-main",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      body = await res.json();
    } catch {
      if (!res || res.ok) {
        reason = "no readable answer from GitHub";
        continue;
      }
      // An error status with a body that is not JSON: the status is enough.
    }
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 &&
        (res.headers.get("x-ratelimit-remaining") === "0" ||
          res.headers.get("retry-after") !== null ||
          /rate limit/i.test(String(body?.message))));
    if (rateLimited) return { unreadable: "GitHub's request limit is reached", stop: true };
    if (res.status >= 500) {
      reason = `GitHub answered ${res.status}`;
      continue;
    }
    return { status: res.status, body };
  }
  return { unreadable: `${reason} after ${ATTEMPTS} attempts`, stop: true };
}

async function readPinOnMain(pin, io) {
  const repoUrl = `${GITHUB_API}/repos/${pin.repo}`;
  const unreadable = (detail, stop = false) => ({ status: "unreadable", detail, stop });
  const notOnMain = (detail) => ({ status: "not-on-main", detail });

  const compared = await githubGet(`${repoUrl}/compare/main...${pin.sha}?per_page=1`, io);
  if (compared.unreadable) return unreadable(compared.unreadable, compared.stop);
  if (compared.status === 200) {
    const relation = compared.body?.status;
    if (relation === "identical" || relation === "behind") return { status: "on-main", detail: relation };
    if (relation === "ahead" || relation === "diverged") return notOnMain(`compared with main it is "${relation}"`);
    return unreadable("GitHub's compare answer names no known relation");
  }
  if (compared.status !== 404) return unreadable(`GitHub answered ${compared.status}`);
  if (/^No common ancestor/i.test(String(compared.body?.message))) {
    return notOnMain("it shares no history with main");
  }

  // 404 is the same answer for a missing repository, a missing `main` and a
  // missing commit. Only the last one is a statement about the pin.
  const commit = await githubGet(`${repoUrl}/commits/${pin.sha}`, io);
  if (commit.unreadable) return unreadable(commit.unreadable, commit.stop);
  if (commit.status === 422 && /^No commit found/i.test(String(commit.body?.message))) {
    return notOnMain("the repository holds no such commit");
  }
  if (commit.status === 200) return unreadable("the commit exists, but the branch main could not be read");
  return unreadable(`the repository could not be read (GitHub answered ${commit.status})`);
}

/**
 * Is each pinned commit on its repository's `main`?
 * `pins`: [{ pkgName, repo, sha, source }]
 * Returns the pins with status "on-main" | "not-on-main" | "unreadable" and a
 * `detail`. Requests run one after the other; after a rate limit or an outage
 * the remaining pins are "unreadable" without a request.
 */
export async function checkPinsOnMain({
  pins,
  token = "",
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const rows = [];
  let stopped = null;
  for (const pin of pins) {
    const { stop, ...result } = stopped
      ? { status: "unreadable", detail: `not asked: ${stopped}` }
      : await readPinOnMain(pin, { fetchImpl, token, sleep });
    if (stop) stopped = result.detail;
    rows.push({ ...pin, ...result });
  }
  return rows;
}

/** `repo@sha` of every pin the commit `ref` holds, or null when unreadable. */
function pinKeysAt(repoRoot, ref) {
  if (!ref || ref.startsWith("-")) return null;
  const keys = new Set();
  try {
    for (const file of [REQUIRED_EXTENSIONS_LOCK_FILENAME, DEV_EXTENSIONS_LOCK_FILENAME]) {
      const raw = execFileSync("git", ["show", `${ref}:${file}`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const p of JSON.parse(raw).packages) keys.add(`${p.repo}@${p.resolvedSha}`);
    }
  } catch {
    return null;
  }
  return keys;
}

/** The `--pins-on-main` mode. Returns the exit code. */
export async function runPinsOnMain({ repoRoot, argv = [], token, fetchImpl, sleep, log = console.log }) {
  const all = [...loadDevExtensionPins(repoRoot)].map(([pkgName, pin]) => ({
    pkgName,
    repo: pin.repo,
    sha: pin.sha,
    source: pin.source,
  }));

  let pins = all;
  const at = argv.indexOf("--changed-since");
  if (at !== -1) {
    const known = pinKeysAt(repoRoot, argv[at + 1]);
    if (known === null) {
      log("[extension-pins-on-main] the commit to compare with could not be read; reading every pin.");
    } else {
      const changed = all.filter((p) => !known.has(`${p.repo}@${p.sha}`));
      pins = changed.length > 0 && argv.includes("--all-if-changed") ? all : changed;
    }
  }

  const rows = await checkPinsOnMain({ pins, token, fetchImpl, sleep });
  const wrong = rows.filter((r) => r.status === "not-on-main");
  const unreadable = rows.filter((r) => r.status === "unreadable");
  for (const r of wrong) {
    log(`::error file=${r.source}::${r.pkgName}: pinned commit ${r.sha} is not on main of ${r.repo}: ${r.detail}.`);
  }
  for (const r of unreadable) {
    log(`::error::${r.pkgName}: could not read whether ${r.sha} is on main of ${r.repo}: ${r.detail}.`);
  }
  log(
    `[extension-pins-on-main] ${all.length} pins, ${rows.length} read: ` +
      `${rows.length - wrong.length - unreadable.length} on main, ${wrong.length} not on main, ` +
      `${unreadable.length} could not be read.`,
  );
  if (wrong.length > 0) {
    log("  -> merge the work to that extension's main and pin a commit of main; a pin may be behind main.");
  }
  if (unreadable.length > 0) {
    log("  -> an unread answer is not a statement about the pin; run the check again.");
  }
  if (wrong.length > 0) return 2;
  return unreadable.length > 0 ? 3 : 0;
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  if (process.argv.includes("--pins-on-main")) {
    process.exitCode = await runPinsOnMain({
      repoRoot,
      argv: process.argv.slice(2),
      token: process.env.GITHUB_TOKEN,
    });
    return;
  }
  const failOnDivergence = process.argv.includes("--fail-on-divergence");

  const config = readDevExtensionsConfig(repoRoot);
  if (!config || Object.keys(config).length === 0) {
    console.error("[extension-pin-divergence] FAIL: cinatra.devExtensions is empty/absent.");
    process.exit(1);
  }
  // Reuses the fail-closed pin loader — a malformed/incomplete lock set is a
  // hard error here too (the report must never silently skip a repo).
  const pins = loadDevExtensionPins(repoRoot);

  const entries = Object.entries(config).map(([pkgName, rawSpec]) => {
    const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : { url: String(rawSpec) };
    const pin = pins.get(pkgName);
    return { pkgName, url: spec.url, branch: spec.branch || "main", pinnedSha: pin.sha, source: pin.source };
  });

  const lsRemoteHead = ({ url, branch }) => {
    const out = execFileSync("git", ["ls-remote", url, `refs/heads/${branch}`], {
      encoding: "utf8",
      timeout: 60_000,
    });
    return out.split(/\s+/)[0];
  };

  const rows = computeDivergence({ entries, lsRemoteHead });
  const diverged = rows.filter((r) => r.status === "diverged");
  const unresolvable = rows.filter((r) => r.status === "unresolvable");

  for (const r of rows) {
    if (r.status === "match") continue;
    const line =
      r.status === "diverged"
        ? `${r.pkgName}: ${r.branch} head ${r.headSha} != pinned ${r.pinnedSha} (${r.source})`
        : `${r.pkgName}: could not resolve ${r.branch} head at ${r.url}`;
    console.log(`::warning::${line}`);
  }

  console.log("");
  console.log(`[extension-pin-divergence] ${rows.length} repos checked:`);
  console.log(`  in sync:      ${rows.length - diverged.length - unresolvable.length}`);
  console.log(`  diverged:     ${diverged.length}${diverged.length ? `  (${diverged.map((r) => r.pkgName).join(", ")})` : ""}`);
  console.log(`  unresolvable: ${unresolvable.length}${unresolvable.length ? `  (${unresolvable.map((r) => r.pkgName).join(", ")})` : ""}`);
  if (diverged.length > 0) {
    console.log(
      "  -> companion tips have moved past the committed pins; land a bump PR " +
        "(docs/internals/contracts/extension-clone-pinning.md) to re-integrate them deliberately.",
    );
  }

  if (failOnDivergence && (diverged.length > 0 || unresolvable.length > 0)) process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

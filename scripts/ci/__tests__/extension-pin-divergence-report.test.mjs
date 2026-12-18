// computeDivergence — the pure core of extension-pin-divergence-report.mjs
// (cinatra#141; the floating-HEAD canary's bump-cadence signal), and its
// `--pins-on-main` gate (cinatra#4905).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import * as report from "../extension-pin-divergence-report.mjs";

const { computeDivergence } = report;

const PIN = "a".repeat(40);
const MOVED = "b".repeat(40);

const entry = (pkgName, pinnedSha = PIN) => ({
  pkgName,
  url: `https://github.com/cinatra-ai/${pkgName.split("/")[1]}.git`,
  branch: "main",
  pinnedSha,
  source: "cinatra-dev-extensions.lock.json",
});

describe("computeDivergence", () => {
  it("classifies match / diverged / unresolvable per repo", () => {
    const entries = [entry("@cinatra-ai/in-sync-connector"), entry("@cinatra-ai/moved-connector"), entry("@cinatra-ai/gone-connector")];
    const heads = {
      "@cinatra-ai/in-sync-connector": PIN,
      "@cinatra-ai/moved-connector": MOVED,
    };
    const rows = computeDivergence({
      entries,
      lsRemoteHead: ({ url }) => {
        const name = `@cinatra-ai/${url.match(/cinatra-ai\/(.+)\.git$/)[1]}`;
        if (!(name in heads)) throw new Error("ls-remote failed");
        return heads[name];
      },
    });
    expect(rows.map((r) => r.status)).toEqual(["match", "diverged", "unresolvable"]);
    expect(rows[1].headSha).toBe(MOVED);
    expect(rows[2].headSha).toBeNull();
  });

  it("treats a malformed head (not 40-hex) as unresolvable, never as a match", () => {
    const rows = computeDivergence({
      entries: [entry("@cinatra-ai/weird-connector")],
      lsRemoteHead: () => "not-a-sha",
    });
    expect(rows[0].status).toBe("unresolvable");
  });
});

// ---------------------------------------------------------------------------
// --pins-on-main
// ---------------------------------------------------------------------------

const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const relation = (status) => () => answer(200, { status });
const NOT_FOUND = () => answer(404, { message: "Not Found" });
const NO_COMMIT = () => answer(422, { message: `No commit found for SHA: ${PIN}` });
const offline = () => {
  throw new TypeError("fetch failed");
};

/** A GitHub that answers by repository name; records every request. */
function fakeGitHub(answers) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const [, repo, kind] = url.match(/^https:\/\/api\.github\.com\/repos\/made-up\/([^/]+)\/(compare|commits)\//);
    const given = answers[repo];
    return (typeof given === "function" ? given : given[kind])();
  };
  return { requests, fetchImpl };
}

const pinOf = (name, sha = PIN) => ({
  pkgName: `@made-up/${name}`,
  repo: `made-up/${name}`,
  sha,
  source: "cinatra-dev-extensions.lock.json",
});

async function check(answers, options = {}) {
  expect(report.checkPinsOnMain, "the script checks pins against main").toBeTypeOf("function");
  const github = fakeGitHub(answers);
  const rows = await report.checkPinsOnMain({
    pins: Object.keys(answers).map((name) => pinOf(name)),
    fetchImpl: github.fetchImpl,
    sleep: async () => {},
    ...options,
  });
  return { rows, statuses: rows.map((r) => r.status), requests: github.requests };
}

describe("checkPinsOnMain", () => {
  it("accepts a pin at main and a pin behind main, with one request each", async () => {
    const { statuses, requests } = await check({ one: relation("identical"), two: relation("behind") });
    expect(statuses).toEqual(["on-main", "on-main"]);
    expect(requests.map((r) => r.url)).toEqual([
      `https://api.github.com/repos/made-up/one/compare/main...${PIN}?per_page=1`,
      `https://api.github.com/repos/made-up/two/compare/main...${PIN}?per_page=1`,
    ]);
  });

  it("refuses a commit that is only on a branch", async () => {
    const { statuses } = await check({ one: relation("ahead"), two: relation("diverged") });
    expect(statuses).toEqual(["not-on-main", "not-on-main"]);
  });

  it("refuses a commit without shared history and a commit the repository does not hold", async () => {
    const { statuses } = await check({
      one: () => answer(404, { message: `No common ancestor between main and ${PIN}.` }),
      two: { compare: NOT_FOUND, commits: NO_COMMIT },
    });
    expect(statuses).toEqual(["not-on-main", "not-on-main"]);
  });

  it("reports a missing repository and a missing main as unreadable, not as a wrong pin", async () => {
    const { statuses, rows } = await check({
      gone: NOT_FOUND,
      "other-branch": { compare: NOT_FOUND, commits: () => answer(200, { sha: PIN }) },
    });
    expect(statuses).toEqual(["unreadable", "unreadable"]);
    expect(rows[0].detail).toContain("repository could not be read");
    expect(rows[1].detail).toContain("branch main could not be read");
  });

  it("reports a refused, an unknown and an empty answer as unreadable", async () => {
    const { statuses } = await check({
      one: () => answer(401, { message: "Bad credentials" }),
      two: relation("sideways"),
      three: () => answer(200, null),
    });
    expect(statuses).toEqual(["unreadable", "unreadable", "unreadable"]);
  });

  it("stops asking at a rate limit and leaves the remaining pins unreadable", async () => {
    for (const limited of [
      () => answer(403, { message: "no" }, { "x-ratelimit-remaining": "0" }),
      () => answer(403, { message: "You have exceeded a secondary rate limit" }),
      () => answer(429, {}),
    ]) {
      const { statuses, requests } = await check({
        one: relation("behind"),
        two: limited,
        three: relation("diverged"),
      });
      expect(statuses).toEqual(["on-main", "unreadable", "unreadable"]);
      expect(requests).toHaveLength(2);
    }
  });

  it("asks again after a network failure or a server error, then gives up as unreadable", async () => {
    const twice = [offline, () => new Response("bad gateway", { status: 502 })];
    const recovered = await check({ one: () => (twice.shift() ?? relation("behind"))() });
    expect(recovered.statuses).toEqual(["on-main"]);

    const down = await check({ one: offline, two: relation("behind") });
    expect(down.statuses).toEqual(["unreadable", "unreadable"]);
    expect(down.requests).toHaveLength(3);
  });

  it("sends the token when there is one and works without", async () => {
    const withToken = await check({ one: relation("behind") }, { token: "made-up-token" });
    expect(withToken.requests[0].init.headers.authorization).toBe("Bearer made-up-token");
    const without = await check({ one: relation("behind") });
    expect(without.requests[0].init.headers).not.toHaveProperty("authorization");
  });
});

describe("runPinsOnMain", () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const git = (root, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();

  function writePins(root, { required, dev }) {
    const packages = (pins) =>
      Object.entries(pins).map(([name, resolvedSha]) => ({
        packageName: `@made-up/${name}`,
        repo: `made-up/${name}`,
        resolvedSha,
      }));
    const devExtensions = Object.fromEntries(
      Object.keys({ ...required, ...dev }).map((name) => [`@made-up/${name}`, `https://github.com/made-up/${name}.git`]),
    );
    const write = (file, value) => writeFileSync(path.join(root, file), JSON.stringify(value));
    write("package.json", { cinatra: { devExtensions } });
    write("cinatra-required-extensions.lock.json", { packages: packages(required) });
    write("cinatra-dev-extensions.lock.json", { packages: packages(dev) });
  }

  /** A repository whose first commit holds `before`; the tree then holds `after`. */
  function tree(before, after = before) {
    const root = mkdtempSync(path.join(tmpdir(), "pins-on-main-"));
    roots.push(root);
    writePins(root, before);
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "before");
    writePins(root, after);
    return { root, base: git(root, "rev-parse", "HEAD") };
  }

  async function run(root, argv, answers) {
    expect(report.runPinsOnMain, "the script has a --pins-on-main mode").toBeTypeOf("function");
    const github = fakeGitHub(answers);
    const lines = [];
    const code = await report.runPinsOnMain({
      repoRoot: root,
      argv,
      fetchImpl: github.fetchImpl,
      sleep: async () => {},
      log: (line) => lines.push(line),
    });
    return {
      code,
      output: lines.join("\n"),
      asked: github.requests.map((r) => r.url.match(/made-up\/([^/]+)/)[1]),
    };
  }

  const PINS = { required: { core: PIN }, dev: { one: PIN, two: PIN } };
  const GOOD = { core: relation("behind"), one: relation("behind"), two: relation("behind") };

  it("reads the pins of both lock files and passes when all are on main", async () => {
    const { root } = tree(PINS);
    const result = await run(root, [], GOOD);
    expect(result.code).toBe(0);
    expect(result.asked).toEqual(["core", "one", "two"]);
  });

  it("exits 2 for a pin that is not on main and names it, its commit and its lock file", async () => {
    const { root } = tree(PINS);
    const result = await run(root, [], { ...GOOD, core: relation("diverged"), two: NOT_FOUND });
    expect(result.code).toBe(2);
    expect(result.output).toContain(
      `::error file=cinatra-required-extensions.lock.json::@made-up/core: pinned commit ${PIN} is not on main of made-up/core`,
    );
    expect(result.output).toContain("@made-up/two: could not read whether");
  });

  it("exits 3 when an answer cannot be read, and does not call the pin wrong", async () => {
    const { root } = tree(PINS);
    const result = await run(root, [], { ...GOOD, one: NOT_FOUND });
    expect(result.code).toBe(3);
    expect(result.output).toContain("@made-up/one: could not read whether");
    expect(result.output).not.toContain("is not on main of");
  });

  it("asks nothing when no pin changed since the given commit", async () => {
    const { root, base } = tree(PINS);
    for (const argv of [["--changed-since", base], ["--changed-since", base, "--all-if-changed"]]) {
      const result = await run(root, argv, {});
      expect(result).toMatchObject({ code: 0, asked: [] });
    }
  });

  it("reads only the changed pins, or every pin with --all-if-changed", async () => {
    const { root, base } = tree(PINS, { required: { core: PIN }, dev: { one: MOVED, two: PIN, added: PIN } });
    const answers = { ...GOOD, added: relation("behind") };
    const changed = await run(root, ["--changed-since", base], { ...answers, one: relation("ahead") });
    expect(changed).toMatchObject({ code: 2, asked: ["one", "added"] });
    const all = await run(root, ["--changed-since", base, "--all-if-changed"], answers);
    expect(all).toMatchObject({ code: 0, asked: ["core", "one", "two", "added"] });
  });

  it("reads every pin when the given commit is empty or unknown", async () => {
    const { root } = tree(PINS);
    for (const base of ["", "0".repeat(40), "--output=x"]) {
      const result = await run(root, ["--changed-since", base], GOOD);
      expect(result.asked, base).toEqual(["core", "one", "two"]);
      expect(result.output).toContain("reading every pin");
    }
  });
});

describe("the gates workflow", () => {
  it("runs the check without a repository secret", () => {
    const workflow = readFileSync(path.resolve(import.meta.dirname, "../../../.github/workflows/gates.yml"), "utf8");
    const step = workflow.split(/^ {6}- /m).find((s) => s.startsWith("name: Extension Pins On Main\n")) ?? "";
    expect(step).toContain("node scripts/ci/extension-pin-divergence-report.mjs --pins-on-main --changed-since");
    expect(step).toContain("GITHUB_TOKEN: ${{ github.token }}");
    expect(step).not.toContain("secrets.");
    expect(step).not.toContain("continue-on-error");
  });
});

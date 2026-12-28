// Tests for the shared floor base guard (cinatra#3832): a gate's committed
// floor is compared with the copy on the base branch, failing closed.
//
// Every comparison runs against a real git fixture (a base commit published as
// origin/main and a head commit on top), never against a mocked git.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as guard from "../lib/floor-base-guard.mjs";
import { deriveFingerprint } from "../artifact-ui-boundary-gate.mjs";
import {
  BASE_FLOOR_MAX_BYTES,
  FETCHED_REF_PREFIX,
  FETCH_ATTEMPTS,
  FETCH_SWITCH_VAR,
  FETCH_TIMEOUT_MS,
  anonymousFetchArgs,
  checkPermits,
  compareFloorWithBase,
  isPermitReason,
  fetchBaseBranch,
  isBranchName,
  newKeys,
  parsePermits,
  raisedCounts,
  readBaseFloor,
  readFileAtBase,
  redactRemote,
  remoteAddressHoldsUserPart,
  reportFloorGuard,
  resolveFloorBase,
  sameBytesAtCommit,
} from "../lib/floor-base-guard.mjs";
import {
  NO_PULL_REQUEST_RUN,
  PULL_REQUEST_RUN,
  UNREADABLE_BASE_RUN,
  dropContentAtBase,
  fixtureGit,
  makeFloorRepo,
  makeOneCommitCheckout, makeStallingCheckout, LOCK_REFUSAL_RE,
  withGitSpy,
} from "./floor-base-fixture.mjs";

const FLOOR = "scripts/audit/demo.floor.json";

// An address with a user part and a fake password, assembled at run time so
// the repository's secret scan never sees a credential address in the source.
const withUserPart = (user, pass, rest) => `https://${[user, pass].filter(Boolean).join(":")}@${rest}`;
const fixtures = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop().cleanup();
});

function repo(baseCounts, headCounts) {
  const f = makeFloorRepo({ base: { [FLOOR]: { counts: baseCounts } }, head: { [FLOOR]: { counts: headCounts } } });
  fixtures.push(f);
  return f.root;
}

const compare = (root, headCounts, env, envVar = "DEMO_FLOOR_BASE") =>
  compareFloorWithBase({
    gate: "demo-gate",
    envVar,
    floorPath: FLOOR,
    headFloor: headCounts,
    parse: (text) => JSON.parse(text).counts,
    grown: raisedCounts,
    repoRoot: root,
    env,
  });

const GROUP_BASE = "0123456789abcdef0123456789abcdef01234567";

/** An event file as the platform writes one; a string is written as it stands. */
function eventFile(event) {
  const dir = mkdtempSync(join(tmpdir(), "floor-base-event-"));
  fixtures.push({ cleanup: () => rmSync(dir, { recursive: true, force: true }) });
  const file = join(dir, "event.json");
  writeFileSync(file, typeof event === "string" ? event : JSON.stringify(event));
  return file;
}

/** A merge queue group's run built on the commit `sha`: no base branch, only the event names the base. */
const groupRun = (sha) => ({
  GITHUB_EVENT_NAME: "merge_group",
  GITHUB_BASE_REF: "",
  GITHUB_EVENT_PATH: eventFile({ merge_group: { base_sha: sha, base_ref: "refs/heads/main" } }),
});

describe("resolveFloorBase — where the base comes from", () => {
  it("takes the gate's own variable first, then the pull request's base branch read as the remote branch", () => {
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { DEMO_FLOOR_BASE: "abc123", GITHUB_BASE_REF: "main" })).toEqual({
      kind: "ref",
      ref: "abc123",
      source: "DEMO_FLOOR_BASE",
    });
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_BASE_REF: "main" })).toEqual({
      kind: "ref",
      ref: "origin/main",
      source: "GITHUB_BASE_REF",
    });
    // An empty own variable is unset, not a base.
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { DEMO_FLOOR_BASE: "", GITHUB_BASE_REF: "main" }).ref).toBe("origin/main");
  });

  it("is no base on a run that is no pull request", () => {
    expect(resolveFloorBase("DEMO_FLOOR_BASE", {})).toEqual({ kind: "none" });
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_EVENT_NAME: "push" })).toEqual({ kind: "none" });
    // An event file is read on a merge group's run only.
    const event = eventFile({ merge_group: { base_sha: GROUP_BASE } });
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: event })).toEqual({ kind: "none" });
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { ...PULL_REQUEST_RUN, GITHUB_EVENT_PATH: event })).toEqual({
      kind: "ref",
      ref: "origin/main",
      source: "GITHUB_BASE_REF",
    });
  });

  it("on a merge group is the commit the group is built on, read from the event file; the gate's own variable still wins", () => {
    const group = groupRun(GROUP_BASE);
    const base = { kind: "ref", ref: GROUP_BASE, source: "merge_group.base_sha" };
    expect(resolveFloorBase("DEMO_FLOOR_BASE", group)).toEqual(base);
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { ...group, DEMO_FLOOR_BASE: "" })).toEqual(base);
    expect(resolveFloorBase(undefined, group)).toEqual(base);
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { ...group, DEMO_FLOOR_BASE: "abc123" })).toEqual({
      kind: "ref",
      ref: "abc123",
      source: "DEMO_FLOOR_BASE",
    });
  });

  it("fails closed on a merge group without a readable event file", () => {
    const group = { GITHUB_EVENT_NAME: "merge_group" };
    for (const env of [group, { ...group, GITHUB_EVENT_PATH: "" }, { ...group, GITHUB_EVENT_PATH: join(tmpdir(), "no-such-event.json") }, { ...group, GITHUB_EVENT_PATH: eventFile("not json") }]) {
      const r = resolveFloorBase("DEMO_FLOOR_BASE", env);
      expect(r.kind).toBe("invalid");
      expect(r.reason).toMatch(/merge queue group's .* its event file \(GITHUB_EVENT_PATH\) cannot be read as JSON/);
    }
  });

  it("fails closed on a merge group whose base is not 40 hex digits", () => {
    for (const event of [null, {}, { merge_group: {} }, ...["main", "--output=x", GROUP_BASE.slice(1), `${GROUP_BASE}0`, `${GROUP_BASE}\n`, 7].map((base_sha) => ({ merge_group: { base_sha } }))]) {
      const r = resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_EVENT_NAME: "merge_group", GITHUB_EVENT_PATH: eventFile(event) });
      expect(r.kind, JSON.stringify(event)).toBe("invalid");
      expect(r.reason).toMatch(/names no base commit \(merge_group\.base_sha is missing or not 40 hex digits\)/);
    }
  });

  it("fails closed on a flag-like or malformed reference, and on a pull request's run without a base branch", () => {
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { DEMO_FLOOR_BASE: "--output=x" }).kind).toBe("invalid");
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_BASE_REF: "-x" }).kind).toBe("invalid");
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_BASE_REF: "main..x" }).kind).toBe("invalid");
    expect(resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_BASE_REF: "ma in" }).kind).toBe("invalid");
    const pr = resolveFloorBase("DEMO_FLOOR_BASE", { GITHUB_EVENT_NAME: "pull_request" });
    expect(pr.kind).toBe("invalid");
    expect(pr.reason).toMatch(/GITHUB_BASE_REF is empty/);
  });
});

describe("compareFloorWithBase — against a git fixture", () => {
  it("a merge group is compared with the commit it is built on, not with a main that moved", () => {
    const root = repo({ a: 2 }, { a: 3 });
    const group = groupRun(fixtureGit(root, ["rev-parse", "HEAD~1"]).trim());
    // Main moves to a copy that already holds the raised floor.
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const grew = compare(root, { a: 3 }, group);
    expect(grew).toMatchObject({ ok: false, status: "grew", growth: ["a (2 -> 3)"] });
    expect(grew.lines).toHaveLength(2);
    expect(compare(root, { a: 2 }, group)).toMatchObject({ ok: true, status: "held" });
    expect(compare(root, { a: 2 }, { GITHUB_EVENT_NAME: "merge_group" })).toMatchObject({ ok: false, status: "unreadable" });
  });

  it("a raised floor FAILS: a raised count and a new key are growth", () => {
    const head = { a: 3, b: 1 };
    const root = repo({ a: 2 }, head);
    const r = compare(root, head, PULL_REQUEST_RUN);
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.growth).toEqual(["a (2 -> 3)", "b (0 -> 1)"]);
    expect(r.lines[0]).toMatch(/demo-gate\] FAIL — the floor scripts\/audit\/demo\.floor\.json GREW against the base "origin\/main"/);
  });

  it("a lowered floor PASSES: a lowered count and a removed stale key are not growth", () => {
    const head = { a: 1 };
    const root = repo({ a: 2, gone: 4 }, head);
    const r = compare(root, head, PULL_REQUEST_RUN);
    expect(r).toMatchObject({ ok: true, status: "held", ref: "origin/main" });
    expect(r.lines).toHaveLength(1);
  });

  it("the gate's own variable names the base (a push run's previous tip)", () => {
    const head = { a: 3 };
    const root = repo({ a: 2 }, head);
    const r = compare(root, head, { DEMO_FLOOR_BASE: "HEAD~1" });
    expect(r.status).toBe("grew");
    expect(r.ref).toBe("HEAD~1");
  });

  it("a base that cannot be read on a pull request's run FAILS with its reason", () => {
    const head = { a: 1 };
    const root = repo({ a: 2 }, head);
    const r = compare(root, head, UNREADABLE_BASE_RUN);
    expect(r.ok).toBe(false);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toMatch(/cannot be compared with the base: the base "origin\/no-such-base-3832" did not resolve/);
    expect(r.lines[0]).toMatch(/Failing closed/);
  });

  it("a floor file that is not on the base, or does not parse there, FAILS with its reason", () => {
    const f = makeFloorRepo({ base: { "README.md": "x\n" }, head: { [FLOOR]: { counts: {} } } });
    fixtures.push(f);
    let r = compare(f.root, {}, PULL_REQUEST_RUN);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toMatch(/scripts\/audit\/demo\.floor\.json is not on the base "origin\/main"/);

    const g = makeFloorRepo({ base: { [FLOOR]: "{ not json" }, head: { [FLOOR]: { counts: {} } } });
    fixtures.push(g);
    r = compare(g.root, {}, PULL_REQUEST_RUN);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toMatch(/is not a readable floor/);
  });

  it("no pull request PASSES with its one line, and never reads git", () => {
    const r = compare("/nonexistent-3832", { a: 99 }, NO_PULL_REQUEST_RUN);
    expect(r).toMatchObject({ ok: true, status: "no-base" });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/no pull request and no base named \(DEMO_FLOOR_BASE unset\)/);
  });

  it("readFileAtBase reads the base copy of a file", () => {
    const f = makeFloorRepo({ base: { [FLOOR]: "base\n" }, head: { [FLOOR]: "head\n" } });
    fixtures.push(f);
    expect(readFileAtBase(f.root, "origin/main", FLOOR)).toEqual({ ok: true, text: "base\n" });
  });

  const compareMoved = (repoRoot, floorPath) =>
    compareFloorWithBase({
      gate: "demo-gate",
      floorPath,
      baseFallbackPath: "older.json",
      headFloor: { a: 5 },
      parse: (text) => JSON.parse(text).counts,
      grown: raisedCounts,
      repoRoot,
      env: PULL_REQUEST_RUN,
    });

  it("readFileAtBase tells a file the base does not hold from one it cannot read, and from a base that does not resolve", () => {
    const f = makeFloorRepo({ base: { [FLOOR]: "base\n" }, head: {} });
    fixtures.push(f);
    dropContentAtBase(f.root, FLOOR);
    const read = (ref, path) => readFileAtBase(f.root, ref, path);
    expect(read("origin/main", FLOOR)).toEqual({ ok: false, reason: `${FLOOR} cannot be read on the base "origin/main"` });
    expect(read("origin/main", "absent.json")).toEqual({ ok: false, reason: 'absent.json is not on the base "origin/main"' });
    expect(read("origin/no-such-base", FLOOR)).toEqual({ ok: false, reason: expect.stringMatching(/did not resolve/) });
  });

  it("a moved floor that cannot be read on the base FAILS, and its older place is not read instead", () => {
    const f = makeFloorRepo({ base: { [FLOOR]: { counts: { a: 1 } }, "older.json": { counts: { a: 9 } } }, head: {} });
    fixtures.push(f);
    dropContentAtBase(f.root, FLOOR);
    const r = compareMoved(f.root, FLOOR);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toContain(`${FLOOR} cannot be read on the base "origin/main"`);
  });

  it("a moved floor whose older place cannot be read on the base FAILS and names the older place", () => {
    const f = makeFloorRepo({ base: { "older.json": { counts: { a: 9 } } }, head: {} });
    fixtures.push(f);
    dropContentAtBase(f.root, "older.json");
    const r = compareMoved(f.root, FLOOR);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toContain('older.json cannot be read on the base "origin/main"');
  });

  it("a list is introduced only when the base holds neither it nor a script that knows it", () => {
    expect(guard.introducesList).toBeTypeOf("function");
    const [LIST, SCRIPT] = ["list.json", "gate.mjs"];
    const lists = { absent: null, readable: "{}\n", unreadable: "{ }\n" };
    const scripts = { absent: null, unreadable: "// no answer\n", silent: "// names no list\n", naming: `// reads ${LIST}\n` };
    const answers = [];
    for (const [list, listText] of Object.entries(lists)) {
      for (const [script, scriptText] of Object.entries(scripts)) {
        const f = makeFloorRepo({
          base: { "README.md": "x\n", ...(listText && { [LIST]: listText }), ...(scriptText && { [SCRIPT]: scriptText }) },
          head: {},
        });
        fixtures.push(f);
        if (list === "unreadable") dropContentAtBase(f.root, LIST);
        if (script === "unreadable") dropContentAtBase(f.root, SCRIPT);
        for (const unnamed of [false, true]) {
          if (guard.introducesList(f.root, "origin/main", { list: LIST, script: SCRIPT, unnamed })) answers.push([list, script, unnamed]);
        }
      }
    }
    expect(answers).toEqual([
      ["absent", "absent", false],
      ["absent", "absent", true],
      ["absent", "silent", true],
    ]);
  });
});

describe("growth meanings and printing", () => {
  it("newKeys is the set difference, raisedCounts a new key or a raised count", () => {
    expect(newKeys(["a", "b"], ["b", "c", "c"])).toEqual(["c"]);
    expect(newKeys(["a", "b"], ["a"])).toEqual([]);
    expect(raisedCounts({ a: 2 }, { a: 2, b: 0 })).toEqual([]);
    expect(raisedCounts({ a: 2 }, { a: 1 })).toEqual([]);
  });

  it("reportFloorGuard prints a pass to stdout and a failure to stderr", () => {
    const out = { log: [], error: [] };
    const sink = { log: (l) => out.log.push(l), error: (l) => out.error.push(l) };
    expect(reportFloorGuard({ ok: true, lines: ["fine"] }, sink)).toBe(true);
    expect(reportFloorGuard({ ok: false, lines: ["bad", "  + x"] }, sink)).toBe(false);
    expect(out).toEqual({ log: ["fine"], error: ["bad", "  + x"] });
  });
});

// A base that is already in the checkout is read as before: no fetch, and the
// same lines, byte for byte.
describe("a base in the checkout — nothing is fetched", () => {
  it("answers as before, with no git fetch", () => {
    const head = { a: 3 };
    let root = repo({ a: 2 }, head);
    let { result: r, calls } = withGitSpy(() => compare(root, head, PULL_REQUEST_RUN));
    expect(calls.filter((c) => /(^| )fetch /.test(c))).toEqual([]);
    expect(Object.keys(r).sort()).toEqual(["baseFloor", "growth", "lines", "ok", "ref", "status"]);
    expect(r.lines).toEqual([
      '[demo-gate] FAIL — the floor scripts/audit/demo.floor.json GREW against the base "origin/main" ' +
        "(a floor only shrinks; no pull request raises it in its own change):",
      "  + a (2 -> 3)",
    ]);

    root = repo({ a: 2 }, { a: 1 });
    ({ result: r, calls } = withGitSpy(() => compare(root, { a: 1 }, PULL_REQUEST_RUN)));
    expect(calls.filter((c) => /(^| )fetch /.test(c))).toEqual([]);
    expect(r.lines).toEqual([
      '[demo-gate] floor base guard: scripts/audit/demo.floor.json does not grow against the base "origin/main".',
    ]);
  });
});

// cinatra#3832, the second leg: a workflow whose checkout takes ONE commit has
// no base branch in it. The guard fetches the base branch itself, one commit
// deep, from the checkout's own remote, into a reference of its own.
describe("the base fetched in a checkout of one commit", () => {
  function checkout(baseCounts, headCounts) {
    const f = makeOneCommitCheckout({
      base: { [FLOOR]: { counts: baseCounts } },
      head: { [FLOOR]: { counts: headCounts } },
    });
    fixtures.push(f);
    return f;
  }
  const refsOf = (root) =>
    fixtureGit(root, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]).trim().split("\n").sort();
  const fetchCalls = (calls) => calls.filter((c) => /(^| )fetch /.test(c));

  it("the fixture is a checkout of one commit without the base branch", () => {
    const f = checkout({ a: 2 }, { a: 3 });
    expect(() => fixtureGit(f.root, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"])).toThrow();
    expect(fixtureGit(f.root, ["rev-parse", "--is-shallow-repository"]).trim()).toBe("true");
  });

  it("fetches the base one commit deep into a reference of its own and FAILS a raised floor", () => {
    const f = checkout({ a: 2 }, { a: 3 });
    const before = refsOf(f.root);
    const { result: r, calls } = withGitSpy(() => compare(f.root, { a: 3 }, PULL_REQUEST_RUN));
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.growth).toEqual(["a (2 -> 3)"]);
    expect(r.ref).toBe(`${FETCHED_REF_PREFIX}main`);
    expect(r.fetched).toEqual({ remote: "origin", branch: "main" });
    expect(r.lines[0]).toBe(
      '[demo-gate] FAIL — the floor scripts/audit/demo.floor.json GREW against the base "origin/main" ' +
        '(fetched one commit deep from the remote "origin") ' +
        "(a floor only shrinks; no pull request raises it in its own change):",
    );
    // The growth sends the guard to the merge base: the base branch and then
    // HEAD's own history are deepened once each, and the merge base is the
    // base itself, so the strict verdict stands. With git 2.54 and later a
    // relative deepen of the base branch alone leaves HEAD's shallow boundary
    // in place, and no merge base is found.
    const fetches = fetchCalls(calls);
    expect(fetches).toHaveLength(3);
    expect(fetches[0]).toMatch(/ fetch --depth=1 --no-tags /);
    expect(fetches[0]).toContain(`origin +refs/heads/main:${FETCHED_REF_PREFIX}main`);
    expect(fetches[1]).toMatch(/ fetch --deepen=500 --no-tags /);
    expect(fetches[2]).toMatch(new RegExp(` fetch --deepen=500 --no-tags --no-write-fetch-head --quiet origin ${fixtureGit(f.root, ["rev-parse", "HEAD"]).trim()}$`));
    expect(r.mergeBaseUnreadable).toBeUndefined();
    expect(r.lines).toHaveLength(2);
    // No branch of the checkout was written; only the guard's own reference.
    expect(refsOf(f.root)).toEqual(before);
    expect(fixtureGit(f.root, ["for-each-ref", "--format=%(refname)", FETCHED_REF_PREFIX]).trim()).toBe(
      `${FETCHED_REF_PREFIX}main`,
    );
  });

  it("fetches the base commit of a merge group by its object name, writes no reference, and judges the floor", () => {
    const f = checkout({ a: 2 }, { a: 3 });
    const sha = fixtureGit(f.bare, ["rev-parse", "main"]).trim();
    const group = groupRun(sha);
    const allRefs = () => fixtureGit(f.root, ["for-each-ref", "--format=%(refname)"]);
    const before = allRefs();
    const off = compare(f.root, { a: 1 }, { ...group, [FETCH_SWITCH_VAR]: "0" });
    expect(off).toMatchObject({ ok: false, status: "unreadable" });
    expect(off.lines[0]).toMatch(/fetching the base is switched off/);
    const { result: grew, calls } = withGitSpy(() => compare(f.root, { a: 3 }, group));
    expect(grew).toMatchObject({ ok: false, status: "grew", growth: ["a (2 -> 3)"], fetched: { remote: "origin", commit: sha } });
    expect(fetchCalls(calls)).toHaveLength(1);
    expect(fetchCalls(calls)[0]).toMatch(new RegExp(` fetch --depth=1 --no-tags --no-write-fetch-head --quiet origin ${sha}$`));
    expect(compare(f.root, { a: 1 }, group)).toMatchObject({ ok: true, status: "held" });
    expect(allRefs()).toBe(before);
  });

  it("a merge group's base commit that the remote does not hold FAILS the gate with its reason", () => {
    const f = checkout({ a: 2 }, { a: 1 });
    const { result: r, calls } = withGitSpy(() => compare(f.root, { a: 1 }, groupRun(GROUP_BASE)));
    expect(r).toMatchObject({ ok: false, status: "unreadable" });
    expect(r.lines[0]).toMatch(new RegExp(`the base "${GROUP_BASE}" did not resolve .*fetching the commit ${GROUP_BASE} from the remote "origin" failed after 2 attempts`));
    expect(fetchCalls(calls)).toHaveLength(FETCH_ATTEMPTS);
  });

  it("a lowered floor PASSES after the fetch", () => {
    const f = checkout({ a: 2, gone: 1 }, { a: 1 });
    const r = compare(f.root, { a: 1 }, PULL_REQUEST_RUN);
    expect(r).toMatchObject({ ok: true, status: "held", ref: `${FETCHED_REF_PREFIX}main` });
    expect(r.lines).toEqual([
      '[demo-gate] floor base guard: scripts/audit/demo.floor.json does not grow against the base "origin/main" ' +
        '(fetched one commit deep from the remote "origin").',
    ]);
  });

  it("a remote that does not answer FAILS the gate with its reason after two attempts", () => {
    const f = checkout({ a: 2 }, { a: 1 });
    fixtureGit(f.root, ["remote", "set-url", "origin", `${f.bare}-no-such-remote-3832`]);
    const { result: r, calls } = withGitSpy(() => compare(f.root, { a: 1 }, PULL_REQUEST_RUN));
    expect(r.ok).toBe(false);
    expect(r.status).toBe("unreadable");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/cannot be compared with the base: the base "origin\/main" did not resolve/);
    expect(r.lines[0]).toMatch(/fetching the branch "main" from the remote "origin" failed after 2 attempts/);
    expect(r.lines[0]).toMatch(/Failing closed\.$/);
    expect(fetchCalls(calls)).toHaveLength(FETCH_ATTEMPTS);
    expect(FETCH_ATTEMPTS).toBe(2);
  });

  it("a base branch name of a wrong form FAILS before any git process starts", () => {
    const f = checkout({ a: 2 }, { a: 1 });
    for (const name of ["-x", "--upload-pack=x", "main..x", "ma in", "main:refs/heads/x", "a*"]) {
      const { result: r, calls } = withGitSpy(() =>
        compare(f.root, { a: 1 }, { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: name }),
      );
      expect(r.status, name).toBe("unreadable");
      expect(r.lines[0], name).toMatch(/is not a branch name/);
      expect(calls, name).toEqual([]);
    }
    const { result, calls } = withGitSpy(() => fetchBaseBranch({ repoRoot: f.root, remote: "origin", branch: "-x" }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/is not a branch name/);
    expect(calls).toEqual([]);
  });

  it("isBranchName takes letters, digits, dot, dash, underscore and slash, no leading dash and no '..'", () => {
    for (const ok of ["main", "release/1.2", "feature_x-y", "a/b/c"]) expect(isBranchName(ok), ok).toBe(true);
    for (const bad of ["", "-main", "a..b", "a b", "a:b", "a*", "a~1", "a^", "a@{1}", "a\\b", 7, undefined]) {
      expect(isBranchName(bad), String(bad)).toBe(false);
    }
  });

  it("with the fetch switched off, a missing base FAILS closed without a fetch", () => {
    const f = checkout({ a: 2 }, { a: 1 });
    const { result: r, calls } = withGitSpy(() =>
      compare(f.root, { a: 1 }, { ...PULL_REQUEST_RUN, [FETCH_SWITCH_VAR]: "0" }),
    );
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toMatch(/did not resolve .*fetching the base is switched off \(FLOOR_BASE_FETCH=0\)/);
    expect(fetchCalls(calls)).toEqual([]);
  });

  it("a base named by the gate's own variable is never fetched", () => {
    const f = checkout({ a: 2 }, { a: 1 });
    const { result: r, calls } = withGitSpy(() => compare(f.root, { a: 1 }, { DEMO_FLOOR_BASE: "origin/main" }));
    expect(r.status).toBe("unreadable");
    expect(r.lines).toEqual([
      "[demo-gate] FAIL — the floor scripts/audit/demo.floor.json cannot be compared with the base: " +
        'the base "origin/main" did not resolve (a shallow checkout, or the base branch was not fetched). Failing closed.',
    ]);
    expect(fetchCalls(calls)).toEqual([]);
  });

  it("a remote whose address holds a user part is named by its name only in every printed line", () => {
    const secret = withUserPart("someone", "pw-3832", "example.invalid/remote.git");
    const f = checkout({ a: 2 }, { a: 3 });
    fixtureGit(f.root, ["remote", "set-url", "origin", secret]);
    // The address is rewritten to the local bare repository, so no network is used.
    fixtureGit(f.root, ["config", `url.${pathToFileURL(f.bare).href}.insteadOf`, secret]);
    let r = compare(f.root, { a: 3 }, PULL_REQUEST_RUN);
    expect(r.status).toBe("grew");
    let text = r.lines.join("\n");
    expect(text).toContain('the remote "origin"');
    expect(text).not.toMatch(/someone|pw-3832|example\.invalid/);

    fixtureGit(f.root, ["config", "--unset-all", `url.${pathToFileURL(f.bare).href}.insteadOf`]);
    fixtureGit(f.root, ["config", `url.${pathToFileURL(`${f.bare}-gone`).href}.insteadOf`, secret]);
    r = compare(f.root, { a: 3 }, PULL_REQUEST_RUN);
    expect(r.status).toBe("unreadable");
    text = r.lines.join("\n");
    expect(text).toMatch(/the remote "origin" failed after 2 attempts/);
    expect(text).not.toMatch(/someone|pw-3832|example\.invalid/);
  });

  it("remoteAddressHoldsUserPart and redactRemote keep a credential out of a printed line", () => {
    expect(remoteAddressHoldsUserPart(withUserPart("someone", "pw-3832", "example.invalid/r.git"))).toBe(true);
    expect(remoteAddressHoldsUserPart(withUserPart("token", "", "example.invalid/r.git"))).toBe(true);
    expect(remoteAddressHoldsUserPart("ssh://git@example.invalid/r.git")).toBe(true);
    expect(remoteAddressHoldsUserPart("git@example.invalid:r.git")).toBe(true);
    expect(remoteAddressHoldsUserPart("https://example.invalid/r.git")).toBe(false);
    expect(remoteAddressHoldsUserPart("file:///srv/r.git")).toBe(false);
    expect(remoteAddressHoldsUserPart("/srv/r.git")).toBe(false);

    const url = withUserPart("someone", "pw-3832", "example.invalid/remote.git");
    const other = withUserPart("other", "pw-other", "elsewhere.invalid/x");
    const said = redactRemote(`fatal: unable to access '${url}/': could not resolve host; also ${other}`, {
      name: "origin",
      url,
    });
    expect(said).toContain('the remote "origin"');
    expect(said).toContain("https://elsewhere.invalid/x");
    expect(said).not.toMatch(/someone|pw-3832|other|pw-other/);
  });

  it("a remote that hangs is stopped at the timeout, twice, and FAILS the gate with its reason", () => {
    expect(FETCH_TIMEOUT_MS).toBe(30_000);
    const f = checkout({ a: 2 }, { a: 1 });
    // The ext transport runs a local command in place of a remote: here one
    // that never answers within the (shortened) timeout.
    fixtureGit(f.root, ["config", "protocol.ext.allow", "always"]);
    fixtureGit(f.root, ["remote", "set-url", "origin", "ext::sleep 3"]);
    const started = Date.now();
    const r = fetchBaseBranch({ repoRoot: f.root, remote: "origin", branch: "main", timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(2);
    expect(r.reason).toMatch(/timed out after 0\.3 s/);
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

// The fetch is anonymous whatever the checkout left in its configuration: a
// checkout action may store a job's token as an extra HTTP header.
describe("the guard's fetch is anonymous", () => {
  const MARKER = "MARKER-3832";
  function checkoutWithHeaders(address) {
    const f = makeOneCommitCheckout({ base: { [FLOOR]: { counts: { a: 1 } } }, head: { [FLOOR]: { counts: { a: 1 } } } });
    fixtures.push(f);
    if (address) fixtureGit(f.root, ["remote", "set-url", "origin", address]);
    const scope = address ? address.replace(/[^/]*$/, "") : pathToFileURL(f.bare).href;
    fixtureGit(f.root, ["config", `http.${scope}.extraheader`, `AUTHORIZATION: basic ${MARKER}`]);
    fixtureGit(f.root, ["config", "http.extraheader", `X-Plain: ${MARKER}`]);
    return { f, scope };
  }

  it("clears the credential helper, the askpass program and every extra header key for its own call", () => {
    const { f, scope } = checkoutWithHeaders();
    const args = anonymousFetchArgs(f.root);
    expect(args.slice(0, 6)).toEqual(["-c", "credential.helper=", "-c", "core.askPass=", "-c", "http.extraheader="]);
    expect(args.slice(6)).toContain(`http.${scope}.extraheader=`);
    expect(args.filter((a, i) => i % 2 === 0).every((a) => a === "-c")).toBe(true);
    expect(args.join(" ")).not.toContain(MARKER);

    // The fetch process gets exactly those arguments (the spy's call list),
    // and git's own trace of the call carries no marker. (A file remote sends
    // no HTTP header at all; the next test shows it against an HTTP remote.)
    const trace = join(f.root, "..", "trace.log");
    const saved = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    let spied;
    try {
      spied = withGitSpy(() => compare(f.root, { a: 1 }, PULL_REQUEST_RUN));
    } finally {
      if (saved === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = saved;
    }
    expect(spied.result).toMatchObject({ ok: true, status: "held" });
    const fetches = spied.calls.filter((c) => /(^| )fetch /.test(c));
    expect(fetches).toHaveLength(1);
    expect(fetches[0].startsWith(`${args.join(" ")} fetch `)).toBe(true);
    const traced = readFileSync(trace, "utf8");
    expect(traced).toMatch(/built-in: git fetch --depth=1/);
    expect(traced).not.toContain(MARKER);
  });

  it("an HTTP remote never receives the stored header from the guard, while a plain fetch sends it", () => {
    const dir = mkdtempSync(join(tmpdir(), "floor-base-http-"));
    const log = join(dir, "requests.log");
    const portFile = join(dir, "port");
    writeFileSync(log, "");
    const server = spawn(
      process.execPath,
      [
        "-e",
        'const http=require("http"),fs=require("fs");const [log,portFile]=process.argv.slice(1);' +
          'const s=http.createServer((q,r)=>{fs.appendFileSync(log,JSON.stringify(q.headers)+"\\n");r.statusCode=404;r.end();});' +
          's.listen(0,"localhost",()=>fs.writeFileSync(portFile,String(s.address().port)));setTimeout(()=>process.exit(0),60000);',
        log,
        portFile,
      ],
      { stdio: "ignore" },
    );
    const savedProxy = [process.env.no_proxy, process.env.NO_PROXY];
    try {
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 200 && !existsSync(portFile); i += 1) Atomics.wait(pause, 0, 0, 25);
      const port = readFileSync(portFile, "utf8").trim();
      process.env.no_proxy = "localhost";
      process.env.NO_PROXY = "localhost";
      const { f } = checkoutWithHeaders(`http://localhost:${port}/remote.git`);

      // Control: a plain fetch of the same checkout sends both stored headers.
      expect(() => fixtureGit(f.root, ["fetch", "origin", "main"])).toThrow();
      expect(readFileSync(log, "utf8")).toContain(MARKER);

      writeFileSync(log, "");
      const r = compare(f.root, { a: 1 }, PULL_REQUEST_RUN);
      expect(r.status).toBe("unreadable");
      expect(r.lines[0]).toMatch(/failed after 2 attempts/);
      const seen = readFileSync(log, "utf8");
      expect(seen.split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(2);
      expect(seen).not.toContain(MARKER);
    } finally {
      server.kill("SIGKILL");
      [process.env.no_proxy, process.env.NO_PROXY] = savedProxy;
      if (savedProxy[0] === undefined) delete process.env.no_proxy;
      if (savedProxy[1] === undefined) delete process.env.NO_PROXY;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a fetch that runs into its time limit", () => {
  it("leaves no lock behind, so the next attempt succeeds", () => {
    const f = makeStallingCheckout({ stallMs: 30_000 });
    fixtures.push(f);
    const got = guard.fetchBaseCommit({ repoRoot: f.root, commit: f.sha, timeoutMs: 5_000 });
    expect(existsSync(f.stalled)).toBe(true);
    // The time limit ended the first attempt: the remote had not given up yet.
    expect(existsSync(f.expired)).toBe(false);
    expect(got).toMatchObject({ ok: true, attempts: 2 });
    const lock = join(f.root, ".git", "shallow.lock");
    expect(existsSync(lock)).toBe(false);
    // A lock that another process holds stays, and the fetch fails on it.
    writeFileSync(lock, "");
    const refused = guard.fetchBaseCommit({ repoRoot: f.root, commit: f.other, timeoutMs: 5_000 });
    expect(refused).toMatchObject({ ok: false, attempts: 2, reason: expect.stringMatching(LOCK_REFUSAL_RE) });
    expect(existsSync(lock)).toBe(true);
    // Also one it takes while the fetch waits for the remote: the second attempt is served as usual and fails on the lock.
    rmSync(lock);
    f.lockWhileStalled(8);
    const later = guard.fetchBaseCommit({ repoRoot: f.root, commit: f.other, timeoutMs: 5_000 });
    expect(later).toMatchObject({ ok: false, attempts: 2, reason: expect.stringMatching(/timed out after 5 s/) });
    expect(later.reason).toMatch(LOCK_REFUSAL_RE);
    expect(existsSync(lock)).toBe(true);
    expect(guard.FETCH_TIMEOUT_MS).toBe(30_000);
  }, 90_000);
});

describe("the record road — the shared reader", () => {
  const opts = { list: "demo-list", rowKey: (row) => { if (typeof row !== "string") throw new Error("a row is a name"); return row; } };
  const REASON = "one reason with enough real words here";
  const permit = (row, extra = {}) => ({ list: "demo-list", row, reason: REASON, pr: 3900, ...extra });
  const file = (...permits) => JSON.stringify({ note: "x", permits });

  it("isPermitReason: six words of three letters or more, four of them different", () => {
    expect(isPermitReason("the host needs this package at every start")).toBe(true);
    expect(isPermitReason("yes yes yes yes yes yes yes")).toBe(false);
    expect(isPermitReason("one two six one two six one")).toBe(false);
    expect(isPermitReason("a b c d e f g h i j k l")).toBe(false);
    expect(isPermitReason(undefined)).toBe(false);
  });

  it("reads a well-formed permits file and refuses every malformed one", () => {
    expect(parsePermits(file(permit("a")), opts)).toEqual([{ key: "a", permit: permit("a") }]);
    expect(parsePermits(file(), opts)).toEqual([]);
    const bad = [
      ["{ not json", /JSON|Unexpected|Expected/],
      [JSON.stringify({ permits: {} }), /"permits" is not a list/],
      [file(permit("a", { reason: "too short a reason" })), /at least 6 words/],
      [file(permit("a", { list: "other" })), /names the list "other"/],
      [file(permit("a", { extra: 1 })), /exactly list, row, reason and pr/],
      [file(permit("a", { pr: 0 })), /"pr" must be the pull request's number/],
      [file(permit(7)), /not a row of "demo-list"/],
      [file(permit("a"), permit("a")), /repeats the row a/],
    ];
    for (const [text, re] of bad) expect(() => parsePermits(text, opts), text).toThrow(re);
  });

  it("checkPermits: a record in the head absorbs its addition; orphan, altered and deleted records fail", () => {
    const p = (key, extra) => ({ key, permit: permit(key, extra) });
    expect(checkPermits({ basePermits: [], headPermits: [p("b")], headRows: ["a", "b"], growthKeys: ["b"] })).toMatchObject({
      absorbed: ["b"],
      problems: [],
    });
    expect(checkPermits({ basePermits: [], headPermits: [], headRows: ["a", "b"], growthKeys: ["b"] }).absorbed).toEqual([]);
    expect(checkPermits({ basePermits: [], headPermits: [p("c")], headRows: ["a", "b"], growthKeys: ["b"] }).problems).toEqual([
      "c: orphan record, the register does not hold its row; remove the record",
    ]);
    expect(checkPermits({ basePermits: [p("a")], headPermits: [p("a", { pr: 3901 })], headRows: ["a"], growthKeys: [] }).problems).toEqual([
      "a: the record is altered while its row stands; carry it unchanged",
    ]);
    expect(checkPermits({ basePermits: [p("a")], headPermits: [], headRows: ["a"], growthKeys: [] }).problems).toEqual([
      "a: the record is deleted while its row stands; carry it unchanged",
    ]);
    expect(checkPermits({ basePermits: [p("a")], headPermits: [], headRows: [], growthKeys: [] }).problems).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// The one base read with three answers, and each gate that uses it, run as CI
// runs it: the script itself, its exit code and its output.

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIG = () => `{"cycles":[],"entries":[],"pad":"${"x".repeat(BASE_FLOOR_MAX_BYTES)}"}`;

/** A repository whose base commit (origin/main) and head commit hold `files`. */
function repoOf(base, head = {}) {
  const fixture = makeFloorRepo({ base: { "other.txt": "0\n", ...base }, head: { "other.txt": "1\n", ...head } });
  fixtures.push(fixture);
  return fixture.root;
}

/** `point` is the floor at the branch point, `main` what the base then holds; the change leaves it. */
function movedRepo(path, point, main, extra = {}) {
  const root = repoOf({ ...extra, [path]: point });
  const head = fixtureGit(root, ["rev-parse", "HEAD"]).trim();
  fixtureGit(root, ["checkout", "-q", "--detach", "HEAD~1"]);
  writeFileSync(join(root, path), JSON.stringify(main));
  fixtureGit(root, ["commit", "-q", "-am", "main moves on"]);
  fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fixtureGit(root, ["checkout", "-q", "--detach", head]);
  return root;
}

describe("readBaseFloor", () => {
  const read = (content, shape) => readBaseFloor(repoOf({ [FLOOR]: content }), "origin/main", FLOOR, shape);
  const KEYED = { arrayAt: "entries" };

  it("answers absent only when the commit's tree does not hold the path", () => {
    expect(readBaseFloor(repoOf({}), "origin/main", FLOOR, KEYED)).toEqual({ absent: true });
  });

  it.each([
    ["an array", "[1]", "array", [1]],
    ["an empty array", "[]", "array", []],
    ["an object with the array", '{"entries":[1]}', KEYED, { entries: [1] }],
    ["an object with an empty array", '{"entries":[]}', KEYED, { entries: [] }],
  ])("answers the value for %s", (_name, content, shape, value) => {
    expect(read(content, shape)).toEqual({ value });
  });

  it.each([
    ["zero bytes", "", /is empty \(zero bytes\)/],
    ["null", "null", /is not an/],
    ["false", "false", /is not an/],
    ["0", "0", /is not an/],
    ['""', '""', /is not an/],
    ["an empty object", "{}", /is not an/],
    ["another key", '{"cycles":[]}', /is not an/],
    ["a key that holds no array", '{"entries":{}}', /is not an/],
    ["not JSON", "not json", /is not JSON/],
  ])("answers a problem for %s, whatever the declared shape", (_name, content, reason) => {
    for (const shape of ["array", KEYED]) {
      expect(read(content, shape)).toEqual({ problem: expect.stringMatching(reason) });
    }
  });

  it("answers a problem for a value of the other shape, or an unknown shape", () => {
    for (const [content, shape] of [["[]", KEYED], ['{"entries":[]}', "array"], ["[]", undefined], ["[]", "object"]]) {
      expect(read(content, shape)).toEqual({ problem: expect.stringMatching(/is not an/) });
    }
  });

  it("answers a problem above the size limit, which the byte comparison shares", () => {
    const root = repoOf({ [FLOOR]: BIG() });
    expect(readBaseFloor(root, "origin/main", FLOOR, KEYED)).toEqual({ problem: expect.stringMatching(/is larger than/) });
    expect(sameBytesAtCommit(root, "origin/main", FLOOR)).toBe(false);
    expect(readFileAtBase(root, "origin/main", FLOOR).ok).toBe(false);
  }, 120_000);

  it("answers a problem when git cannot read the commit or the file", () => {
    const root = repoOf({ [FLOOR]: "[]" });
    for (const ref of ["origin/example-org-absent", "--output=x"]) {
      expect(readBaseFloor(root, ref, FLOOR, "array").problem).toBeTypeOf("string");
    }
    dropContentAtBase(root, FLOOR);
    expect(readBaseFloor(root, "origin/main", FLOOR, "array")).toEqual({ problem: expect.stringMatching(/cannot be read/) });
  });
});

const ARM = {
  path: "src/widget.ts",
  identityClass: "representation",
  canonicalIdentity: "application/pdf",
  keyingKind: "equality",
  occurrence: 0,
  disposition: "STAY",
  rationale: "fixture",
};
ARM.fingerprint = deriveFingerprint(ARM);

const RUN_GATES = [
  {
    name: "workspace-dep-cycles",
    envVar: "WORKSPACE_DEP_CYCLES_BASE",
    floorPath: "scripts/audit/workspace-dep-cycles.baseline.json",
    key: "cycles",
    one: { cycles: [{ key: "@example-org/a + @example-org/b" }] },
    files: { "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n' },
    run: () => [join(SCRIPTS, "audit", "workspace-dep-cycles.mjs")],
  },
  {
    name: "artifact-ui-boundary",
    envVar: "ARTIFACT_UI_BOUNDARY_BASE",
    floorPath: "scripts/audit/artifact-ui-boundary-gate.baseline.json",
    key: "entries",
    one: { entries: [ARM] },
    files: { "src/widget.ts": 'export const isPdf = (mime) => mime === "application/pdf";\n' },
    // This gate reads the tree it lies in: a copy of the script is put into the fixture.
    run: (root) => {
      // `force: false` keeps the floor file the fixture committed.
      cpSync(SCRIPTS, join(root, "scripts"), { recursive: true, force: false, filter: (src) => !src.endsWith("__tests__") });
      // The scripts read the extension rules from their package; a tree from before it holds none.
      const rules = join(SCRIPTS, "..", "packages", "extensions", "check", "src");
      if (existsSync(rules)) cpSync(rules, join(root, "packages", "extensions", "check", "src"), { recursive: true });
      symlinkSync(join(SCRIPTS, "..", "node_modules"), join(root, "node_modules"), "dir");
      return [join(root, "scripts", "audit", "artifact-ui-boundary-gate.mjs")];
    },
  },
];

describe.each(RUN_GATES)("$name, run as a script", (gate) => {
  const none = { [gate.key]: [] };
  const run = (root) => {
    const r = spawnSync(process.execPath, gate.run(root), {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, [gate.envVar]: "origin/main" },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  // The change commits the floor with one entry, the tree holding what it lists.
  const onBase = (content) => run(repoOf({ ...gate.files, [gate.floorPath]: content }, { [gate.floorPath]: gate.one }));

  it("passes when the base has no floor file", () => {
    expect(run(repoOf(gate.files, { [gate.floorPath]: gate.one }))).toMatchObject({ status: 0 });
  });

  it("passes a floor the base holds", () => {
    expect(onBase(gate.one)).toMatchObject({ status: 0 });
  });

  it("fails a floor that grew against the base, also against an empty list", () => {
    const r = onBase(none);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/committed baseline GREW/);
  });

  it("passes an untouched floor after the base shrank it", () => {
    expect(run(movedRepo(gate.floorPath, gate.one, none, gate.files))).toMatchObject({ status: 0 });
  });

  it.each([
    ["zero bytes", "", /is empty \(zero bytes\)/],
    ["null", "null", /is not an object/],
    ["false", "false", /is not an object/],
    ["0", "0", /is not an object/],
    ['""', '""', /is not an object/],
    ["an empty array", "[]", /is not an object/],
    ["an empty object", "{}", /is not an object/],
    ["not JSON", "not json", /is not JSON/],
  ])("FAILS a base floor of %s", (_name, content, reason) => {
    const r = onBase(content);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/Failing closed/);
    expect(r.out).toMatch(reason);
  });

  it("FAILS a base floor above the size limit", () => {
    const r = onBase(BIG());
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/is larger than/);
  }, 120_000);
});

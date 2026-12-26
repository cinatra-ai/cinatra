// The conformance caller rule of scripts/ci/extension-suite-gate.mjs (cinatra#3828): every pinned
// pack, of whatever kind its manifest declares, has a job that calls the reusable conformance
// workflow of this repository, with `enforce: true`, at a commit of this repository whose shared
// rules lack no rule that core has had for more than 30 days. What is not fulfilled today is
// recorded as three numbers (how many pinned packs lack each property), which only go down and
// stay exact. Core holds no list that names a pack.
//
// The fixtures use the made-up scope example-org and made-up pack names; the reusable workflow
// they call is the one the rule is about, so that path is the real one.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// Reached by name through the namespace, so that a gate without a function fails an assertion
// in each case and not at the import.
import * as gate from "../extension-suite-gate.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const GATE_SRC = "scripts/ci/extension-suite-gate.mjs";
const LIST_FILE = "scripts/ci/extension-conformance-caller-baseline.json";
const REUSABLE = "cinatra-ai/cinatra/.github/workflows/extension-conformance-gate-reusable.yml";
const DAY = 86_400;

const need = (name) => {
  expect(typeof gate[name], `${name} is exported by extension-suite-gate.mjs`).toBe("function");
  return gate[name];
};

// Two commits of core: FRESH is 5 days older than HEAD and has both rules; STALE is 31 days older
// and lacks the rule that came 31 days before HEAD.
const HEAD_TIME = 1_800_000_000;
const FRESH = "f".repeat(40);
const STALE = "5d".repeat(20);
const UNKNOWN = "9c".repeat(20);
const times = { [FRESH]: HEAD_TIME - 5 * DAY, [STALE]: HEAD_TIME - 31 * DAY };
const commitTime = (sha) => (sha in times ? { ok: true, time: times[sha] } : { ok: false, reason: `the commit ${sha.slice(0, 12)} is not in core's history` });

const dayOf = (time) => new Date(time * 1000).toISOString().slice(0, 10);
const OLD_RULE = "made-up.old-rule";
const LATE_RULE = "made-up.late-rule";
const RULE_DAYS = { [dayOf(HEAD_TIME - 90 * DAY)]: [OLD_RULE], [dayOf(HEAD_TIME - 31 * DAY)]: [LATE_RULE] };
const CORE_RULES = new Set([OLD_RULE, LATE_RULE]);
const rulesAt = (sha) => ({ ok: true, names: new Set(sha === STALE ? [OLD_RULE] : CORE_RULES) });

const ON_BOTH = "on:\n  pull_request:\n  push:\n    branches: [main]\n";
const callerText = ({ pin = FRESH, enforce = "true", ref, on = ON_BOTH } = {}) =>
  `name: conformance\n${on}jobs:\n  conformance:\n    uses: ${REUSABLE}@${pin}\n    with:\n      ref: ${ref ?? pin}\n` +
  (enforce === null ? "" : `      enforce: ${enforce}\n`);
const ciText = "name: ci\non: [push, pull_request]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";

const pack = (slug, kind, files, over = {}) => ({
  id: `example-org/${slug}`,
  slug,
  kind,
  sha: "a".repeat(40),
  dir: `extensions/example-org/${slug}`,
  workflowsAtPin: { ok: true, files: files.map((text, i) => ({ path: `.github/workflows/w${i}.yml`, text })) },
  ...over,
});

const ZERO = { "no-caller": 0, "not-enforcing": 0, "pin-too-old": 0 };
const nums = (o) => ({ ...ZERO, ...o });
const judgeIt = (packages, recorded = ZERO) => need("judgeConformanceCallers")({ packages, recorded, headTime: HEAD_TIME, commitTime, rulesAt, coreRules: CORE_RULES, ruleDays: RULE_DAYS });
const lines = (r) => r.findings.map((f) => `${f.kind} ${f.slug}`).sort();

describe("the caller rule over packs of every kind", () => {
  it("fails packs of each kind without a caller, and of a kind no list names", () => {
    const kinds = ["agent", "skill", "artifact", "connector", "made-up-kind", null];
    const r = judgeIt(kinds.map((k, i) => pack(`widget-${i}`, k, [ciText])));
    expect(lines(r)).toEqual(["caller-gap no-caller"]);
    expect(r.findings[0].message).toMatch(/6 pinned pack\(s\) have the gap no-caller/);
    for (let i = 0; i < kinds.length; i += 1) expect(r.findings[0].message).toContain(`example-org/widget-${i}`);
    expect(r.packs.every((p) => p.gaps.join() === "no-caller")).toBe(true);
  });

  it("passes a pack of each kind with an enforcing caller whose rules are complete", () => {
    const r = judgeIt(["agent", "skill", "artifact", "connector"].map((k, i) => pack(`gadget-${i}`, k, [ciText, callerText()])));
    expect(r.findings).toEqual([]);
    expect(r.packs.every((p) => p.gaps.length === 0)).toBe(true);
  });

  it("fails a caller that does not set enforce: true", () => {
    for (const enforce of ["false", null, '"true"', "${{ inputs.x }}"]) {
      const r = judgeIt([pack("sprocket-agent", "agent", [callerText({ enforce })])]);
      expect(lines(r), String(enforce)).toEqual(["caller-gap not-enforcing"]);
      expect(r.findings[0].message).toContain("example-org/sprocket-agent");
      expect(r.packs[0].gaps).toEqual(["not-enforcing"]);
    }
  });

  it("fails a caller whose pinned rules lack a rule core has had for more than 30 days, naming the rule and its last day", () => {
    const r = judgeIt([pack("lever-skill", "skill", [callerText({ pin: STALE })])]);
    expect(r.packs[0].gaps).toEqual(["pin-too-old"]);
    expect(lines(r)).toEqual(["caller-gap pin-too-old"]);
    const due = dayOf(HEAD_TIME - DAY);
    expect(r.findings[0].message).toContain(`The missing rule(s): ${LATE_RULE} (due ${due}).`);
    expect(r.packs[0].reason).toBe(`its pinned shared rules lack ${LATE_RULE} (due ${due})`);
  });

  it("finds both gaps of a caller that neither enforces nor is fresh", () => {
    const r = judgeIt([pack("crank-artifact", "artifact", [callerText({ pin: STALE, enforce: "false" })])]);
    expect(r.packs[0].gaps).toEqual(["not-enforcing", "pin-too-old"]);
  });

  it("does not count a job whose ref differs from its pin as a caller", () => {
    const r = judgeIt([pack("gear-artifact", "artifact", [callerText({ ref: STALE })])]);
    expect(r.packs[0].gaps).toEqual(["no-caller"]);
  });

  it("does not count a caller whose trigger skips some pull requests or pushes: no-caller, with the filter named in the report", () => {
    const cases = [
      ["pull_request paths", "on:\n  pull_request:\n    paths: [src/**]\n  push:\n    branches: [main]\n", /pull_request trigger has a `paths` filter/],
      ["push paths-ignore", "on:\n  pull_request:\n  push:\n    branches: [main]\n    paths-ignore: [docs/**]\n", /push trigger has a `paths-ignore` filter/],
      ["pull_request types: [labeled]", "on:\n  pull_request:\n    types: [labeled]\n  push:\n    branches: [main]\n", /`types` list that leaves out opened, synchronize, reopened/],
    ];
    for (const [name, on, why] of cases) {
      const r = judgeIt([pack("valve-agent", "agent", [callerText({ on })])]);
      expect(r.packs[0].gaps, name).toEqual(["no-caller"]);
      expect(r.packs[0].reason, name).toMatch(why);
      expect(lines(r), name).toEqual(["caller-gap no-caller"]);
    }
  });

  it("counts a caller whose pull_request types include the three defaults, and a caller with no reason when no caller job exists", () => {
    const on = "on:\n  pull_request:\n    types: [opened, synchronize, reopened, labeled]\n  push:\n    branches: [main]\n";
    expect(judgeIt([pack("pipe-agent", "agent", [callerText({ on })])]).findings).toEqual([]);
    const none = judgeIt([pack("pipe-agent", "agent", [ciText])]);
    expect(none.packs[0].gaps).toEqual(["no-caller"]);
    expect(none.packs[0].reason).toBeUndefined();
  });

  it("takes the best caller when a pack has several", () => {
    const r = judgeIt([pack("dual-agent", "agent", [callerText({ enforce: "false" }), callerText()])]);
    expect(r.findings).toEqual([]);
  });

  it("fails closed on a pinned commit that is not in core's history: a stated reason, never a pass, never excused by a number", () => {
    const r = judgeIt([pack("ghost-skill", "skill", [callerText({ pin: UNKNOWN })])], nums({ "pin-too-old": 1 }));
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
    expect(r.findings[0].message).toMatch(/not in core's history/);
    // the same with numbers that match what a readable pack would show
    const same = judgeIt([pack("ghost-skill", "skill", [callerText({ pin: UNKNOWN })])], nums({ "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 }));
    expect(same.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
  });

  it("fails closed on a pack whose workflows cannot be read, whatever the numbers", () => {
    const r = judgeIt([pack("lost-agent", "agent", [], { workflowsAtPin: { ok: false, reason: "cannot be listed" } })], nums({ "no-caller": 1 }));
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
  });
});

describe("the caller rule against the recorded numbers", () => {
  const packs = () => [pack("bolt-agent", "agent", []), pack("nut-artifact", "artifact", [callerText({ pin: STALE, enforce: "false" })])];

  it("passes when each count equals its number", () => {
    const r = judgeIt(packs(), { "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 });
    expect(r.findings).toEqual([]);
    expect(r.totals).toEqual({ "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 });
  });

  it("fails a count HIGHER than its number, naming the packs that have the gap", () => {
    const r = judgeIt(packs(), { "no-caller": 1, "not-enforcing": 0, "pin-too-old": 1 });
    expect(lines(r)).toEqual(["caller-gap not-enforcing"]);
    expect(r.findings[0].message).toContain("example-org/nut-artifact");
    expect(r.findings[0].message).toMatch(/records 0/);
    // a new pack without a caller
    const more = judgeIt([...packs(), pack("new-skill", "skill", [ciText])], { "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 });
    expect(lines(more)).toEqual(["caller-gap no-caller"]);
    expect(more.findings[0].message).toContain("example-org/new-skill");
  });

  it("fails a count LOWER than its number, with the message to lower it", () => {
    const r = judgeIt([pack("bolt-agent", "agent", [callerText()])], { "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0 });
    expect(lines(r)).toEqual(["caller-count-low no-caller"]);
    expect(r.findings[0].message).toMatch(/Lower the number "no-caller" to 0/);
  });

  it("states the limit: one pack fixed and another broken in the same change passes", () => {
    const r = judgeIt([pack("fixed-agent", "agent", [callerText()]), pack("broken-skill", "skill", [ciText])], { "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0 });
    expect(r.findings).toEqual([]);
  });
});

describe("parseConformanceCallerCounts", () => {
  it("reads { note, missing: { property: count } } as the three numbers and refuses what is not that", () => {
    const parse = need("parseConformanceCallerCounts");
    expect(parse(JSON.stringify({ note: "n", missing: { "no-caller": 3, "not-enforcing": 2, "pin-too-old": 0 } }))).toEqual({ "no-caller": 3, "not-enforcing": 2, "pin-too-old": 0 });
    const ok = { "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 };
    const withKey = (k, v) => JSON.stringify({ missing: { ...ok, [k]: v } });
    for (const bad of [
      "[]",
      "{}",
      '{"missing":[]}',
      '{"missing":{}}',
      '{"missing":{"no-caller":1,"not-enforcing":1}}',
      withKey("example-org/a-agent", 1),
      withKey("made-up", 1),
      withKey("no-caller", -1),
      withKey("no-caller", 1.5),
      withKey("no-caller", "3"),
      withKey("no-caller", null),
      '{"repositories":{"example-org/a-agent":["no-caller"]}}',
      "not json",
    ]) {
      expect(() => parse(bad), bad).toThrow();
    }
  });
});

// A git repository with committed files, under the system's temporary folder.
const dirs = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const git = (cwd, args, env = {}) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const makeRepo = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-conformance-callers-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "c"]);
  return dir;
};
const listText = (map) => `${JSON.stringify({ note: "n", missing: map })}\n`;

describe("checkConformanceCallerList — the recorded numbers against the base branch", () => {
  const repoWith = ({ base, head, script = "// the gate\n" }) => {
    const files = { [GATE_SRC]: script };
    if (base) files[LIST_FILE] = listText(base);
    const dir = makeRepo(files);
    if (head === null) fs.rmSync(path.join(dir, LIST_FILE), { force: true });
    else if (head) {
      fs.mkdirSync(path.dirname(path.join(dir, LIST_FILE)), { recursive: true });
      fs.writeFileSync(path.join(dir, LIST_FILE), typeof head === "string" ? head : listText(head));
    }
    return dir;
  };
  const check = (dir, env) => need("checkConformanceCallerList")({ repoRoot: dir, env: { EXTENSION_SUITE_GATE_BASE: "HEAD", ...env } });
  const N = { "no-caller": 5, "not-enforcing": 4, "pin-too-old": 3 };

  it("passes the base's numbers and numbers that went down", () => {
    expect(check(repoWith({ base: N, head: N })).ok).toBe(true);
    const r = check(repoWith({ base: N, head: { ...N, "no-caller": 2, "pin-too-old": 0 } }));
    expect(r.ok).toBe(true);
    expect(r.recorded).toEqual({ "no-caller": 2, "not-enforcing": 4, "pin-too-old": 0 });
  });

  it("fails a number grown against the base, each of the three", () => {
    for (const gap of Object.keys(N)) {
      const r = check(repoWith({ base: N, head: { ...N, [gap]: N[gap] + 1 } }));
      expect(r.ok, gap).toBe(false);
      expect(r.lines.join("\n")).toMatch(/GREW/);
      expect(r.lines.join("\n")).toContain(`${gap} (${N[gap]} -> ${N[gap] + 1})`);
    }
  });

  it("treats a base that holds neither the file nor this rule as the introducing change", () => {
    const r = check(repoWith({ base: null, head: N }));
    expect(r.ok).toBe(true);
    expect(r.status).toBe("introducing");
  });

  it("fails closed when the base holds this rule but no file, when the checkout's file is missing, and when it is the old list shape", () => {
    expect(check(repoWith({ base: null, head: N, script: "export const CONFORMANCE_CALLER_LIST_FILE = 'x';\n" })).ok).toBe(false);
    expect(check(repoWith({ base: N, head: null })).ok).toBe(false);
    expect(check(repoWith({ base: N, head: '{"note":"n","repositories":{"example-org/a-agent":["no-caller"]}}' })).ok).toBe(false);
  });
});

describe("checkConformanceCallerList — a push is compared with the previous tip of the pushed branch", () => {
  const N = { "no-caller": 5, "not-enforcing": 4, "pin-too-old": 3 };
  // Two commits: `before` holds `base`, HEAD holds `head`. Returns the repository and the commit ids.
  const twoCommits = ({ base, head }) => {
    const dir = makeRepo({ [GATE_SRC]: "// the gate\n", [LIST_FILE]: listText(base) });
    const before = git(dir, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(dir, LIST_FILE), listText(head));
    git(dir, ["commit", "-q", "--allow-empty", "-am", "head"]);
    return { dir, before };
  };
  const eventFile = (payload) => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ext-conformance-event-")), "event.json");
    dirs.push(path.dirname(f));
    fs.writeFileSync(f, typeof payload === "string" ? payload : JSON.stringify(payload));
    return f;
  };
  const push = (dir, payload, extra = {}) =>
    need("checkConformanceCallerList")({
      repoRoot: dir,
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: payload === null ? path.join(dir, "no-such-event.json") : eventFile(payload), FLOOR_BASE_FETCH: "0", ...extra },
    });

  it("fails a push whose head raised a number against `before`", () => {
    const { dir, before } = twoCommits({ base: N, head: { ...N, "not-enforcing": 5 } });
    const r = push(dir, { before });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/GREW/);
    expect(r.lines.join("\n")).toContain("not-enforcing (4 -> 5)");
  });

  it("passes a push that lowered a number", () => {
    const { dir, before } = twoCommits({ base: N, head: { ...N, "no-caller": 1 } });
    const r = push(dir, { before });
    expect(r.ok).toBe(true);
    expect(r.status).toBe("held");
  });

  it("fails closed on a push with an unreadable or unparsable event file", () => {
    const { dir } = twoCommits({ base: N, head: N });
    for (const payload of [null, "not json", ""]) {
      const r = push(dir, payload);
      expect(r.ok, String(payload)).toBe(false);
      expect(r.lines.join("\n")).toMatch(/event file/);
    }
    expect(need("checkConformanceCallerList")({ repoRoot: dir, env: { GITHUB_EVENT_NAME: "push" } }).ok).toBe(false);
  });

  it("fails closed on a push whose `before` is missing or is not a 40-hex commit id", () => {
    const { dir, before } = twoCommits({ base: N, head: N });
    for (const payload of [{}, { before: null }, { before: 7 }, { before: "main" }, { before: before.slice(0, 12) }, { before: `${before}0` }, { before: `-${before.slice(1)}` }]) {
      const r = push(dir, payload);
      expect(r.ok, JSON.stringify(payload)).toBe(false);
      expect(r.lines.join("\n")).toMatch(/"before" of the event file is missing or is not a 40-hex commit id/);
    }
  });

  it("fails closed when `before` cannot be resolved, also after the fetch", () => {
    const { dir } = twoCommits({ base: N, head: N });
    const unknown = "9c".repeat(20);
    const off = push(dir, { before: unknown });
    expect(off.ok).toBe(false);
    expect(off.lines.join("\n")).toMatch(/not in this checkout/);
    expect(off.lines.join("\n")).toMatch(/switched off/);
    let asked = null;
    const r = need("checkConformanceCallerList")({
      repoRoot: dir,
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventFile({ before: unknown }) },
      fetch: ({ sha }) => ((asked = sha), { ok: false, reason: "the remote has no such commit" }),
    });
    expect(asked).toBe(unknown);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/the remote has no such commit/);
  });

  it("fetches a `before` that a shallow checkout does not hold, then compares", () => {
    const { dir, before } = twoCommits({ base: N, head: { ...N, "pin-too-old": 4 } });
    const clone = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ext-conformance-clone-")), "w");
    dirs.push(path.dirname(clone));
    git(os.tmpdir(), ["clone", "-q", "--depth=1", `file://${dir}`, clone]);
    expect(() => git(clone, ["rev-parse", "--verify", `${before}^{commit}`])).toThrow();
    const r = need("checkConformanceCallerList")({
      repoRoot: clone,
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventFile({ before }) },
      fetch: () => (git(clone, ["fetch", "-q", "--depth=1", "origin", before]), { ok: true }),
    });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("pin-too-old (3 -> 4)");
  });

  it("passes with a stated line when `before` is all zeros (a new branch has no previous tip)", () => {
    const { dir } = twoCommits({ base: N, head: { ...N, "no-caller": 9 } });
    const r = push(dir, { before: "0".repeat(40) });
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toMatch(/no previous tip/);
    expect(r.lines.join("\n")).toMatch(/not compared with a base/);
  });

  it("a pull request run still uses the pull request base, not the event file", () => {
    const { dir, before } = twoCommits({ base: N, head: { ...N, "no-caller": 6 } });
    git(dir, ["update-ref", "refs/remotes/origin/main", before]);
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", FLOOR_BASE_FETCH: "0", GITHUB_EVENT_PATH: eventFile("not json") };
    const r = need("checkConformanceCallerList")({ repoRoot: dir, env });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('against the base "origin/main"');
    expect(r.lines.join("\n")).toContain("no-caller (5 -> 6)");
    const named = need("checkConformanceCallerList")({ repoRoot: dir, env: { GITHUB_EVENT_NAME: "push", EXTENSION_SUITE_GATE_BASE: before, GITHUB_EVENT_PATH: eventFile("not json") } });
    expect(named.ok).toBe(false);
    expect(named.lines.join("\n")).toContain("no-caller (5 -> 6)");
  });

  it("a local run or a manual dispatch still compares nothing and says so in one line", () => {
    const { dir } = twoCommits({ base: N, head: { ...N, "no-caller": 9 } });
    for (const env of [{}, { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: eventFile("not json") }]) {
      const r = need("checkConformanceCallerList")({ repoRoot: dir, env });
      expect(r.ok).toBe(true);
      expect(r.status).toBe("no-base");
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toMatch(/is not compared with a base on this run/);
    }
  });
});

describe("readCommitTime — a commit's date from core's own git history", () => {
  it("reads the committer date of a commit in the history, and refuses one that is not there after the fetch", () => {
    const read = need("readCommitTime");
    const dir = makeRepo({ "a.txt": "a\n" });
    const sha = git(dir, ["rev-parse", "HEAD"]);
    const want = Number(git(dir, ["show", "-s", "--format=%ct", sha]));
    expect(read({ repoRoot: dir, sha, fetch: () => ({ ok: false, reason: "no fetch here" }) })).toEqual({ ok: true, time: want });
    let fetched = 0;
    const missing = read({ repoRoot: dir, sha: UNKNOWN, fetch: () => ((fetched += 1), { ok: false, reason: "the remote has no such commit" }) });
    expect(fetched).toBe(1);
    expect(missing.ok).toBe(false);
    expect(missing.reason).toMatch(/not in core's history/);
    expect(missing.reason).toMatch(/the remote has no such commit/);
    expect(read({ repoRoot: dir, sha: "abc", fetch: () => ({ ok: true }) }).ok).toBe(false);
  });
});

describe("checkConformanceCallers — the rule as the gate runs it", () => {
  const gateRepo = (map) => makeRepo({ [GATE_SRC]: "// the gate\n", [LIST_FILE]: listText(map) });
  const reads = (map) => ({ pkgDir }) => map[path.basename(pkgDir)] ?? { ok: true, files: [] };
  const files = (...texts) => ({ ok: true, files: texts.map((text, i) => ({ path: `.github/workflows/w${i}.yml`, text })) });
  const p = (slug, kind) => ({ id: `example-org/${slug}`, slug, kind, sha: "a".repeat(40), dir: `extensions/example-org/${slug}` });
  const run = (o) => need("checkConformanceCallers")({ env: {}, packRoot: "/root", commitTime: (sha) => (sha === "HEAD" ? { ok: true, time: HEAD_TIME } : commitTime(sha)), rulesAt, ruleDays: RULE_DAYS, ...o });

  it("judges every pack against the numbers and counts per kind and per missing property", () => {
    const r = run({
      packages: [p("a-agent", "agent"), p("b-skill", "skill"), p("c-artifact", "artifact"), p("d-connector", "connector")],
      gateRoot: gateRepo({ "no-caller": 1, "not-enforcing": 1, "pin-too-old": 1 }),
      read: reads({ "b-skill": files(callerText()), "c-artifact": files(callerText({ pin: STALE, enforce: "false" })), "d-connector": files(callerText({ pin: STALE })) }),
    });
    expect(r.findings.map((f) => `${f.kind} ${f.slug}`)).toEqual(["caller-gap pin-too-old"]);
    expect(r.findings[0].message).toContain("example-org/d-connector");
    expect(r.totals).toEqual({ "no-caller": 1, "not-enforcing": 1, "pin-too-old": 2 });
    expect(r.counts).toEqual({
      agent: { packs: 1, fulfilled: 0, "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0, unreadable: 0 },
      artifact: { packs: 1, fulfilled: 0, "no-caller": 0, "not-enforcing": 1, "pin-too-old": 1, unreadable: 0 },
      connector: { packs: 1, fulfilled: 0, "no-caller": 0, "not-enforcing": 0, "pin-too-old": 1, unreadable: 0 },
      skill: { packs: 1, fulfilled: 1, "no-caller": 0, "not-enforcing": 0, "pin-too-old": 0, unreadable: 0 },
    });
  });

  it("prints each unread caller once even when another caller fulfills the pack", () => {
    const print = need("printConformanceCallers");
    const value = "::warning::first\n::error::second";
    const workflow = callerText() +
      callerJobText("first", `if: ${JSON.stringify(value)}`, { enforce: "false" }) +
      callerJobText("second", "if: " + "x".repeat(1000)) +
      callerJobText("read", "if: github.ref_name == 'main'");
    const filtered = ifCallerText("if: always()").replace(ON_BOTH, "on: [push]\n");
    const r = run({
      packages: [p("a-agent", "agent")],
      gateRoot: gateRepo(ZERO),
      read: reads({ "a-agent": files(filtered, workflow) }),
    });
    expect(r.findings).toEqual([]);
    expect(r.totals).toEqual(ZERO);
    expect(r.counts.agent).toEqual({ packs: 1, fulfilled: 1, ...ZERO, unreadable: 0 });
    const output = [];
    print(r, (line) => output.push(line));
    const notes = output.filter((line) => line.includes("if: not read"));
    expect(notes).toHaveLength(2);
    const prefix = '  - "example-org/a-agent" ".github/workflows/w1.yml"';
    expect(notes[0]).toBe(`${prefix} "first" if: not read ${JSON.stringify(value)}`);
    expect(notes[1]).toBe(`${prefix} "second" if: not read "${"x".repeat(199)}…`);
  });

  it("fails every pack when core's HEAD date cannot be read", () => {
    const r = run({
      packages: [p("a-agent", "agent")],
      gateRoot: gateRepo({ "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0 }),
      read: reads({}),
      commitTime: () => ({ ok: false, reason: "no history" }),
    });
    expect(r.findings.map((f) => f.kind)).toContain("caller-head-date");
  });

  it("fails on a number grown against the base, besides judging the packs", () => {
    const dir = gateRepo({ "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0 });
    fs.writeFileSync(path.join(dir, LIST_FILE), listText({ "no-caller": 2, "not-enforcing": 0, "pin-too-old": 0 }));
    const r = run({ packages: [p("a-agent", "agent"), p("b-skill", "skill")], gateRoot: dir, env: { EXTENSION_SUITE_GATE_BASE: "HEAD" }, read: reads({}) });
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-list"]);
    expect(r.findings[0].message).toContain("no-caller (1 -> 2)");
  });

  it("fails an unreadable pin even when the numbers match", () => {
    const r = run({
      packages: [p("a-agent", "agent")],
      gateRoot: gateRepo({ "no-caller": 0, "not-enforcing": 0, "pin-too-old": 0 }),
      read: reads({ "a-agent": files(callerText({ pin: UNKNOWN })) }),
    });
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
  });
});

describe("the committed numbers and the rule's text", () => {
  it("the committed file holds the three numbers and names no repository or package of the organisation", () => {
    const parse = need("parseConformanceCallerCounts");
    const raw = fs.readFileSync(path.join(REPO_ROOT, LIST_FILE), "utf8");
    const doc = JSON.parse(raw);
    expect(Object.keys(doc)).toEqual(["note", "missing"]);
    expect(Object.keys(doc.missing)).toEqual(["no-caller", "not-enforcing", "pin-too-old"]);
    const counts = parse(raw);
    for (const n of Object.values(counts)) expect(Number.isInteger(n) && n >= 0).toBe(true);
    expect(raw).not.toMatch(/cinatra-ai\//);
    expect(raw).not.toMatch(/[a-z0-9-]+-(agent|skill|artifact|connector)\b/);
    expect(fs.existsSync(path.join(REPO_ROOT, "scripts/ci/connector-conformance-caller-baseline.json"))).toBe(false);
  });
});

describe("main — the caller rule in the gate process", () => {
  // A pack that is no repository of its own: its pinned commit is unknown, so its workflows cannot be read.
  const fixture = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ext-conformance-callers-main-"));
    dirs.push(root);
    const dir = path.join(root, "extensions", "example-org", "widget-agent");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@example-org/widget-agent", version: "0.0.0", cinatra: { kind: "agent" } }));
    return root;
  };
  const gateProcess = (root, ...args) =>
    spawnSync(process.execPath, [path.join(REPO_ROOT, GATE_SRC), ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, EXTENSION_SUITE_JOBS: "1", GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "push", EXTENSION_SUITE_GATE_BASE: "", FLOOR_BASE_FETCH: "0" },
    });

  it("--list prints the verdict as information and exits 0", () => {
    const r = gateProcess(fixture(), "--list");
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toMatch(/CONFORMANCE CALLERS \(cinatra#3828\): 1 pinned pack\(s\)/);
    expect(out).toMatch(/example-org\/widget-agent — UNREADABLE: the checkout's own repository identity could not be established/);
    expect(r.status, out).toBe(0);
  });

  it("the judging run fails on an unreadable pack of any kind, naming it in an error line", () => {
    const r = gateProcess(fixture());
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toMatch(/::error title=extension-suite-gate::example-org\/widget-agent: the workflows of this pack at its pinned commit cannot be read/);
    expect(r.status, out).toBe(1);
  });
});

// A caller job's `if:` (cinatra#3828): a job whose `if` can keep it from running for a pull request or
// for a push to the default branch does not enforce. Unread conditions are reported separately.
const callerJobText = (id, ifLine, { enforce = "true", pin = FRESH } = {}) =>
  `  ${id}:\n${ifLine === null ? "" : `    ${ifLine}\n`}    uses: ${REUSABLE}@${pin}\n    with:\n      ref: ${pin}\n      enforce: ${enforce}\n`;
const ifCallerText = (ifLine, opts) => `name: conformance\n${ON_BOTH}jobs:\n${callerJobText("conformance", ifLine, opts)}`;
const ifVerdict = (ifLine, opts) => judgeIt([pack("lever-agent", "agent", [ifCallerText(ifLine, opts)])]);

describe("the caller rule reads a caller job's `if`", () => {
  const SKIPPED = [
    ["an if of the YAML boolean false", "if: false", "pull_request and push"],
    ["an if of the string false", 'if: "false"', "pull_request and push"],
    ["an if of the expression false", "if: ${{ false }}", "pull_request and push"],
    ["an if that holds for push only", "if: github.event_name == 'push'", "pull_request"],
    ["an if that holds for pull_request only", "if: ${{ github.event_name == 'pull_request' }}", "push"],
    ["an if with the string on the left", `if: "'push' == github.event_name"`, "pull_request"],
    ["an if that excludes pull_request", "if: github.event_name != 'pull_request'", "pull_request"],
    ["an if that excludes both", "if: github.event_name != 'push' && github.event_name != 'pull_request'", "pull_request and push"],
    ["an if that names two other events", "if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'", "pull_request and push"],
    ["an if that compares in another case", "if: github.event_name == 'PUSH'", "pull_request"],
    ["the default ref", "if: github.ref == 'refs/heads/main'", "pull_request"],
    ["excluding the default ref", "if: github.ref != 'refs/heads/main'", "push"],
    ["the default ref on the left", `if: "'refs/heads/main' == github.ref"`, "pull_request"],
    ["excluding the default ref on the left", `if: "'refs/heads/main' != github.ref"`, "push"],
    ["the default ref name", "if: github.ref_name == 'main'", "pull_request"],
    ["excluding the default ref name", "if: github.ref_name != 'main'", "push"],
    ["the default name on the left", `if: "'main' == github.ref_name"`, "pull_request"],
    ["excluding the default name on the left", `if: "'main' != github.ref_name"`, "push"],
    ["push and the default ref", "if: github.event_name == 'push' && github.ref == 'refs/heads/main'", "pull_request"],
    ["pull request or another ref", "if: github.event_name == 'pull_request' || github.ref_name != 'main'", "push"],
    ["conflicting refs", "if: github.ref == 'refs/heads/main' && github.ref_name != 'main'", "pull_request and push"],
  ];
  it.each(SKIPPED)("%s: the job is not an enforcing caller, and the report says which events", (label, ifLine, events) => {
    const r = ifVerdict(ifLine);
    expect(lines(r), label).toEqual(["caller-gap not-enforcing"]);
    expect(r.packs[0].gaps, label).toEqual(["not-enforcing"]);
    expect(r.packs[0].reason, label).toBe(`its job has an \`if:\` that does not hold for ${events}, so the job is skipped`);
  });

  const HOLDS = [
    ["no if", null],
    ["an if of true", "if: true"],
    ["an if of the expression true", "if: ${{ true }}"],
    ["an if that excludes only schedule", "if: github.event_name != 'schedule'"],
    ["an if that names both events", "if: github.event_name == 'push' || github.event_name == 'pull_request'"],
    ["an if that excludes two other events", "if: github.event_name != 'schedule' && github.event_name != 'workflow_dispatch'"],
    ["an if with the string on the left that excludes schedule", `if: "'schedule' != github.event_name"`],
  ];
  // red-first-pin: no if: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if of true: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if of the expression true: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if that excludes only schedule: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if that names both events: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if that excludes two other events: an if that holds for every pull request and every push is an enforcing caller
  // red-first-pin: an if with the string on the left that excludes schedule: an if that holds for every pull request and every push is an enforcing caller
  it.each(HOLDS)("%s: an if that holds for every pull request and every push is an enforcing caller", (label, ifLine) => {
    const r = ifVerdict(ifLine);
    expect(r.findings, label).toEqual([]);
    expect(r.packs[0].gaps, label).toEqual([]);
    expect(r.packs[0].reason, label).toBeUndefined();
  });

  const UNREAD = [
    "if: github.ref == 'refs/heads/dev'",
    "if: github.ref_name != 'dev'",
    "if: github.event_name == 'push' && github.ref == 'refs/heads/dev'",
    "if: github.ref_name == 'main' || github.ref_name == 'dev'",
    "if: github.actor != 'dependabot[bot]'",
    "if: always()",
    'if: "!cancelled()"',
    "if: success()",
    "if: ${{ vars.RUN_CONFORMANCE == 'yes' }}",
    "if: needs.setup.outputs.run == 'true'",
    "if: (github.event_name == 'push')",
    `if: "!(github.event_name == 'pull_request')"`,
    "if: false || github.event_name == 'push'",
    "if: contains(github.event_name, 'push')",
    "if: 0",
    "if:",
  ];
  it.each(UNREAD)("reports an unread condition without changing the verdict for %s", (ifLine) => {
    const r = ifVerdict(ifLine);
    expect(r.findings).toEqual([]);
    expect(r.packs[0].gaps).toEqual([]);
    expect(r.unreadIfs).toEqual([
      { pack: "example-org/lever-agent", file: ".github/workflows/w0.yml", job: "conformance", value: parseYaml(ifLine).if },
    ]);
  });

  // red-first-pin: a caller that is skipped by its if and also sets enforce: false has the one gap not-enforcing
  it("a caller that is skipped by its if and also sets enforce: false has the one gap not-enforcing", () => {
    const r = ifVerdict("if: false", { enforce: "false" });
    expect(r.packs[0].gaps).toEqual(["not-enforcing"]);
  });

  // red-first-pin: a pack with a skipped caller job and an enforcing one takes the best caller
  it("a pack with a skipped caller job and an enforcing one takes the best caller", () => {
    const job = (id, ifLine) => `  ${id}:\n${ifLine}    uses: ${REUSABLE}@${FRESH}\n    with:\n      ref: ${FRESH}\n      enforce: true\n`;
    const text = `name: conformance\n${ON_BOTH}jobs:\n${job("skipped", "    if: false\n")}${job("runs", "")}`;
    const r = judgeIt([pack("lever-agent", "agent", [text])]);
    expect(r.findings).toEqual([]);
    expect(r.packs[0].gaps).toEqual([]);
  });

  it("a skipped caller does not hide a stale pin: both gaps are found", () => {
    const r = judgeIt([pack("lever-agent", "agent", [ifCallerText("if: false", { pin: STALE })])]);
    expect(r.packs[0].gaps, "a skipped caller with a stale pin").toEqual(["not-enforcing", "pin-too-old"]);
  });

  // red-first-pin: a caller workflow whose trigger lacks pull_request or push has no caller
  it("a caller workflow whose trigger lacks pull_request or push has no caller (the trigger is read already)", () => {
    for (const on of ["on:\n  workflow_dispatch:\n", "on:\n  schedule:\n    - cron: '0 3 * * 1'\n", "on:\n  pull_request:\n", "on:\n  push:\n    branches: [main]\n"]) {
      const r = judgeIt([pack("lever-agent", "agent", [callerText({ on })])]);
      expect(r.packs[0].gaps, on).toEqual(["no-caller"]);
    }
  });
});

// The lexical rules of the `if` reader are GitHub's (cinatra#3828): the keywords true and false, the
// context name and the compared strings in any case, white space free around operators and inside
// `${{ }}`, an operator inside a quoted string is no operator. Each row: the YAML text of the `if`,
// what GitHub reads (does the job run for a pull request, does it run for a push), and the rule's
// reading follows from it: a job that does not run for both is `not-enforcing`.
describe("the caller rule's reading of an `if` follows GitHub's lexical rules", () => {
  const T = true;
  const F = false;
  const READ = [
    ["the YAML boolean FALSE", "if: FALSE", F, F],
    ["the YAML boolean False", "if: False", F, F],
    ["the string FALSE", 'if: "FALSE"', F, F],
    ["the string False", 'if: "False"', F, F],
    ["the string false padded with spaces", 'if: "  false  "', F, F],
    ["the expression ${{ FALSE }}", "if: ${{ FALSE }}", F, F],
    ["the quoted expression ${{ FALSE }}", 'if: "${{ FALSE }}"', F, F],
    ["the expression ${{false}} without spaces", "if: ${{false}}", F, F],
    ["the expression ${{   False   }} with wide spaces", "if: ${{   False   }}", F, F],
    ["a folded block scalar of false", "if: >-\n      false", F, F],
    ["a literal block scalar of False", "if: |\n      False", F, F],
    ["the YAML boolean TRUE", "if: TRUE", T, T],
    ["the string TRUE", 'if: "TRUE"', T, T],
    ["the expression ${{ TRUE }}", "if: ${{ TRUE }}", T, T],
    ["GITHUB.EVENT_NAME in capitals", "if: GITHUB.EVENT_NAME == 'push'", F, T],
    ["GitHub.Event_Name in mixed case", "if: GitHub.Event_Name != 'schedule'", T, T],
    ["the string on the left in capitals", `if: "'PULL_REQUEST' == GITHUB.event_name"`, T, F],
    ["a compared string of another case", "if: github.event_name == 'Pull_Request'", T, F],
    ["no space around ==", "if: github.event_name=='push'", F, T],
    ["wide space around !=", "if: github.event_name   !=   'push'", T, F],
    ["mixed case ref", "if: ${{ GitHub.REF=='Refs/Heads/MAIN' }}", F, T],
    ["mixed case ref name", "if: GITHUB.Ref_Name   !=   'MaIn'", T, F],
    ["and binds before or", "if: github.event_name=='pull_request'||github.ref=='refs/heads/main'&&github.ref_name=='main'", T, T],
    ["no space around ||", "if: github.event_name=='push'||github.event_name=='pull_request'", T, T],
    ["no space around &&", "if: github.event_name!='push'&&github.event_name!='pull_request'", F, F],
    ["wide space inside the braces of a comparison", "if: ${{   github.event_name == 'push'   }}", F, T],
    ["|| inside a quoted string is no operator", "if: github.event_name == 'a||b'", F, F],
    ["&& inside a quoted string is no operator", "if: github.event_name == 'a&&b' || github.event_name == 'push'", F, T],
    ["|| inside a quoted string, compared the other way round", `if: "'a||b' != github.event_name"`, T, T],
  ];
  it("each form of the table is read as GitHub reads it: a job that does not run for both events is not enforcing", () => {
    for (const [label, ifLine, pullRequest, push] of READ) {
      const runs = pullRequest && push;
      const r = ifVerdict(ifLine);
      expect(lines(r), label).toEqual(runs ? [] : ["caller-gap not-enforcing"]);
      expect(r.unreadIfs, label).toEqual([]);
      expect(r.packs[0].gaps, label).toEqual(runs ? [] : ["not-enforcing"]);
      const left = [pullRequest ? null : "pull_request", push ? null : "push"].filter(Boolean).join(" and ");
      expect(r.packs[0].reason, label).toBe(runs ? undefined : `its job has an \`if:\` that does not hold for ${left}, so the job is skipped`);
    }
  });

  // The forms GitHub reads that this rule does not: the job counts as running (next stage), or GitHub
  // refuses the workflow (no, off and n are no expression) and there is nothing to judge.
  const UNREAD_BUT_VALID_OR_REFUSED = [
    ["no, which the YAML reader gives as a string and GitHub refuses", "if: no"],
    ["off, a string for the YAML reader that GitHub refuses", "if: off"],
    ["the quoted string n, which GitHub refuses", 'if: "n"'],
    ["an indexed context, which GitHub reads as the event name", "if: github['event_name'] == 'push'"],
    ["a compared string with an escaped quote", "if: github.event_name == 'it''s'"],
  ];
  it("the forms GitHub reads that this rule does not count as running, and a refused spelling is not judged", () => {
    for (const [label, ifLine] of UNREAD_BUT_VALID_OR_REFUSED) {
      const r = ifVerdict(ifLine);
      expect(r.findings, label).toEqual([]);
      expect(r.packs[0].gaps, label).toEqual([]);
      expect(r.unreadIfs, label).toEqual([
        { pack: "example-org/lever-agent", file: ".github/workflows/w0.yml", job: "conformance", value: parseYaml(ifLine).if },
      ]);
    }
  });

  // red-first-pin: the YAML reader of the gate gives booleans for the three spellings of true and false and strings for the others
  it("the YAML reader of the gate gives booleans for the three spellings of true and false and strings for the others", () => {
    const read = (text) => parseYaml(`if: ${text}\n`, { logLevel: "error" }).if;
    for (const [text, value] of [
      ["false", false], ["False", false], ["FALSE", false], ["true", true], ["True", true], ["TRUE", true],
      ["no", "no"], ["No", "No"], ["NO", "NO"], ["off", "off"], ["Off", "Off"], ["n", "n"], ["yes", "yes"], ["on", "on"],
      ['"false"', "false"], ['"FALSE"', "FALSE"], ["'False'", "False"], ['"no"', "no"],
    ]) {
      expect(read(text), text).toBe(value);
    }
  });
});

// The age of a caller is the age of the rule it lacks (cinatra#3828), not the age of its pinned commit.
describe("a caller is too old by the rule it lacks, not by the calendar", () => {
  const at = (day) => Date.parse(`${day}T12:00:00Z`) / 1000;
  const PIN = "7a".repeat(20);
  const STEP_RULE = "roles.step-screen-component-declared";
  const LAST_DAY = "2026-12-16";
  const ANY_LATER_TIME = at("2100-01-01");
  // Core's real rules and their real days up to LAST_DAY, so that a rule that comes later does not move
  // the verdicts below; the pinned commit has every rule that came up to 2026-12-04.
  const real = async () => {
    const rules = await import("../../extensions/lib/conformance-rules.mjs");
    expect(rules.RULE_DAYS, "the shared rules carry RULE_DAYS").toBeTypeOf("object");
    const days = Object.entries(rules.RULE_DAYS).filter(([day]) => day <= LAST_DAY);
    return {
      allDays: rules.RULE_DAYS,
      allRules: need("readSharedRules")({ repoRoot: REPO_ROOT, sha: "HEAD" }),
      ruleDays: Object.fromEntries(days),
      core: { names: new Set(days.flatMap(([, names]) => names)) },
      pinned: new Set(days.filter(([day]) => day <= "2026-12-04").flatMap(([, names]) => names)),
    };
  };
  const judgeAt = (day, { core, pinned, ruleDays, pinDay = "2026-12-04", rules }) =>
    need("judgeConformanceCallers")({
      packages: [pack("wheel-agent", "agent", [callerText({ pin: PIN })])],
      recorded: ZERO,
      headTime: at(day),
      commitTime: () => ({ ok: true, time: at(pinDay) }),
      rulesAt: rules ?? (() => ({ ok: true, names: pinned })),
      coreRules: core,
      ruleDays,
    });

  it("a pin of 2026-12-04 passes on 2027-01-03 and until 2027-01-14, and fails on 2027-01-15 for the rule of 2026-12-15", async () => {
    const { ruleDays, core, pinned } = await real();
    for (const day of ["2027-01-03", "2027-01-04", "2027-01-14"]) expect(judgeAt(day, { core: core.names, pinned, ruleDays }).findings, day).toEqual([]);
    const late = judgeAt("2027-01-15", { core: core.names, pinned, ruleDays });
    expect(lines(late)).toEqual(["caller-gap pin-too-old"]);
    expect(late.findings[0].message).toContain(`${STEP_RULE} (due 2027-01-14)`);
  });

  it("an old pinned commit that lacks no rule is in time", async () => {
    const { ruleDays, core } = await real();
    expect(judgeAt("2030-01-01", { core: core.names, pinned: core.names, ruleDays, pinDay: "2026-12-04" }).findings).toEqual([]);
  });

  it("each shared rule of core has one readable day, and each name in RULE_DAYS is a rule of core", async () => {
    const { allDays, allRules } = await real();
    expect(allRules.ok, allRules.reason).toBe(true);
    const dated = Object.values(allDays).flat();
    const { undated } = need("ruleDueDays")({ names: allRules.names, ruleDays: allDays, headTime: ANY_LATER_TIME });
    expect(undated, "add each of these rules to RULE_DAYS of packages/extensions/check/src/conformance-rules.mjs, once, under the UTC day it came to core's main").toEqual([]);
    expect(dated.filter((name) => !allRules.names.has(name)), "remove each of these names from RULE_DAYS of packages/extensions/check/src/conformance-rules.mjs: core has no such rule").toEqual([]);
  });

  it("fails closed on a rule with no day, a day that is none, a day given twice and a day after core's commit", () => {
    const days = { "2026-12-01": ["a.good", "a.twice"], "2026-12-02": ["a.twice"], "2026-02-30": ["a.no-day"], soon: ["a.word"], "2027-06-01": ["a.later"] };
    const core = new Set(["a.good", "a.twice", "a.no-day", "a.word", "a.later", "a.missing"]);
    const r = judgeAt("2027-01-01", { core, pinned: core, ruleDays: days });
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-rule-day"]);
    expect(r.findings[0].message).toContain("5 shared rule(s) have no readable day");
    for (const name of ["a.later", "a.missing", "a.no-day", "a.twice", "a.word"]) expect(r.findings[0].message).toContain(name);
    expect(r.findings[0].message).not.toContain("a.good");
    expect(r.findings[0].message).toContain("What to add: in RULE_DAYS, list each of these names once");
    expect(r.findings[0].message).toContain('as "YYYY-MM-DD": ["a.later"]');
  });

  it("fails closed on a pinned commit whose shared rules cannot be read: unreadable, never a pass", () => {
    const r = judgeAt("2027-01-01", { core: new Set(["a.good"]), ruleDays: { "2026-12-01": ["a.good"] }, rules: () => ({ ok: false, reason: "the shared rules cannot be read" }) });
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
    expect(r.findings[0].message).toContain("the shared rules cannot be read");
  });

  it("reads the rules of a commit from core's history, and fails on a commit that lacks a rule file or names no rule", () => {
    const read = need("readSharedRules");
    const [rulesFile, checkFile] = gate.SHARED_RULE_FILES;
    const rulesText = 'export const MADE_UP_RULES = Object.freeze({\n  // "a.comment"\n  one: "a.one",\n});\nexport const DAYS = { "2026-12-01": ["a.only-a-day"] };\n';
    const dir = makeRepo({ [rulesFile]: rulesText, [checkFile]: 'push({\n  rule: "a.two",\n});\n// rule: "a.in-a-comment"\n' });
    const full = git(dir, ["rev-parse", "HEAD"]);
    expect([...read({ repoRoot: dir, sha: full }).names].sort()).toEqual(["a.one", "a.two"]);
    git(dir, ["rm", "-q", checkFile]);
    git(dir, ["commit", "-q", "-m", "without the check"]);
    const without = read({ repoRoot: dir, sha: git(dir, ["rev-parse", "HEAD"]) });
    expect(without.ok).toBe(false);
    expect(without.reason).toContain(checkFile);
    const empty = makeRepo({ [rulesFile]: "export {};\n", [checkFile]: "export {};\n" });
    expect(read({ repoRoot: empty, sha: "HEAD" })).toMatchObject({ ok: false, reason: expect.stringContaining("name no rule") });
  });

  it("reads only direct values of frozen rule maps in declarations, assignments and class fields", () => {
    const names = need("ruleNamesIn");
    const text = `const FIRST_RULES = Object.freeze({ one: ("first"), nested: { key: "ignored" }, make: () => ({ key: "ignored" }) });
SECOND_RULES = Object.freeze({ two: (ok ? "second" : "other") });
class Example { static THIRD_RULES = Object.freeze({ three: "third" }); }
`;
    expect([...names(text)].sort()).toEqual(["first", "other", "second", "third"]);
  });

  it("reads a rule name in either quotes from the syntax tree", () => {
    const names = need("ruleNamesIn");
    const text = `export const SOME_RULES = Object.freeze({ one: 'a.single', two: \`a.template\` });
push({ rule: 'a.pushed' }); push({ "rule": "a.quoted-key" }); push({ rule: bad ? 'a.when' : "a.else" });
const note = 'rule: "a.in-a-string"'; // rule: "a.in-a-comment"
`;
    expect([...names(text)].sort()).toEqual(["a.else", "a.pushed", "a.quoted-key", "a.single", "a.template", "a.when"]);
  });

  it("reads the package rules file at a commit whose old rules file imports it, and fails when it is not there", () => {
    const read = need("readSharedRules");
    const [rulesFile, checkFile] = gate.SHARED_RULE_FILES;
    const moved = gate.PACKAGE_RULES_FILE;
    const reExport = `export * from "../../../${moved}";\n`;
    const dir = makeRepo({ [rulesFile]: reExport, [checkFile]: "export {};\n", [moved]: 'export const MOVED_RULES = Object.freeze({ one: "a.moved" });\n' });
    expect([...read({ repoRoot: dir, sha: git(dir, ["rev-parse", "HEAD"]) }).names]).toEqual(["a.moved"]);
    git(dir, ["rm", "-q", moved]);
    git(dir, ["commit", "-q", "-m", "without the package file"]);
    const without = read({ repoRoot: dir, sha: git(dir, ["rev-parse", "HEAD"]) });
    expect(without.ok).toBe(false);
    expect(without.reason).toContain(moved);
  });

  it.each([
    ["a re-export in double quotes", (s) => `export * from "${s}";\n`],
    ["a re-export in single quotes", (s) => `export * from '${s}';\n`],
    ["a named re-export over two lines", (s) => `export {\n  MOVED_RULES,\n} from '${s}';\n`],
    ["an import", (s) => `  import { MOVED_RULES } from '${s}';\nexport { MOVED_RULES };\n`],
  ])("reads the package rules file through %s", (_name, line) => {
    const read = need("readSharedRules");
    const [rulesFile, checkFile] = gate.SHARED_RULE_FILES;
    const moved = gate.PACKAGE_RULES_FILE;
    const dir = makeRepo({ [rulesFile]: line(`../../../${moved}`), [checkFile]: 'push({ rule: "a.check" });\n', [moved]: 'export const MOVED_RULES = Object.freeze({ one: "a.moved" });\n' });
    expect([...read({ repoRoot: dir, sha: git(dir, ["rev-parse", "HEAD"]) }).names].sort()).toEqual(["a.check", "a.moved"]);
    git(dir, ["rm", "-q", moved]);
    git(dir, ["commit", "-q", "-m", "without the package file"]);
    const without = read({ repoRoot: dir, sha: git(dir, ["rev-parse", "HEAD"]) });
    expect(without).toMatchObject({ ok: false, reason: expect.stringContaining(moved) });
  });

  it("fails on a rules file that does not parse, and reads no import out of a string or a comment", () => {
    const read = need("readSharedRules");
    const [rulesFile, checkFile] = gate.SHARED_RULE_FILES;
    const moved = gate.PACKAGE_RULES_FILE;
    const named = `// export * from "../../../${moved}";\nexport const where = 'from "../../../${moved}"';\npush({ rule: "a.here" });\n`;
    const quiet = makeRepo({ [rulesFile]: named, [checkFile]: "export {};\n" });
    expect([...read({ repoRoot: quiet, sha: "HEAD" }).names]).toEqual(["a.here"]);
    const broken = makeRepo({ [rulesFile]: 'export * from "../../../;\npush({ rule: "a.here" });\n', [checkFile]: "export {};\n" });
    expect(read({ repoRoot: broken, sha: "HEAD" })).toMatchObject({ ok: false, reason: expect.stringContaining(rulesFile) });
  });
});

// The conformance caller rule of scripts/ci/extension-suite-gate.mjs (cinatra#3828): every pinned
// pack, of whatever kind its manifest declares, has a job that calls the reusable conformance
// workflow of this repository, with `enforce: true`, at a commit of this repository that is not
// more than 30 days older than this repository's HEAD commit. What is not fulfilled today is
// recorded once, per repository and missing property, in a list that only shrinks.
//
// The fixtures use the made-up scope example-org and made-up pack names; the reusable workflow
// they call is the one the rule is about, so that path is the real one.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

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

// Two commits of core: FRESH is 5 days older than HEAD, STALE is 31 days older.
const HEAD_TIME = 1_800_000_000;
const FRESH = "f".repeat(40);
const STALE = "5d".repeat(20);
const UNKNOWN = "9c".repeat(20);
const times = { [FRESH]: HEAD_TIME - 5 * DAY, [STALE]: HEAD_TIME - 31 * DAY };
const commitTime = (sha) => (sha in times ? { ok: true, time: times[sha] } : { ok: false, reason: `the commit ${sha.slice(0, 12)} is not in core's history` });

const ON_BOTH = "on:\n  pull_request:\n  push:\n    branches: [main]\n";
const callerText = ({ pin = FRESH, enforce = "true", ref } = {}) =>
  `name: conformance\n${ON_BOTH}jobs:\n  conformance:\n    uses: ${REUSABLE}@${pin}\n    with:\n      ref: ${ref ?? pin}\n` +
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

const judgeIt = (packages, recorded = []) => need("judgeConformanceCallers")({ packages, recorded, headTime: HEAD_TIME, commitTime });
const lines = (r) => r.findings.map((f) => `${f.kind} ${f.slug}`).sort();

describe("the caller rule over packs of every kind", () => {
  it("fails a pack of each kind without a caller, and of a kind no list names", () => {
    const kinds = ["agent", "skill", "artifact", "connector", "made-up-kind", null];
    const r = judgeIt(kinds.map((k, i) => pack(`widget-${i}`, k, [ciText])));
    expect(lines(r)).toEqual(kinds.map((_, i) => `caller-gap example-org/widget-${i}`).sort());
    for (const f of r.findings) expect(f.message).toMatch(/no-caller/);
  });

  it("passes a pack of each kind with an enforcing caller at a fresh pin", () => {
    const r = judgeIt(["agent", "skill", "artifact", "connector"].map((k, i) => pack(`gadget-${i}`, k, [ciText, callerText()])));
    expect(r.findings).toEqual([]);
    expect(r.packs.every((p) => p.gaps.length === 0)).toBe(true);
  });

  it("fails a caller that does not set enforce: true", () => {
    for (const enforce of ["false", null, '"true"', "${{ inputs.x }}"]) {
      const r = judgeIt([pack("sprocket-agent", "agent", [callerText({ enforce })])]);
      expect(r.findings.map((f) => f.kind), String(enforce)).toEqual(["caller-gap"]);
      expect(r.findings[0].message).toMatch(/not-enforcing/);
      expect(r.packs[0].gaps).toEqual(["not-enforcing"]);
    }
  });

  it("fails a caller whose pinned commit of core is more than 30 days older than core's HEAD commit", () => {
    const r = judgeIt([pack("lever-skill", "skill", [callerText({ pin: STALE })])]);
    expect(r.packs[0].gaps).toEqual(["pin-too-old"]);
    expect(r.findings[0].message).toMatch(/pin-too-old/);
    expect(r.findings[0].message).toMatch(/31 days/);
    // exactly 30 days is still in time
    const edge = "e".repeat(40);
    const at30 = need("judgeConformanceCallers")({
      packages: [pack("lever-skill", "skill", [callerText({ pin: edge })])],
      recorded: [],
      headTime: HEAD_TIME,
      commitTime: () => ({ ok: true, time: HEAD_TIME - 30 * DAY }),
    });
    expect(at30.findings).toEqual([]);
  });

  it("records both gaps of a caller that neither enforces nor is fresh", () => {
    const r = judgeIt([pack("crank-artifact", "artifact", [callerText({ pin: STALE, enforce: "false" })])]);
    expect(r.packs[0].gaps).toEqual(["not-enforcing", "pin-too-old"]);
  });

  it("does not count a job whose ref differs from its pin as a caller", () => {
    const r = judgeIt([pack("gear-artifact", "artifact", [callerText({ ref: STALE })])]);
    expect(r.packs[0].gaps).toEqual(["no-caller"]);
  });

  it("takes the best caller when a pack has several", () => {
    const r = judgeIt([pack("dual-agent", "agent", [callerText({ enforce: "false" }), callerText()])]);
    expect(r.findings).toEqual([]);
  });

  it("fails closed on a pinned commit that is not in core's history: a stated reason, never a pass, never excused", () => {
    const r = judgeIt([pack("ghost-skill", "skill", [callerText({ pin: UNKNOWN })])], ["example-org/ghost-skill: pin-too-old"]);
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
    expect(r.findings[0].message).toMatch(/not in core's history/);
  });

  it("fails closed on a pack whose workflows cannot be read, recorded or not", () => {
    const r = judgeIt([pack("lost-agent", "agent", [], { workflowsAtPin: { ok: false, reason: "cannot be listed" } })], ["example-org/lost-agent: no-caller"]);
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-unreadable"]);
  });
});

describe("the caller rule against the recorded list", () => {
  it("passes a recorded entry", () => {
    const r = judgeIt(
      [pack("bolt-agent", "agent", []), pack("nut-artifact", "artifact", [callerText({ pin: STALE, enforce: "false" })])],
      ["example-org/bolt-agent: no-caller", "example-org/nut-artifact: not-enforcing", "example-org/nut-artifact: pin-too-old"],
    );
    expect(r.findings).toEqual([]);
  });

  it("fails a gap that is not recorded even when the pack has another recorded gap", () => {
    const r = judgeIt([pack("nut-artifact", "artifact", [callerText({ pin: STALE, enforce: "false" })])], ["example-org/nut-artifact: not-enforcing"]);
    expect(lines(r)).toEqual(["caller-gap example-org/nut-artifact"]);
    expect(r.findings[0].message).toMatch(/pin-too-old/);
  });

  it("fails a stale entry: a recorded gap that is fulfilled, and a recorded pack that is not pinned", () => {
    const r = judgeIt([pack("bolt-agent", "agent", [callerText()])], ["example-org/bolt-agent: no-caller", "example-org/gone-skill: no-caller"]);
    expect(lines(r)).toEqual(["stale-caller-entry example-org/bolt-agent", "stale-caller-entry example-org/gone-skill"]);
  });
});

describe("parseConformanceCallerList", () => {
  it("reads { note, repositories: { id: [gaps] } } as keys and refuses what is not that", () => {
    const parse = need("parseConformanceCallerList");
    expect(parse(JSON.stringify({ note: "n", repositories: { "example-org/a-agent": ["no-caller"], "example-org/b-artifact": ["not-enforcing", "pin-too-old"] } }))).toEqual([
      "example-org/a-agent: no-caller",
      "example-org/b-artifact: not-enforcing",
      "example-org/b-artifact: pin-too-old",
    ]);
    for (const bad of [
      "[]",
      "{}",
      '{"repositories":[]}',
      '{"repositories":{"a/b":[]}}',
      '{"repositories":{"a/b":["made-up"]}}',
      '{"repositories":{"a/b":["no-caller","no-caller"]}}',
      '{"repositories":{"a/b":["no-caller","pin-too-old"]}}',
      '{"repositories":{"":["no-caller"]}}',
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
const listText = (map) => `${JSON.stringify({ note: "n", repositories: map })}\n`;

describe("checkConformanceCallerList — the recorded list against the base branch", () => {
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
  const A = "example-org/a-agent";
  const B = "example-org/b-artifact";

  it("passes the base's list and a list that shrank", () => {
    expect(check(repoWith({ base: { [A]: ["no-caller"] }, head: { [A]: ["no-caller"] } })).ok).toBe(true);
    const r = check(repoWith({ base: { [A]: ["no-caller"], [B]: ["not-enforcing", "pin-too-old"] }, head: { [B]: ["pin-too-old"] } }));
    expect(r.ok).toBe(true);
    expect(r.recorded).toEqual([`${B}: pin-too-old`]);
  });

  it("fails a list grown against the base: a new repository, or a new gap of a recorded one", () => {
    const grewRepo = check(repoWith({ base: { [A]: ["no-caller"] }, head: { [A]: ["no-caller"], [B]: ["pin-too-old"] } }));
    expect(grewRepo.ok).toBe(false);
    expect(grewRepo.lines.join("\n")).toMatch(/GREW/);
    expect(grewRepo.lines.join("\n")).toContain(`${B}: pin-too-old`);
    const grewGap = check(repoWith({ base: { [B]: ["not-enforcing"] }, head: { [B]: ["not-enforcing", "pin-too-old"] } }));
    expect(grewGap.ok).toBe(false);
  });

  it("treats a base that holds neither the list nor this rule as the introducing change", () => {
    const r = check(repoWith({ base: null, head: { [A]: ["no-caller"] } }));
    expect(r.ok).toBe(true);
    expect(r.status).toBe("introducing");
  });

  it("fails closed when the base holds this rule but no list, and when the checkout's list is missing", () => {
    expect(check(repoWith({ base: null, head: { [A]: ["no-caller"] }, script: "export const CONFORMANCE_CALLER_LIST_FILE = 'x';\n" })).ok).toBe(false);
    expect(check(repoWith({ base: { [A]: ["no-caller"] }, head: null })).ok).toBe(false);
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
  const run = (o) => need("checkConformanceCallers")({ env: {}, packRoot: "/root", commitTime: (sha) => (sha === "HEAD" ? { ok: true, time: HEAD_TIME } : commitTime(sha)), ...o });

  it("judges every pack against the list and counts per kind and per missing property", () => {
    const r = run({
      packages: [p("a-agent", "agent"), p("b-skill", "skill"), p("c-artifact", "artifact"), p("d-connector", "connector")],
      gateRoot: gateRepo({ "example-org/a-agent": ["no-caller"], "example-org/c-artifact": ["not-enforcing", "pin-too-old"] }),
      read: reads({ "b-skill": files(callerText()), "c-artifact": files(callerText({ pin: STALE, enforce: "false" })), "d-connector": files(callerText({ pin: STALE })) }),
    });
    expect(r.findings.map((f) => `${f.kind} ${f.slug}`)).toEqual(["caller-gap example-org/d-connector"]);
    expect(r.counts).toEqual({
      agent: { packs: 1, fulfilled: 0, "no-caller": 1, "not-enforcing": 0, "pin-too-old": 0, unreadable: 0 },
      artifact: { packs: 1, fulfilled: 0, "no-caller": 0, "not-enforcing": 1, "pin-too-old": 1, unreadable: 0 },
      connector: { packs: 1, fulfilled: 0, "no-caller": 0, "not-enforcing": 0, "pin-too-old": 1, unreadable: 0 },
      skill: { packs: 1, fulfilled: 1, "no-caller": 0, "not-enforcing": 0, "pin-too-old": 0, unreadable: 0 },
    });
  });

  it("fails every pack when core's HEAD date cannot be read", () => {
    const r = run({
      packages: [p("a-agent", "agent")],
      gateRoot: gateRepo({ "example-org/a-agent": ["no-caller"] }),
      read: reads({}),
      commitTime: () => ({ ok: false, reason: "no history" }),
    });
    expect(r.findings.map((f) => f.kind)).toContain("caller-head-date");
  });

  it("fails on a list grown against the base, besides judging the packs", () => {
    const dir = gateRepo({ "example-org/a-agent": ["no-caller"] });
    fs.writeFileSync(path.join(dir, LIST_FILE), listText({ "example-org/a-agent": ["no-caller"], "example-org/b-skill": ["no-caller"] }));
    const r = run({ packages: [p("a-agent", "agent"), p("b-skill", "skill")], gateRoot: dir, env: { EXTENSION_SUITE_GATE_BASE: "HEAD" }, read: reads({}) });
    expect(r.findings.map((f) => f.kind)).toEqual(["caller-list"]);
    expect(r.findings[0].message).toContain("example-org/b-skill");
  });
});

describe("the committed list and the rule's text", () => {
  it("the committed list parses, is sorted, and the rule's text names no pack of the list", () => {
    const parse = need("parseConformanceCallerList");
    const file = path.join(REPO_ROOT, LIST_FILE);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const ids = Object.keys(doc.repositories);
    expect(ids).toEqual([...ids].sort());
    expect(parse(fs.readFileSync(file, "utf8")).length).toBeGreaterThan(0);
    const text = fs.readFileSync(path.join(REPO_ROOT, GATE_SRC), "utf8");
    const between = (from, to) => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));
    const rule = between("// A SIXTH RULE", "// USAGE") + between("// The conformance caller (cinatra#3828", "// IO + CLI");
    expect(rule.length).toBeGreaterThan(2000);
    for (const id of ids) expect(rule, `the rule names ${id}`).not.toContain(id.split("/")[1]);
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

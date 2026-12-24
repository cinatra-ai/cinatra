// Tests for the floor base guard when the base moved (cinatra#5743): a pull
// request that does not touch a floor is not failed by the base's own shrink
// after the branch point, and a pull request that raises a floor still fails.
//
// Every case runs against a real git fixture in a temporary folder: a branch
// point, the base branch `main` moved on after it, and the change's HEAD.
//
// red-first-expect: checkBaseFloor is not a function

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as applicationGate from "../application-border-gate.mjs";
import * as reviewFloorGate from "../artifact-review-floor-gate.mjs";
import * as uiBoundaryGate from "../artifact-ui-boundary-gate.mjs";
import * as connectorGate from "../connector-artifact-road-gate.mjs";
import * as exdevGate from "../exdev-rename-gate.mjs";
import * as producesGate from "../extension-produces-deps-gate.mjs";
import * as hostGate from "../host-display-floor-gate.mjs";
import * as hostPeerGate from "../host-peer-value-import-ban.mjs";
import * as skillGate from "../skill-canonicality-gate.mjs";
import * as cyclesGate from "../workspace-dep-cycles.mjs";
import * as phantomGate from "../workspace-phantom-deps.mjs";
import { FETCHED_REF_PREFIX, compareFloorWithBase, raisedCounts, readFileAtBase, sameBytesAtCommit } from "../lib/floor-base-guard.mjs";
import { PULL_REQUEST_RUN, fixtureGit, withGitSpy } from "./floor-base-fixture.mjs";

const FLOOR = "scripts/audit/demo.floor.json";
const OTHER = "src/other.txt";

const tops = [];
afterEach(() => {
  while (tops.length) rmSync(tops.pop(), { recursive: true, force: true });
});

function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
}

function commit(root, files, message) {
  write(root, files);
  fixtureGit(root, ["add", "-A"]);
  fixtureGit(root, ["commit", "-q", "--allow-empty", "-m", message]);
  return fixtureGit(root, ["rev-parse", "HEAD"]).trim();
}

const floorFile = (counts) => ({ [FLOOR]: { counts } });

/**
 * A repository with a branch point (`point` floor), `main` moved on to the
 * `main` floor (when given) and the change's commit on the branch (`head`
 * files over the branch point). `main` is published as origin/main. With
 * `merge: true` the checkout is the platform's merge of the change onto the
 * branch point (two parents, the first the branch point), the way a pull
 * request's run checks it out. Returns `{ root, point }`.
 */
function moved({ point, main, head, merge = false }) {
  const root = mkdtempSync(join(tmpdir(), "floor-base-moved-"));
  tops.push(root);
  fixtureGit(root, ["init", "-q"]);
  const pointSha = commit(root, { ...floorFile(point), [OTHER]: "0\n" }, "branch point");
  if (main) {
    commit(root, { ...floorFile(main), [OTHER]: "main\n" }, "main moves on");
  }
  fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fixtureGit(root, ["checkout", "-q", "-b", "change", pointSha]);
  commit(root, head, "the change");
  if (merge) {
    fixtureGit(root, ["checkout", "-q", "--detach", pointSha]);
    fixtureGit(root, ["merge", "-q", "--no-ff", "-m", "merge of the change", "change"]);
  }
  return { root, point: pointSha };
}

const compare = (root, headCounts, env = PULL_REQUEST_RUN) =>
  compareFloorWithBase({
    gate: "demo-gate",
    floorPath: FLOOR,
    headFloor: headCounts,
    parse: (text) => JSON.parse(text).counts,
    grown: raisedCounts,
    repoRoot: root,
    env,
  });

describe("a base that shrank the floor after the branch point", () => {
  it("(a) a change that does not touch the floor PASSES against the merge base", () => {
    const { root, point } = moved({ point: { a: 2, b: 1 }, main: { a: 2 }, head: { [OTHER]: "change\n" } });
    const r = compare(root, { a: 2, b: 1 });
    expect(r.ok).toBe(true);
    expect(r.status).toBe("held");
    expect(r.ref).toBe(point);
    expect(r.mergeBase).toBe(point);
    expect(r.baseFloor).toEqual({ a: 2, b: 1 });
    expect(r.lines).toEqual([
      `[demo-gate] floor base guard: ${FLOOR} does not grow against the merge base ${point.slice(0, 12)} of this change ` +
        `with the base "origin/main" (the change does not touch ${FLOOR}; the base changed it since, and the merge keeps the base's copy).`,
    ]);
  });

  it("(a) the same holds for the platform's merge checkout of the change onto the branch point", () => {
    const { root, point } = moved({ point: { a: 2, b: 1 }, main: { a: 2 }, head: { [OTHER]: "change\n" }, merge: true });
    const r = compare(root, { a: 2, b: 1 });
    expect(r).toMatchObject({ ok: true, status: "held", ref: point, mergeBase: point });
  });

  it("(a) an untouched floor file does not excuse a floor read as larger than the merge base's", () => {
    const { root, point } = moved({ point: { a: 2, b: 1 }, main: { a: 2 }, head: { [OTHER]: "change\n" } });
    const r = compare(root, { a: 2, b: 1, c: 1 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.ref).toBe(point);
    expect(r.growth).toEqual(["c (0 -> 1)"]);
    expect(r.lines[0]).toMatch(/GREW against the merge base/);
  });

  it("(b) a change that adds an entry FAILS, also when main shrank meanwhile", () => {
    const { root } = moved({ point: { a: 2, b: 1 }, main: { a: 2 }, head: floorFile({ a: 2, b: 1, c: 1 }) });
    const r = compare(root, { a: 2, b: 1, c: 1 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.ref).toBe("origin/main");
    expect(r.growth).toContain("c (0 -> 1)");
  });

  it("(b) a change that adds an entry FAILS on a current branch", () => {
    const { root } = moved({ point: { a: 2 }, head: floorFile({ a: 2, c: 1 }) });
    const r = compare(root, { a: 2, c: 1 });
    expect(r).toMatchObject({ ok: false, status: "grew", ref: "origin/main", growth: ["c (0 -> 1)"] });
    expect(r.lines).toHaveLength(2);
  });

  it("(c) a change that shrinks the floor on a current branch PASSES", () => {
    const { root } = moved({ point: { a: 2, b: 1 }, head: floorFile({ a: 2 }) });
    const r = compare(root, { a: 2 });
    expect(r).toMatchObject({ ok: true, status: "held", ref: "origin/main" });
    expect(r.mergeBase).toBeUndefined();
  });

  it("(d) a change that edits the floor on a branch behind a shrunk main FAILS and asks for a forward", () => {
    const { root, point } = moved({ point: { a: 2, b: 1 }, main: { a: 2 }, head: floorFile({ a: 1, b: 1 }) });
    const r = compare(root, { a: 1, b: 1 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.ref).toBe("origin/main");
    expect(r.growth).toEqual(["b (0 -> 1)"]);
    expect(r.lines.at(-1)).toBe(
      `[demo-gate] this change edits ${FLOOR} and origin/main moved since the merge base ${point.slice(0, 12)}: ` +
        "forward the branch onto origin/main, so the floor is judged against the base's current copy.",
    );
  });

  it("(e) a merge base that cannot be read FAILS closed and says what to fetch", () => {
    const { root } = moved({ point: { a: 2, b: 1 }, head: { [OTHER]: "change\n" } });
    // The base branch is a history of its own: no merge base with HEAD.
    fixtureGit(root, ["checkout", "-q", "--orphan", "elsewhere"]);
    commit(root, floorFile({ a: 2 }), "unrelated base");
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fixtureGit(root, ["checkout", "-q", "change"]);
    const r = compare(root, { a: 2, b: 1 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.mergeBaseUnreadable).toMatch(/have no merge base/);
    expect(r.lines.at(-1)).toMatch(/FAIL — the merge base of this change with the base "origin\/main" cannot be read/);
    expect(r.lines.at(-1)).toMatch(/fetch-depth: 0, or git fetch --deepen=<commits> origin main/);
    expect(r.lines.at(-1)).toMatch(/Failing closed\.$/);
  });
});

describe("a checkout of one commit whose base moved", () => {
  function shallowCheckout() {
    const top = mkdtempSync(join(tmpdir(), "floor-base-moved-remote-"));
    tops.push(top);
    const work = join(top, "work");
    const bare = join(top, "remote.git");
    const root = join(top, "checkout");
    mkdirSync(work);
    fixtureGit(work, ["init", "-q"]);
    const point = commit(work, { ...floorFile({ a: 2, b: 1 }), [OTHER]: "0\n" }, "branch point");
    fixtureGit(work, ["checkout", "-q", "-b", "pr"]);
    commit(work, { [OTHER]: "change\n" }, "the change");
    fixtureGit(work, ["checkout", "-q", "main"]);
    commit(work, floorFile({ a: 2 }), "main moves on");
    fixtureGit(top, ["init", "-q", "--bare", bare]);
    fixtureGit(work, ["push", "-q", bare, "main", "pr"]);
    fixtureGit(top, ["clone", "-q", "--depth=1", "--single-branch", "--branch", "pr", pathToFileURL(bare).href, root]);
    return { root, point };
  }

  // With git 2.54 and later the server deepens a relative fetch from the
  // commits asked for only: deepening the base branch alone leaves HEAD's
  // shallow boundary in place and no merge base is found, so HEAD's own
  // history is deepened as well.
  it("deepens the fetched base once, finds the merge base and PASSES an untouched floor", () => {
    const { root, point } = shallowCheckout();
    const head = fixtureGit(root, ["rev-parse", "HEAD"]).trim();
    const { result: r, calls } = withGitSpy(() => compare(root, { a: 2, b: 1 }));
    expect(r).toMatchObject({ ok: true, status: "held", ref: point, mergeBase: point });
    const fetches = calls.filter((c) => /(^| )fetch /.test(c));
    expect(fetches).toHaveLength(3);
    expect(fetches[0]).toMatch(/ fetch --depth=1 --no-tags /);
    expect(fetches[1]).toMatch(/ fetch --deepen=500 --no-tags /);
    expect(fetches[1]).toContain(`origin +refs/heads/main:${FETCHED_REF_PREFIX}main`);
    expect(fetches[2]).toMatch(new RegExp(` fetch --deepen=500 --no-tags --no-write-fetch-head --quiet origin ${head}$`));
    expect(fixtureGit(root, ["rev-parse", "--is-shallow-repository"]).trim()).toBe("false");
  });
});

// The gates that keep their own base comparison (the three border gates
// application, connector and host display, then the ratchet gates of the job
// that runs the perpetual gates): each one, run against a real git fixture that
// holds that gate's own floor file.
describe("the border gates with their own base comparison, on a base that moved", () => {
  const entry = (count) => ({ count, owner: "@example-org/widget-agent" });
  const HOST_KEY = "src/app/widget-display.tsx";
  const hostFloor = (keys) => ({
    ...Object.fromEntries(hostGate.SECTIONS.map((s) => [s, {}])),
    displays: Object.fromEntries(keys.map((k) => [k, { owner: "x", removedBy: "x" }])),
  });
  /** `check` answers `{ grown, problem }`, so a passing case sees a refusal that leaves the list empty. */
  const adapt = (run) => ({
    check: (root, ref, doc) => {
      const { grown, problem = null } = run(root, ref, doc);
      return { grown, problem };
    },
    grown: (root, ref, doc) => run(root, ref, doc).grown,
  });
  /** The only passing verdict: nothing grew and nothing was refused. */
  const HELD = { grown: [], problem: null };
  const GATES = [
    {
      name: "application-border-gate",
      path: "scripts/audit/application-border-gate.baseline.json",
      floor: (n) => ({ ceilings: n === 0 ? {} : { "src/lib/widget.ts": entry(n) }, setup: {} }),
      ...adapt((root, ref, doc) => applicationGate.checkBaseFloor(root, ref, doc)),
    },
    {
      name: "connector-artifact-road-gate",
      path: "scripts/audit/connector-artifact-road-gate.baseline.json",
      floor: (n) => ({
        roads: Object.fromEntries(Array.from({ length: n }, (_, i) => [`@example-org/cap-${i} :: src/lib/widget.ts`, { count: 1, removedBy: "x" }])),
        capabilities: {},
      }),
      ...adapt((root, ref, doc) => connectorGate.checkBaseFloor(root, ref, doc)),
    },
    {
      name: "host-display-floor-gate",
      path: hostGate.BASELINE_REL,
      floor: (n) => hostFloor(Array.from({ length: n }, (_, i) => `${HOST_KEY}${i}`)),
      ...adapt((root, ref, doc) => {
        const r = hostGate.checkBaseGuard(root, ref, doc);
        return r.ok ? { grown: [] } : { grown: [r.reason], problem: r.reason };
      }),
    },
  ];
  const list = (n, of) => Array.from({ length: n }, (_, i) => of(i));
  const finding = (i) => ({ file: `src/lib/widget-${i}.ts`, rule: "widget-rule", line: 1, src: `widget(${i})` });
  const fingerprints = (doc) => new Set(doc.findings.map(skillGate.fingerprintFinding));
  /** A gate whose `checkBaseFloor` answers `{ grown, problem }`. */
  const ratchet = ({ name, gate, floor, committed = (doc) => doc }) => ({
    name,
    path: `scripts/audit/${name}.baseline.json`,
    floor,
    ...adapt((root, ref, doc) => gate.checkBaseFloor(root, ref, committed(doc))),
    refusal: (root, ref, doc) => gate.checkBaseFloor(root, ref, committed(doc)).problem,
  });
  const RATCHET_GATES = [
    ratchet({
      name: "artifact-ui-boundary-gate",
      gate: uiBoundaryGate,
      floor: (n) => ({
        entries: list(n, (i) => ({ fingerprint: `fp-${i}`, path: `src/lib/widget-${i}.ts`, canonicalIdentity: "@example-org/widget-artifact:widget" })),
      }),
    }),
    {
      // Its floor file carries no `-gate` in the name, and a base it cannot read throws.
      name: "artifact-review-floor-gate",
      path: "scripts/audit/artifact-review-floor.baseline.json",
      floor: (n) => ({ floorTypes: list(n, (i) => ({ type: `@example-org/widget-artifact:widget-${i}`, package: "@example-org/widget-artifact" })) }),
      ...adapt((root, ref, doc) => reviewFloorGate.checkBaseFloor(root, ref, doc)),
      refusal: (root, ref, doc) => {
        try {
          reviewFloorGate.checkBaseFloor(root, ref, doc);
        } catch (err) {
          return err.message;
        }
        return null;
      },
    },
    ratchet({
      name: "exdev-rename-gate",
      gate: exdevGate,
      floor: (n) => ({ findings: list(n, finding) }),
      committed: (doc) => doc.findings,
    }),
    ratchet({
      name: "host-peer-value-import-ban",
      gate: hostPeerGate,
      floor: (n) => ({ surface: n === 0 ? {} : { "@example-org/widget-agent": list(n, (i) => `@cinatra-ai/sdk-ui#widget${i}`) } }),
    }),
    ratchet({ name: "skill-canonicality-gate", gate: skillGate, floor: (n) => ({ findings: list(n, finding) }), committed: fingerprints }),
    ratchet({
      name: "workspace-dep-cycles",
      gate: cyclesGate,
      floor: (n) => ({ cycles: list(n, (i) => ({ key: `@example-org/a${i} + @example-org/b${i}` })) }),
    }),
    ratchet({
      name: "workspace-phantom-deps",
      gate: phantomGate,
      floor: (n) => ({ phantomDeps: { "@example-org/widget": list(n, (i) => `@example-org/dep-${i}`) }, thirdPartyPhantomDeps: {} }),
    }),
    ratchet({
      name: "extension-produces-deps-gate",
      gate: producesGate,
      floor: (n) => ({
        undeclaredProducesDeps: { "@example-org/widget-agent": list(n, (i) => `@example-org/widget-artifact-${i}:widget`) },
        unresolvedProducesTargets: {},
      }),
    }),
  ];
  GATES.push(...RATCHET_GATES);

  /** `point`, `main` and `head` are floor sizes; an undefined `head` leaves the floor untouched. */
  function repo(gate, { point, main, head, merge = false }) {
    const root = mkdtempSync(join(tmpdir(), "border-floor-moved-"));
    tops.push(root);
    fixtureGit(root, ["init", "-q"]);
    const pointSha = commit(root, { [gate.path]: gate.floor(point), [OTHER]: "0\n" }, "branch point");
    if (main !== undefined) commit(root, { [gate.path]: gate.floor(main) }, "main moves on");
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fixtureGit(root, ["checkout", "-q", "-b", "change", pointSha]);
    commit(root, { [OTHER]: "change\n", ...(head === undefined ? {} : { [gate.path]: gate.floor(head) }) }, "the change");
    if (merge) {
      fixtureGit(root, ["checkout", "-q", "--detach", pointSha]);
      fixtureGit(root, ["merge", "-q", "--no-ff", "-m", "merge of the change", "change"]);
    }
    return root;
  }

  describe.each(GATES)("$name", (gate) => {
    it.each([false, true])("a change that does not touch the floor PASSES after main shrank it (merge checkout: %s)", (merge) => {
      const root = repo(gate, { point: 2, main: 1, merge });
      expect(gate.check(root, "origin/main", gate.floor(2))).toEqual(HELD);
    });

    it("a change that does not touch the floor PASSES after main removed the entry", () => {
      const root = repo(gate, { point: 2, main: 0 });
      expect(gate.check(root, "origin/main", gate.floor(2))).toEqual(HELD);
    });

    it("a change whose own commit raises the floor FAILS, on a current branch and behind a shrunk main", () => {
      expect(gate.grown(repo(gate, { point: 1, head: 2 }), "origin/main", gate.floor(2))).toHaveLength(1);
      expect(gate.grown(repo(gate, { point: 2, main: 1, head: 3 }), "origin/main", gate.floor(3)).length).toBeGreaterThan(0);
    });

    it("a change that edits the floor behind a shrunk main keeps the strict comparison", () => {
      const root = repo(gate, { point: 3, main: 1, head: 2 });
      expect(gate.grown(root, "origin/main", gate.floor(2)).length).toBeGreaterThan(0);
    });

    it("no merge base with the base: the strict comparison stands and FAILS", () => {
      const root = repo(gate, { point: 2 });
      fixtureGit(root, ["checkout", "-q", "--orphan", "elsewhere"]);
      commit(root, { [gate.path]: gate.floor(1) }, "unrelated base");
      fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      fixtureGit(root, ["checkout", "-q", "change"]);
      expect(gate.grown(root, "origin/main", gate.floor(2)).length).toBeGreaterThan(0);
    });
  });

  it("a base that does not resolve still fails closed in each gate", () => {
    const root = repo(GATES[2], { point: 1 });
    const ref = "origin/example-org-absent";
    expect(applicationGate.baseRefProblem(ref, root, "APPLICATION_BORDER_BASE")).toMatch(/did not resolve/);
    expect(connectorGate.baseRefProblem(ref, root, "CONNECTOR_ARTIFACT_ROAD_BASE")).toMatch(/did not resolve/);
    expect(hostGate.checkBaseGuard(root, ref, hostFloor([])).reason).toMatch(/did not resolve/);
  });

  it.each(RATCHET_GATES)("$name: a base that does not resolve, or is flag-like, fails closed", (gate) => {
    const root = repo(gate, { point: 1 });
    expect(gate.refusal(root, "origin/example-org-absent", gate.floor(1))).toMatch(/did not resolve|does not resolve/);
    expect(gate.refusal(root, "--output=x", gate.floor(1))).toMatch(/flag-like|does not resolve/);
    expect(gate.check(root, "origin/main", gate.floor(1))).toEqual(HELD);
  });

  it("phantom deps: third-party growth fails; a third-party entry main removed is not the change's", () => {
    const gate = GATES.find((g) => g.name === "workspace-phantom-deps");
    const third = (deps) => ({ phantomDeps: {}, thirdPartyPhantomDeps: { "@example-org/widget": deps } });
    const moved = repo({ ...gate, floor: (n) => third(["one", "two"].slice(0, n)) }, { point: 2, main: 1 });
    expect(gate.check(moved, "origin/main", third(["one", "two"]))).toEqual(HELD);
    expect(phantomGate.checkBaseFloor(moved, "origin/main", third(["one", "two", "three"])).grown).not.toEqual([]);
  });

  /** What a gate says when its base cannot be used: its `problem`, or the message it throws. */
  const said = (gate, root, doc) => {
    try {
      return gate.refusal ? gate.refusal(root, "origin/main", doc) : gate.grown(root, "origin/main", doc).join("\n");
    } catch (err) {
      return err.message;
    }
  };

  it.each(GATES)("$name: a base file above 1 MiB with a grown floor FAILS", (gate) => {
    const big = { ...gate, floor: (n) => ({ ...gate.floor(n), pad: "x".repeat(1_200_000) }) };
    const root = repo(big, { point: 1, head: 2 });
    expect(gate.grown(root, "origin/main", big.floor(2)).length).toBeGreaterThan(0);
  });

  it("a floor above 64 MiB is byte-compared and read with the same limit: untouched behind a shrunk main PASSES", () => {
    const gate = GATES.find((g) => g.name === "workspace-dep-cycles");
    const big = { ...gate, floor: (n) => ({ ...gate.floor(n), pad: "x".repeat(65 * 1024 * 1024) }) };
    const root = repo(big, { point: 2, main: 1 });
    expect(sameBytesAtCommit(root, "HEAD", gate.path)).toBe(true);
    expect(readFileAtBase(root, "origin/main", gate.path).ok).toBe(true);
    expect(gate.check(root, "origin/main", gate.floor(2))).toEqual(HELD);
  }, 120_000);

  it.each(GATES)("$name: a floor file the base does not hold imposes nothing", (gate) => {
    const root = mkdtempSync(join(tmpdir(), "border-floor-absent-"));
    tops.push(root);
    fixtureGit(root, ["init", "-q"]);
    commit(root, { [OTHER]: "0\n" }, "branch point");
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    commit(root, { [gate.path]: gate.floor(2) }, "the change adds the floor");
    expect(gate.check(root, "origin/main", gate.floor(2))).toEqual(HELD);
  });

  it.each(GATES)("$name: a base file git cannot read fails closed", (gate) => {
    const root = repo(gate, { point: 1, head: 2 });
    const blob = fixtureGit(root, ["rev-parse", `origin/main:${gate.path}`]).trim();
    rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    expect(said(gate, root, gate.floor(2))).toMatch(/cannot be read at the base/);
  });

  it("artifact review floor: an absolute baseline path is read on the base too; one outside the repository fails", () => {
    const gate = GATES.find((g) => g.name === "artifact-review-floor-gate");
    const root = repo(gate, { point: 1, head: 2 });
    const check = (baselineRel) => reviewFloorGate.checkBaseFloor(root, "origin/main", gate.floor(2), { baselineRel });
    expect(check(join(root, gate.path)).grown).toHaveLength(1);
    expect(() => check(join(root, "..", "elsewhere.json"))).toThrow(/not a file inside the repository/);
  });

  it("extension produces dependencies: the unresolved-target class is compared as well", () => {
    const gate = GATES.find((g) => g.name === "extension-produces-deps-gate");
    const unresolved = (n) => ({
      undeclaredProducesDeps: {},
      unresolvedProducesTargets: { "@example-org/widget-agent": list(n, (i) => `@example-org/absent-artifact-${i}:widget`) },
    });
    const own = { ...gate, floor: unresolved };
    expect(gate.grown(repo(own, { point: 1, head: 2 }), "origin/main", unresolved(2))).toHaveLength(1);
    expect(gate.check(repo(own, { point: 2, main: 1 }), "origin/main", unresolved(2))).toEqual(HELD);
  });

  it("host display: a step kind main dropped is not the change's; a kind the change adds is", () => {
    const table = (kinds) => `export const KNOWN_FIELD_RENDERER_KINDS = [${kinds.map((k) => `"${k}"`).join(", ")}];\n`;
    const kindFiles = (kinds) => ({
      [hostGate.ADMITTED_KINDS_MODULE]: table(kinds),
      [hostGate.KIND_TABLE_MODULE]: "const KIND_TABLE = {};\nexport function knownFieldRendererKinds() {\n  return Object.keys(KIND_TABLE);\n}\n",
    });
    const root = mkdtempSync(join(tmpdir(), "border-kinds-moved-"));
    tops.push(root);
    fixtureGit(root, ["init", "-q"]);
    const point = commit(root, { ...kindFiles(["one", "two"]), [hostGate.BASELINE_REL]: hostFloor([]) }, "branch point");
    commit(root, kindFiles(["one"]), "main drops a kind");
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fixtureGit(root, ["checkout", "-q", "-b", "change", point]);
    commit(root, { [OTHER]: "change\n" }, "the change");
    expect(hostGate.checkStepKindGrowth(root, "origin/main")).toEqual([]);
    commit(root, kindFiles(["one", "two", "three"]), "the change adds a kind");
    expect(hostGate.checkStepKindGrowth(root, "origin/main")).toEqual(["admitted-kind :: three"]);
  });
});

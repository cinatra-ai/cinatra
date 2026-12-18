// Fixture tests for the CHAT-HITL EVIDENCE GATE CLI and its WARN-FIRST rollout
// (cinatra#2821, epic #2784 S9h).
//
// Two things are held here that the contract suites cannot hold on their own:
//
//   1. THE GATE FINDS ITS INPUTS. Planted in a fixture tree, the pointer
//      sentence is found in a file the gate DISCOVERED (not one it was handed),
//      and a manifest cell with no record is reported as unbound.
//   2. THE ROLLOUT PROTECTS WHAT THE POLICY DECLARES. A branch that was
//      in flight when the gate landed warns; a branch cut after it fails; and
//      pre-existing findings on main stay warnings even on an enforcing branch,
//      so a new branch is never red for debt it did not create.
//
// The last test runs the real CLI over the REAL tree and asserts it exits 0 —
// that is the warn-first promise made mechanical: landing this gate cannot red
// anybody's in-flight branch.

import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// A namespace import, so that a tree without the list comparison (cinatra#3832)
// still loads this file and fails by assertion.
import * as gateLib from "../chat-hitl-evidence-gate.mjs";
import {
  NO_PULL_REQUEST_RUN,
  PULL_REQUEST_RUN,
  UNREADABLE_BASE_RUN,
  envWithoutBase,
  fixtureGit,
  makeFloorRepo,
} from "../../audit/__tests__/floor-base-fixture.mjs";

import {
  decideOutcome,
  partitionFindings,
  resolveEnforcement,
} from "../lib/evidence-gate-rollout.mjs";
import {
  discoverDispatchSources,
  extractStringLiterals,
  isProseLiteral,
  runGate,
  scanCaptureEvidence,
  scanDispatchProse,
  POLICY_PATH,
} from "../chat-hitl-evidence-gate.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const GATE_CLI = join(REPO_ROOT, "scripts", "ci", "chat-hitl-evidence-gate.mjs");

// The environment a spawned CLI sees is the test's own, never the CI run's: every
// variable the gate or the shared floor guard reads is cleared, then `run` names
// the ones a case sets (GITHUB_EVENT_NAME, GITHUB_BASE_REF, CHAT_HITL_EVIDENCE_BASE,
// FLOOR_BASE_FETCH, GITHUB_HEAD_REF, GITHUB_REF_NAME).
const OWNED_VARS = [
  "GITHUB_EVENT_NAME",
  "GITHUB_BASE_REF",
  "CHAT_HITL_EVIDENCE_BASE",
  "FLOOR_BASE_FETCH",
  "GITHUB_HEAD_REF",
  "GITHUB_REF_NAME",
];
function ownEnv(run = NO_PULL_REQUEST_RUN) {
  const out = envWithoutBase(process.env);
  for (const k of OWNED_VARS) delete out[k];
  return { ...out, ...run };
}

const POLICY = JSON.parse(readFileSync(POLICY_PATH, "utf8"));
const GRANDFATHERED = POLICY.grandfatheredBranches[0];

// ---------------------------------------------------------------------------
// The rollout
// ---------------------------------------------------------------------------

describe("resolveEnforcement — the warn-first rollout rule", () => {
  it("does not enforce on a branch that was in flight when the gate landed", () => {
    const r = resolveEnforcement({
      branch: GRANDFATHERED,
      branchCreatedAt: "2026-08-30T00:00:00Z",
      policy: POLICY,
    });
    expect(r.enforce).toBe(false);
    expect(r.reason).toMatch(/grandfathered/);
  });

  it("does not enforce on a branch whose first commit predates the gate", () => {
    expect(
      resolveEnforcement({
        branch: "feat/some-other-lane",
        branchCreatedAt: "2026-08-15T10:00:00Z",
        policy: POLICY,
      }).enforce,
    ).toBe(false);
  });

  it("ENFORCES on a branch created after the gate landed", () => {
    const r = resolveEnforcement({
      branch: "feat/created-later",
      branchCreatedAt: "2026-09-01T10:00:00Z",
      policy: POLICY,
    });
    expect(r.enforce).toBe(true);
  });

  it("does not enforce on the trunk, where the pre-existing findings live", () => {
    expect(
      resolveEnforcement({
        branch: "main",
        branchCreatedAt: "2026-09-01T10:00:00Z",
        policy: POLICY,
      }).enforce,
    ).toBe(false);
  });

  it("warns rather than guessing when the branch or its age is unknown", () => {
    expect(
      resolveEnforcement({ branch: null, branchCreatedAt: null, policy: POLICY })
        .enforce,
    ).toBe(false);
    expect(
      resolveEnforcement({
        branch: "feat/detached",
        branchCreatedAt: null,
        policy: POLICY,
      }).enforce,
    ).toBe(false);
  });

  it("honours an explicit enforce-all policy", () => {
    expect(
      resolveEnforcement({
        branch: GRANDFATHERED,
        branchCreatedAt: "2026-08-01T00:00:00Z",
        policy: { ...POLICY, enforcement: "enforce-all" },
      }).enforce,
    ).toBe(true);
  });
});

describe("partitionFindings — grandfathering by identity", () => {
  // A FIXTURE key, not the real policy's. The mechanism is permanent; the debt
  // it grandfathers is not, and `knownFindings` is EMPTY on main since
  // cinatra#2791 re-captured the two S7-era chat cells. Deriving the fixture
  // from the live list made these tests pass only while debt existed — i.e. the
  // mechanism went untested exactly when the list was clean, which is the state
  // it is supposed to be in.
  const KNOWN = "capture/unbound-cell:X1__review-card__chat_thread__pending";
  const POLICY_WITH_DEBT = {
    ...POLICY,
    knownFindings: [KNOWN],
    knownFindingNotes: { [KNOWN]: "a fixture entry, cleared by nothing" },
  };
  const findings = [
    { key: KNOWN, code: "capture/unbound-cell", detail: "" },
    { key: "pointer-text:src/new.ts:10", code: "pointer-text", detail: "" },
  ];

  it("keeps pre-existing main debt out of the failing set", () => {
    const { blocking, grandfathered } = partitionFindings(findings, POLICY_WITH_DEBT);
    expect(grandfathered).toHaveLength(1);
    expect(blocking.map((f) => f.code)).toEqual(["pointer-text"]);
  });

  it("fails a NEW finding on an enforcing branch, and only that one", () => {
    const outcome = decideOutcome({
      findings,
      policy: POLICY_WITH_DEBT,
      branch: "feat/created-later",
      branchCreatedAt: "2026-09-01T00:00:00Z",
    });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.failing.map((f) => f.code)).toEqual(["pointer-text"]);
  });

  it("fails nothing on a grandfathered branch, findings and all", () => {
    const outcome = decideOutcome({
      findings,
      policy: POLICY_WITH_DEBT,
      branch: GRANDFATHERED,
      branchCreatedAt: "2026-09-01T00:00:00Z",
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.blocking).toHaveLength(1); // reported, not failed
  });

  it("every known finding names the slice that clears it", () => {
    for (const key of POLICY.knownFindings) {
      expect(POLICY.knownFindingNotes?.[key], key).toBeTruthy();
    }
  });

  it("RATCHET: the live policy grandfathers NOTHING today", () => {
    // Struck by cinatra#2791 (S9g): the two S7-era chat_thread cells were
    // re-driven against a live app and indexed, so there is no debt left to
    // carry. This assertion is the other half of that ratchet — new debt has to
    // be ADDED here deliberately, in the slice that incurs it, and cannot slip
    // in as a quiet edit to the policy file.
    expect(POLICY.knownFindings).toEqual([]);
    expect(POLICY.knownFindingNotes).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Reading the source
// ---------------------------------------------------------------------------

describe("extractStringLiterals", () => {
  it("reads shipped copy and ignores what is only a comment", () => {
    const src = [
      '// approve it on the run page',
      '/* skip it there */',
      'send("text", { content: "Approve this on the review page." });',
    ].join("\n");
    const values = extractStringLiterals(src).map((l) => l.value);
    expect(values).toContain("Approve this on the review page.");
    expect(values.join(" ")).not.toMatch(/run page/);
  });

  it("replaces an interpolation with a neutral placeholder", () => {
    const values = extractStringLiterals("const s = `Dispatched ${pkg} now`;").map(
      (l) => l.value,
    );
    expect(values).toContain("Dispatched VALUE now");
  });

  it("keeps identifiers and paths out of the prose set", () => {
    expect(isProseLiteral("@cinatra-ai/agent-package-name-long")).toBe(false);
    expect(isProseLiteral("/api/chat/explicit-dispatch")).toBe(false);
    expect(isProseLiteral("Approve this change on the review page.")).toBe(true);
  });
});

describe("the real tree", () => {
  it("discovers the shipped chat dispatch sources", () => {
    const sources = discoverDispatchSources(REPO_ROOT);
    // cinatra#2935 (lifecycle-b W5d): the two pre-router modules are gone. The
    // pin that remains is the card, and the assertion is now that the removed
    // pair is NOT silently re-pinned by a stale literal.
    expect(sources).not.toContain("src/app/api/chat/explicit-dispatch-server.ts");
    expect(sources).not.toContain("src/app/api/chat/explicit-dispatch.ts");
    expect(sources).toContain("packages/chat/src/inline-agent-run-card.tsx");
  });

  it("finds no pointer prose in the shipped dispatch surface today", () => {
    // If this ever fails, the sentence #2794 shipped is back in the tree — read
    // the finding, do not relax the contract.
    expect(scanDispatchProse(REPO_ROOT)).toEqual([]);
  });

  it("reports NO unvalidated chat captures on this tree", () => {
    // It used to report two — the S7-era C1 / C2 cells the acceptance manifest
    // cited and no index record answered. cinatra#2791 (S9g) re-drove both
    // against a live app, registered the records, and moved the citations to
    // the new cell names, so the honest expectation is now zero. A cell that
    // comes back unbound is a real regression, not a known state.
    expect(scanCaptureEvidence(REPO_ROOT)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The CLI, end to end
// ---------------------------------------------------------------------------

let fixtureRoot;
/** A policy that still carries debt, so the grandfathering arm has something to
 *  grandfather. The live policy's list is empty since cinatra#2791. */
let fixturePolicyPath;

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "s9h-gate-"));
  fixturePolicyPath = join(fixtureRoot, "rollout.json");
  writeFileSync(
    fixturePolicyPath,
    JSON.stringify({
      ...POLICY,
      knownFindings: ["capture/unbound-cell:X1__review-card__chat_thread__pending"],
      knownFindingNotes: {
        "capture/unbound-cell:X1__review-card__chat_thread__pending": "fixture",
      },
    }),
  );
  mkdirSync(join(fixtureRoot, "src", "app", "api", "chat"), { recursive: true });
  mkdirSync(join(fixtureRoot, "scripts", "audit"), { recursive: true });
  // A dispatch file the gate must DISCOVER (it is not on the pinned list), whose
  // parked answer is #2794's first-round sentence.
  writeFileSync(
    join(fixtureRoot, "src", "app", "api", "chat", "held-answer.ts"),
    [
      "export function answer(send: (k: string, v: unknown) => void) {",
      '  send("text", {',
      '    content: "The run is waiting — confirm or skip the recommended skills on the run card above.",',
      "  });",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, "scripts", "audit", "chat-hitl-acceptance-manifest.json"),
    JSON.stringify({
      rows: [
        {
          id: "AC-15",
          proofs: [
            // Deliberately NOT one of the grandfathered cell names: this
            // fixture is the NEW claim a new branch makes, which must fail.
            { file: "test-results/x/README.md", testName: "X9__review-card__chat_thread__pending.png" },
          ],
        },
      ],
    }),
  );
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("runGate over a fixture tree", () => {
  const io = () => ({
    captureIndexPath: join(fixtureRoot, "capture-index.json"),
    manifestPath: join("scripts", "audit", "chat-hitl-acceptance-manifest.json"),
  });

  it("fails the planted pointer sentence and the unbound cell when enforcing", () => {
    writeFileSync(io().captureIndexPath, JSON.stringify({ records: [] }));
    const result = runGate({
      repoRoot: fixtureRoot,
      argv: { enforce: true, branch: "feat/created-later" },
      io: io(),
    });
    expect(result.exitCode).toBe(1);
    const codes = result.failing.map((f) => f.code);
    expect(codes).toContain("pointer-text");
    expect(codes).toContain("capture/unbound-cell");
    expect(result.failing.find((f) => f.code === "pointer-text").detail).toMatch(
      /held-answer\.ts/,
    );
  });

  it("grandfathers a pre-existing cell name even on an enforcing branch", () => {
    // The same fixture tree, citing a cell a policy knows about: the finding is
    // still reported, and it still does not fail. The policy is a FIXTURE one —
    // the live policy's list is empty since cinatra#2791 cleared it, and this
    // arm tests the MECHANISM, which outlives any particular debt.
    writeFileSync(
      join(fixtureRoot, "scripts", "audit", "chat-hitl-acceptance-manifest.json"),
      JSON.stringify({
        rows: [
          {
            criterion: "a pre-existing chat capture",
            proofs: [{ testName: "X1__review-card__chat_thread__pending.png" }],
          },
        ],
      }),
    );
    const result = runGate({
      repoRoot: fixtureRoot,
      argv: { enforce: true, branch: "feat/created-later" },
      io: {
        ...io(),
        policyPath: fixturePolicyPath,
      },
    });
    expect(result.grandfathered.map((f) => f.code)).toContain(
      "capture/unbound-cell",
    );
    expect(result.failing.map((f) => f.code)).toEqual(["pointer-text"]);
  });

  it("finds the same two findings on a grandfathered branch, and fails neither", () => {
    const result = runGate({
      repoRoot: fixtureRoot,
      argv: { branch: GRANDFATHERED, branchCreatedAt: "2026-09-01T00:00:00Z" },
      io: io(),
    });
    expect(result.findings.length).toBeGreaterThanOrEqual(2);
    expect(result.exitCode).toBe(0);
  });
});

describe("the CLI on the real tree", () => {
  it("exits 0 under warn-first, whatever it finds", () => {
    const run = spawnSync(process.execPath, [GATE_CLI, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: ownEnv(NO_PULL_REQUEST_RUN),
    });
    expect(run.status, run.stderr).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.failing).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The two recorded lists may not grow against the base branch (cinatra#3832).
// The comparison is mode-blind on purpose: it never reads `enforcement`,
// `gateLandedAt` or `trunkBranch` (a stated limit of the check).
// ---------------------------------------------------------------------------

describe("chat-hitl-evidence-gate — the recorded lists may not grow against the base", () => {
  const FLOOR = "scripts/ci/chat-hitl-evidence-gate.rollout.json";
  const MODES = ["off", "warn-first", "enforce-all"];
  const LISTS = ["knownFindings", "grandfatheredBranches"];
  const rollout = (over = {}) => ({
    enforcement: "warn-first",
    trunkBranch: "main",
    gateLandedAt: "2026-08-19T00:00:00Z",
    grandfatheredBranches: ["feat/old"],
    knownFindings: ["pointer-text:old.ts:1"],
    ...over,
  });
  const without = (doc, key) => Object.fromEntries(Object.entries(doc).filter(([k]) => k !== key));
  const cleanups = [];
  afterAll(() => cleanups.forEach((c) => c()));

  function guard(base, head, env = PULL_REQUEST_RUN) {
    expect(typeof gateLib.checkFloorAgainstBase).toBe("function");
    const f = makeFloorRepo({ base: { [FLOOR]: base }, head: { [FLOOR]: head } });
    cleanups.push(f.cleanup);
    return gateLib.checkFloorAgainstBase({ repoRoot: f.root, env });
  }

  it("an added entry FAILS in every mode on the base and on the head, naming the entry", () => {
    for (const list of LISTS) {
      for (const baseMode of MODES) {
        for (const headMode of MODES) {
          const head = rollout({ enforcement: headMode, [list]: [...rollout()[list], "new-entry"] });
          const r = guard(rollout({ enforcement: baseMode }), head);
          const at = `${list} base=${baseMode} head=${headMode}`;
          expect(r.status, at).toBe("grew");
          expect(r.lines.join("\n"), at).toContain(`${list} entry new-entry`);
        }
      }
    }
  });

  it("an added entry FAILS whatever type the mode value has, on either side", () => {
    for (const list of LISTS) {
      for (const mode of [{ wrapped: "enforce-all" }, 5, null, ["off"], true, "no-such-mode"]) {
        const grown = { [list]: [...rollout()[list], "new-entry"] };
        const wrongHead = guard(rollout(), rollout({ ...grown, enforcement: mode }));
        const wrongBase = guard(rollout({ enforcement: mode }), rollout(grown));
        for (const r of [wrongHead, wrongBase]) {
          expect(r.status, `${list} ${JSON.stringify(mode)}`).toBe("grew");
          expect(r.ok).toBe(false);
        }
      }
    }
  });

  it("removals PASS, and so does a mode, date or trunk change that leaves the lists alone", () => {
    expect(guard(rollout(), rollout({ knownFindings: [], grandfatheredBranches: [] }))).toMatchObject({ ok: true, status: "held" });
    expect(guard(rollout(), rollout())).toMatchObject({ ok: true, status: "held" });
    const moved = rollout({ enforcement: "off", gateLandedAt: "2030-01-01T00:00:00Z", trunkBranch: "other" });
    expect(guard(rollout(), moved)).toMatchObject({ ok: true, status: "held" });
  });

  it("a null or absent list is the empty list, on both sides", () => {
    for (const list of LISTS) {
      const empty = rollout({ [list]: [] });
      for (const form of [without(empty, list), rollout({ [list]: null })]) {
        expect(guard(empty, form), list).toMatchObject({ ok: true, status: "held" });
        expect(guard(form, empty), list).toMatchObject({ ok: true, status: "held" });
        expect(guard(form, rollout({ [list]: ["new-entry"] })).status, list).toBe("grew");
      }
    }
  });

  it("a list that is not an array of strings FAILS on the head naming the field, and on the base", () => {
    for (const list of LISTS) {
      for (const bad of ["feat/x", 3, { a: 1 }, true, [1], [null], [["x"]]]) {
        const at = `${list} ${JSON.stringify(bad)}`;
        const head = guard(rollout(), rollout({ [list]: bad }));
        expect(head, at).toMatchObject({ ok: false, status: "malformed" });
        expect(head.lines.join("\n"), at).toContain(`${list} is not a list of names`);
        const base = guard(rollout({ [list]: bad }), rollout());
        expect(base, at).toMatchObject({ ok: false, status: "unreadable" });
        expect(base.lines.join("\n"), at).toContain(`${list} is not a list of names`);
      }
    }
  });

  it("an unparsable head, an unparsable base and an unreadable base fail closed", () => {
    for (const text of ["not json", "[]", "null", "5"]) {
      expect(guard(rollout(), text), `head ${text}`).toMatchObject({ ok: false, status: "malformed" });
      expect(guard(text, rollout()), `base ${text}`).toMatchObject({ ok: false, status: "unreadable" });
    }
    const r = guard(rollout(), rollout(), UNREADABLE_BASE_RUN);
    expect(r).toMatchObject({ ok: false, status: "unreadable" });
    expect(r.lines[0]).toMatch(/cannot be compared with the base: the base "origin\/no-such-base-3832" did not resolve/);
  });

  it("a run that is no pull request says so and passes", () => {
    const r = guard(rollout(), rollout({ knownFindings: ["new-entry"] }), NO_PULL_REQUEST_RUN);
    expect(r).toMatchObject({ ok: true, status: "no-base" });
  });

  it("END TO END: base mode off, head adds a known finding; the CLI exits non-zero with and without --enforce", () => {
    // The CLI works out its own root from its location, so it runs from a copy
    // of the scripts it imports inside the fixture repository (head side only).
    const copies = [
      "scripts/ci/chat-hitl-evidence-gate.mjs",
      "scripts/ci/lib/decision-pointer-contract.mjs",
      "scripts/ci/lib/capture-record-contract.mjs",
      "scripts/ci/lib/evidence-gate-rollout.mjs",
      "scripts/audit/lib/floor-base-guard.mjs",
    ];
    const head = Object.fromEntries(copies.map((c) => [c, readFileSync(join(REPO_ROOT, c), "utf8")]));
    head[FLOOR] = rollout({ enforcement: "off", knownFindings: ["pointer-text:a.ts:1"], grandfatheredBranches: [] });
    const f = makeFloorRepo({
      base: { [FLOOR]: rollout({ enforcement: "off", knownFindings: [], grandfatheredBranches: [] }) },
      head,
    });
    cleanups.push(f.cleanup);
    for (const flags of [[], ["--enforce"]]) {
      const run = spawnSync(process.execPath, [join(f.root, copies[0]), ...flags], {
        cwd: f.root,
        encoding: "utf8",
        env: ownEnv(PULL_REQUEST_RUN),
      });
      expect(run.status, flags.join(" ")).toBe(1);
      expect(run.stderr, flags.join(" ")).toContain("knownFindings entry pointer-text:a.ts:1");
    }
  });
});

// ---------------------------------------------------------------------------
// The base is the EVENT's own, not the live branch tip (cinatra#3832, review
// finding): the workflow sets CHAT_HITL_EVIDENCE_BASE from the pull request's
// or the merge group's base SHA.
// ---------------------------------------------------------------------------

describe("chat-hitl-evidence-gate — the comparison takes the event's own base", () => {
  const FLOOR = "scripts/ci/chat-hitl-evidence-gate.rollout.json";
  const rollout = (knownFindings) => ({
    enforcement: "warn-first",
    trunkBranch: "main",
    gateLandedAt: "2026-08-19T00:00:00Z",
    grandfatheredBranches: [],
    knownFindings,
  });
  const cleanups = [];
  afterAll(() => cleanups.forEach((c) => c()));

  /**
   * pinned (the event's base SHA) holds `pinnedList`; the live origin/main has
   * moved on to `liveList`; the checked-out head holds `headList`.
   */
  function fixture({ pinnedList, liveList, headList }) {
    const f = makeFloorRepo({ base: { [FLOOR]: rollout(pinnedList) }, head: { [FLOOR]: rollout(headList) } });
    cleanups.push(f.cleanup);
    const headSha = fixtureGit(f.root, ["rev-parse", "HEAD"]).trim();
    const pinned = fixtureGit(f.root, ["rev-parse", "HEAD~1"]).trim();
    fixtureGit(f.root, ["checkout", "-q", "--detach", pinned]);
    writeFileSync(join(f.root, FLOOR), JSON.stringify(rollout(liveList), null, 2) + "\n");
    fixtureGit(f.root, ["commit", "-q", "-a", "--allow-empty", "-m", "live main moved on"]);
    fixtureGit(f.root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fixtureGit(f.root, ["checkout", "-q", "--detach", headSha]);
    return { root: f.root, pinned };
  }
  const call = (root, env) => {
    expect(typeof gateLib.checkFloorAgainstBase).toBe("function");
    return gateLib.checkFloorAgainstBase({ repoRoot: root, env });
  };

  it("pull request: a pinned base that holds an entry live main has since removed passes an unchanged head", () => {
    const { root, pinned } = fixture({ pinnedList: ["old-entry"], liveList: [], headList: ["old-entry"] });
    const pinnedRun = { ...PULL_REQUEST_RUN, CHAT_HITL_EVIDENCE_BASE: pinned };
    expect(call(root, pinnedRun)).toMatchObject({ ok: true, status: "held" });
    // Without the event's base the live tip is read: the floor is unchanged since
    // the merge base, so it is judged against the merge base and passes (cinatra#5743).
    expect(call(root, PULL_REQUEST_RUN)).toMatchObject({ ok: true, status: "held", ref: pinned, mergeBase: pinned });
    // An entry the change adds still fails against the live tip.
    const added = fixture({ pinnedList: ["old-entry"], liveList: [], headList: ["old-entry", "new-entry"] });
    expect(call(added.root, PULL_REQUEST_RUN)).toMatchObject({ ok: false, status: "grew" });
  });

  it("pull request: growth against the pinned base still fails, naming the entry", () => {
    const { root, pinned } = fixture({ pinnedList: [], liveList: [], headList: ["new-entry"] });
    const r = call(root, { ...PULL_REQUEST_RUN, CHAT_HITL_EVIDENCE_BASE: pinned });
    expect(r).toMatchObject({ ok: false, status: "grew" });
    expect(r.lines.join("\n")).toContain("knownFindings entry new-entry");
  });

  it("merge group: growth against the group's base_sha fails", () => {
    const { root, pinned } = fixture({ pinnedList: [], liveList: [], headList: ["new-entry"] });
    const r = call(root, { GITHUB_EVENT_NAME: "merge_group", CHAT_HITL_EVIDENCE_BASE: pinned });
    expect(r).toMatchObject({ ok: false, status: "grew" });
    expect(r.lines.join("\n")).toContain("knownFindings entry new-entry");
  });

  it("merge group: an unchanged head passes against the group's base_sha", () => {
    const { root, pinned } = fixture({ pinnedList: ["old-entry"], liveList: [], headList: ["old-entry"] });
    expect(call(root, { GITHUB_EVENT_NAME: "merge_group", CHAT_HITL_EVIDENCE_BASE: pinned })).toMatchObject({
      ok: true,
      status: "held",
    });
  });

  it("merge group with no base named fails closed instead of passing as no-base", () => {
    const { root } = fixture({ pinnedList: [], liveList: [], headList: ["new-entry"] });
    const r = call(root, { GITHUB_EVENT_NAME: "merge_group" });
    expect(r).toMatchObject({ ok: false, status: "unreadable" });
    expect(r.lines.join("\n")).toMatch(/merge group's but CHAT_HITL_EVIDENCE_BASE is empty/);
  });

  it("the workflow step sets CHAT_HITL_EVIDENCE_BASE from the merge group's or the pull request's base SHA", () => {
    const text = readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8");
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l === "      - name: chat-HITL Evidence Gate");
    expect(at, "the step is missing").toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > at && /^ {6}(- |#)/.test(l));
    const step = lines.slice(at, end === -1 ? undefined : end).join("\n");
    expect(step).toContain("        env:\n          CHAT_HITL_EVIDENCE_BASE: ${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || github.event.pull_request.base.sha }}\n");
    expect(step).toContain("node scripts/ci/chat-hitl-evidence-gate.mjs");
  });
});

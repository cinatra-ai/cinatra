/**
 * THE PRODUCER INVENTORY (cinatra#2928, epic #2926 W2a).
 *
 * "Every way of creating an agent run goes through launch" is the runner's
 * whole claim, and a claim nobody can walk is a claim. This suite walks it, off
 * the real tree:
 *
 *   · every producer the coordinator's inventory names EXISTS, in the module it
 *     names, and really creates a run there;
 *   · every producer it names as ROUTED calls `launchAgentRun` in that module —
 *     read off the source, not asserted;
 *   · every producer it names as UNROUTED still creates a run directly, and
 *     names the slice that routes it. A row that goes stale in either direction
 *     is red the same day;
 *   · the two lists agree with the creation FENCE, which is the mechanical half:
 *     a module that creates a run outside the coordinator and is on neither list
 *     fails the fence, so the inventory cannot quietly miss one.
 *
 * The point of reading the tree rather than a registry is that a new producer
 * cannot be added by editing this list — it has to survive the fence too.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  RUN_PRODUCERS,
  UNROUTED_PRODUCERS,
} from "../lifecycle-coordinator";
import {
  CREATE_ALLOWLIST,
  OWED_BY_ADAPTER,
  PENDING_INPUT_CALLERS,
  // The gate is a plain `.mjs` module with no declarations; the three imports
  // above are data, and reading them HERE is the point — the suite compares the
  // gate's own lists with the runner's rather than a copy of either.
} from "../../../../scripts/audit/run-creation-fence.mjs";

const REPO_ROOT = join(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

/**
 * Read only lines that RUN.
 *
 * The same rule the fence applies: a module that EXPLAINS the creation seam in
 * prose is not creating a run, and a scan that could not tell the two apart
 * would fail every module that documents itself.
 */
function executable(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

/** Does this module create an agent run at all — by either creator? */
function createsARun(raw: string): boolean {
  const source = executable(raw);
  return (
    /(?<![A-Za-z0-9_.])createAgentRun\s*\(/.test(source) ||
    /(?<![A-Za-z0-9_.])createAgentRunPendingInput\s*\(/.test(source)
  );
}

/**
 * Does this module reach the coordinator's launch entry?
 *
 * BY CALL OR BY IMPORT. A module that imports `launchAgentRun` — aliased or not
 * — can launch under any spelling, so the whole-tree pass below would never see
 * it if the only signal were the literal call. Reading the import is the same
 * trick the creation fence uses on the creators, and for the same reason.
 */
function callsLaunch(raw: string): boolean {
  const source = executable(raw);
  if (/(?<![A-Za-z0-9_.])launchAgentRun\s*\(/.test(source)) return true;
  return /import[\s\S]{0,400}?(?<![A-Za-z0-9_])launchAgentRun(?![A-Za-z0-9_])[\s\S]{0,200}?from\s+["'][^"']*lifecycle-coordinator["']/.test(
    source,
  );
}

/**
 * Does this module launch UNDER THIS PRODUCER'S OWN KEY?
 *
 * "The module contains a launch somewhere" is not the claim the inventory
 * makes. Three producers live in `run-actions.ts` and a fourth was added to it
 * mid-slice; a module-level check cannot tell them apart, so a row could be
 * added, or forgotten, with the suite green either way. Every launch names the
 * producer it is, and that name is what is read back here.
 */
function launchesAs(raw: string, key: string): boolean {
  return new RegExp(String.raw`producer:\s*["'\`]${key}["'\`]`).test(executable(raw));
}

/**
 * WHERE A RUN'S START PLACE COMES FROM, per producer (cinatra#7660).
 *
 * `from` says what fills it, and `test` is the real-database test that starts a
 * run this way. `open` names, in words, every start by
 * this producer that stores none yet. A producer can have both.
 */
type StartPlace = { from: string; test: string; open?: string } | { open: string };
const STARTED_RUN_TEST = "packages/agents/src/__tests__/start-place-of-a-started-run-7660.integration.test.ts";
const OUTSIDE_ANY_PLACE = "a start by a person outside any place: open until a maintainer decision";
const START_PLACES: Record<string, StartPlace> = {
  chat_or_widget_dispatch: {
    from: "called by a run: the start place of that run",
    test: "src/lib/__tests__/a-run-starts-a-run-over-the-tool-route-7660.integration.test.ts",
    open: `called by a conversation (cinatra#7139); called by a person's own AI client: ${OUTSIDE_ANY_PLACE}`,
  },
  registry_run_action: { open: OUTSIDE_ANY_PLACE },
  run_page_pending: { open: OUTSIDE_ANY_PLACE },
  run_page_create_and_trigger: {
    from: "started from the page of a place: that place, the personal area included",
    test: STARTED_RUN_TEST,
    open: "Run on the general Agents page: the dialog that asks for the scope (cinatra#7916, cinatra#7918)",
  },
  run_page_dev_preview: { open: "the start place of the run whose page shows the preview: a later part of cinatra#7660" },
  agent_as_tool: { open: "a run cannot call this tool today" },
  external_a2a_invocation: { open: "what a service account may start waits for a maintainer decision" },
  lifecycle_repair: {
    from: "the start place of the run it repairs",
    test: "packages/agents/src/__tests__/lifecycle-repair-dispatch.integration.test.ts",
  },
  recurring_trigger_tick: {
    from: "the start place of the run it copies (cinatra#6436)",
    test: "packages/agents/src/__tests__/a-scheduled-copy-is-under-the-teams-waiver-6436.integration.test.ts",
  },
  schedule_confirm: { open: "a schedule stated in a conversation (cinatra#7138)" },
  external_agent_message: { open: OUTSIDE_ANY_PLACE },
  agent_builder_in_process: { open: OUTSIDE_ANY_PLACE },
};

// The producer and anchor must be asserted on the same row.
function assertsStartPlace(source: string, key: string): boolean {
  const file = ts.createSourceFile("test.ts", source, ts.ScriptTarget.Latest);

  function matchesRow(row: ts.Expression): boolean {
    if (!ts.isObjectLiteralExpression(row)) return false;
    const fields = row.properties.filter(ts.isPropertyAssignment);
    const producer = fields.find((field) => ["launch_producer", "launchProducer"].includes(field.name.getText(file)));
    return !!producer && ts.isStringLiteral(producer.initializer) && producer.initializer.text === key &&
      fields.some((field) => ["launch_scope_anchor", "launchScopeAnchor"].includes(field.name.getText(file)));
  }

  function visit(node: ts.Node): true | undefined {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression;
      const expected = node.arguments[0];
      if (
        expected && (name.text === "toEqual" || name.text === "toMatchObject") &&
        ts.isCallExpression(expression) && expression.expression.getText(file) === "expect"
      ) {
        const rows = ts.isArrayLiteralExpression(expected) ? expected.elements : [expected];
        if (rows.some(matchesRow)) return true;
      }
    }
    return ts.forEachChild(node, visit);
  }
  return visit(file) ?? false;
}

function checkStartPlace(key: string, place: StartPlace) {
  if (place.open !== undefined) expect(place.open.trim().length, `${key} is open without a reason`).toBeGreaterThan(20);
  if (!("from" in place)) {
    expect(place, `${key} missing source`).not.toHaveProperty("test");
    return;
  }
  expect(place.from.trim(), `${key} missing source`).not.toBe("");
  expect(place.test).toMatch(/\.integration\.test\.ts$/);
  expect(assertsStartPlace(read(place.test), key), `${place.test} missing start place assertion for ${key}`).toBe(true);
}

describe("the run-producer inventory", () => {
  // red-first-pin: says for every producer where the start place comes from, or names it as open
  it("says for every producer where the start place comes from, or names it as open", () => {
    expect(Object.keys(START_PLACES).sort()).toEqual(RUN_PRODUCERS.map((p) => p.key).sort());
    for (const [key, place] of Object.entries(START_PLACES)) checkStartPlace(key, place);
  });

  it.each(["", "  "])("rejects a blank source %j", (from) => {
    expect(() => checkStartPlace("run_page_create_and_trigger", { from, test: STARTED_RUN_TEST }))
      .toThrow("missing source");
  });

  it("requires a source when an open producer also lists a test", () => {
    const place = { open: OUTSIDE_ANY_PLACE, test: STARTED_RUN_TEST };
    expect(() => checkStartPlace("run_page_create_and_trigger", place)).toThrow("missing source");
  });

  it("rejects a test for another producer", () => {
    expect(() => checkStartPlace("lifecycle_repair", { from: "the repaired run", test: STARTED_RUN_TEST }))
      .toThrow("missing start place assertion");
  });

  it("requires both fields on the same expected row", () => {
    const source = `expect(rows).toEqual([
      { launch_producer: "lifecycle_repair" },
      { launch_producer: "chat_or_widget_dispatch", launch_scope_anchor: place },
    ])`;
    expect(assertsStartPlace(source, "lifecycle_repair")).toBe(false);
  });

  it("rejects a padded blank reason", () => {
    expect(() => checkStartPlace("registry_run_action", { open: " ".repeat(21) })).toThrow("without a reason");
  });

  it("names every producer exactly once", () => {
    const keys = RUN_PRODUCERS.map((p) => p.key);
    expect(new Set(keys).size, `duplicate producer key: ${keys.join(", ")}`).toBe(keys.length);
    expect(keys.length).toBeGreaterThan(0);
  });

  it.each(RUN_PRODUCERS.map((p) => [p.key, p] as const))(
    "%s: its module really starts runs",
    (_key, producer) => {
      const source = read(producer.module);
      expect(
        createsARun(source) || callsLaunch(source),
        `${producer.module} neither creates a run nor launches one — the inventory row is stale`,
      ).toBe(true);
    },
  );

  it.each(RUN_PRODUCERS.filter((p) => p.routed).map((p) => [p.key, p] as const))(
    "%s: a ROUTED producer creates through launch",
    (_key, producer) => {
      const source = read(producer.module);
      expect(
        callsLaunch(source),
        `${producer.module} is recorded as routed but never calls launchAgentRun`,
      ).toBe(true);
      expect(
        launchesAs(source, producer.key),
        `${producer.module} launches, but nothing in it launches as "${producer.key}" — the row names a producer the module does not have`,
      ).toBe(true);
      // …and it does NOT still create around it. The coordinator and the store
      // are the two modules where the creators may be named at all.
      if (!CREATE_ALLOWLIST.has(producer.module)) {
        expect(
          createsARun(source),
          `${producer.module} is recorded as routed but still creates a run directly`,
        ).toBe(false);
      }
    },
  );

  it.each(UNROUTED_PRODUCERS.map((p) => [p.key, p] as const))(
    "%s: an UNROUTED producer still creates directly, and names its owner",
    (_key, producer) => {
      const source = read(producer.module);
      expect(
        createsARun(source),
        `${producer.module} is recorded as unrouted but no longer creates a run — strike the row`,
      ).toBe(true);
      expect(producer.tracking ?? "").not.toEqual("");
      expect(
        (producer.tracking ?? "").length,
        "an obligation with no named owner is indistinguishable from a waiver",
      ).toBeGreaterThan(20);
    },
  );

  it("agrees with the creation fence about which modules are owed", () => {
    // The two lists are written for different readers — one for a person
    // reading the runner, one for the gate — so this is what stops them
    // drifting apart.
    expect([...UNROUTED_PRODUCERS.map((p) => p.module)].sort()).toEqual(
      Object.keys(OWED_BY_ADAPTER).sort(),
    );
  });

  it("keeps the pre-dispatch creator's callers enumerated", () => {
    // The second creator is not banned outright, so the only thing standing
    // between it and a silent second road is this enumeration. Every recorded
    // caller must really call it.
    for (const rel of Object.keys(PENDING_INPUT_CALLERS)) {
      if (rel.startsWith("scripts/")) continue;
      expect(
        /(?<![A-Za-z0-9_.])createAgentRunPendingInput\s*\(/.test(executable(read(rel))),
        `${rel} is recorded as a pre-dispatch creator caller but no longer calls it`,
      ).toBe(true);
    }
  });

  it("names EVERY producer the TREE launches under — a launch the inventory does not know is a producer nobody counted", () => {
    // THE REVERSE DIRECTION, and the one that catches an omission. The check
    // above walks the list and looks for each row in the tree; this walks the
    // WHOLE TRACKED TREE and looks for each launch in the list.
    //
    // THE WHOLE TREE, not the modules the list already names. Scanning only the
    // listed modules could never discover a launch in a module nobody had
    // listed, which is the shape of every omission that matters: a new producer
    // arrives in a new file. The now-withdrawn `release_now_recurring_copy`
    // (cinatra#2972) was the worked example: added mid-slice, it passed the
    // forward check by living in a module that already launched, and a
    // genuinely new module would have passed both.
    const tracked = execSync(
      'git ls-files "src/**/*.ts" "src/**/*.tsx" "packages/**/*.ts" "packages/**/*.tsx"',
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )
      .split("\n")
      .filter(Boolean)
      .filter((rel) => !rel.includes("/__tests__/") && !/\.test\.tsx?$/.test(rel));

    const known = new Set(RUN_PRODUCERS.map((p) => p.key));
    const unlisted = new Map<string, string>();
    const launchingModules = new Set<string>();
    for (const rel of tracked) {
      const source = executable(read(rel));
      if (!callsLaunch(source)) continue;
      launchingModules.add(rel);
      for (const m of source.matchAll(/producer:\s*["'`]([a-z0-9_]+)["'`]/g)) {
        if (!known.has(m[1])) unlisted.set(m[1], rel);
      }
    }
    expect(
      [...unlisted].map(([key, rel]) => `${key} (${rel})`).sort(),
      "these producers launch runs and the inventory does not name them",
    ).toEqual([]);

    // …and no module may launch WITHOUT naming a producer at all, which is the
    // other way a launch escapes the count.
    const listed = new Set(RUN_PRODUCERS.map((p) => p.module));
    const nameless = [...launchingModules]
      .filter((rel) => !listed.has(rel) && rel !== "packages/agents/src/lifecycle-coordinator.ts")
      .sort();
    expect(
      nameless,
      "these modules call launchAgentRun and the inventory names none of them",
    ).toEqual([]);
  });

  it("routes every producer that is not explicitly owed", () => {
    const owed = new Set(Object.keys(OWED_BY_ADAPTER));
    for (const producer of RUN_PRODUCERS) {
      if (producer.routed) continue;
      expect(
        owed.has(producer.module),
        `${producer.module} is unrouted but the fence does not know it — an unowned bypass`,
      ).toBe(true);
    }
  });
});

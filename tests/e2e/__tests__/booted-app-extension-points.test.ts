// THE BOOTED APPLICATION'S EXPECTED-FAILURE LIST ONLY SHRINKS (cinatra#5057).
//
// The upload walk (tests/e2e/extensions-upload/upload-any-kind.spec.ts) asserts
// each extension point of a made-up package on a booted application, and its one
// expected-failure list stands in tests/e2e/extensions-upload/booted-app-points.ts.
// That walk needs a running application; this comparison of two files does not,
// so it runs here, in the root vitest suite every pull request runs, the way the
// in-process border proof guards its own list
// (src/lib/__tests__/made-up-extension-border-proof.test.ts, last describe).
//
// The list is read with the shared reader (scripts/audit/lib/expected-failure-list.mjs)
// and compared with the copy on the pull request's base branch through the shared
// floor base guard (scripts/audit/lib/floor-base-guard.mjs): with no base named
// (a push, a local run) the guard says so and passes; on a pull request's run a
// base it cannot read fails, except that the change introducing the list has no
// copy on its base.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { compareFloorWithBase } from "../../../scripts/audit/lib/floor-base-guard.mjs";
import {
  listGrowth,
  parseExpectedFailureIds,
} from "../../../scripts/audit/lib/expected-failure-list.mjs";
import {
  BOOTED_APP_POINTS,
  EXPECTED_FAILURE_REASONS,
  EXPECTED_FAILURES,
  REASON_PLACEHOLDERS,
} from "../extensions-upload/booted-app-points";
import {
  fillStatedReason,
  judgeListedPoint,
  listedPointMarkerName,
} from "../extensions-upload/booted-app-point-verdict";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIST_REL = "tests/e2e/extensions-upload/booted-app-points.ts";
const SPEC_REL = "tests/e2e/extensions-upload/upload-any-kind.spec.ts";

const POINTS_BEGIN = "// BEGIN POINTS";
const POINTS_END = "// END POINTS";

/** The point ids of the POINTS block in a copy of the list's file (one `  "<id>",` line each). */
export function parseBootedAppPointIds(text: string): string[] {
  const lines = text.split("\n");
  const begin = lines.findIndex((l) => l.trim() === POINTS_BEGIN);
  const end = lines.findIndex((l) => l.trim() === POINTS_END);
  if (begin < 0 || end < begin) throw new Error("the points block markers are missing");
  const ids: string[] = [];
  for (const line of lines.slice(begin + 1, end)) {
    const m = /^\s*"([^"]+)",?\s*$/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

/**
 * True when `issue` is a real issue reference: `<repo>#<number>`, the
 * repository name in lower-case letters, digits and hyphens (`cinatra#5533`).
 * A placeholder (`cinatra#123-TBD`, `NEEDS-ISSUE: …`) is not one. This is the
 * booted-app list's own policy; the in-process border proof keeps its own.
 */
export function isIssueReference(issue: string): boolean {
  return /^[a-z0-9-]+#[1-9]\d*$/.test(issue);
}

/**
 * The `point(...)` calls of a source text, read with the TypeScript parser: a
 * call expression whose callee is the identifier `point`. A call whose first
 * argument is a string literal (or a template without substitutions) gives its
 * id; any other first argument cannot be read and is reported by its line.
 */
export function readPointCalls(source: string, fileName = "spec.ts"): { ids: string[]; unread: string[] } {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ids: string[] = [];
  const unread: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "point") {
      const first = node.arguments[0];
      if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        ids.push(first.text);
      } else {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        unread.push(`line ${line + 1}: ${node.getText(file).split("\n")[0]}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { ids, unread };
}

/** The faults of a source's point calls against the points of the walk: one line each. */
export function pointCallFaults(source: string, points: readonly string[]): string[] {
  const { ids, unread } = readPointCalls(source);
  const faults = unread.map((u) => `unread point call (its id is not a literal) at ${u}`);
  for (const id of points) {
    const n = ids.filter((x) => x === id).length;
    if (n !== 1) faults.push(`point ${JSON.stringify(id)} is called ${n} times (wanted: once)`);
  }
  for (const id of new Set(ids)) {
    if (!points.includes(id)) faults.push(`point ${JSON.stringify(id)} is not in the points block`);
  }
  return faults;
}

const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

describe("the booted application's extension points stand on a list that only shrinks", () => {
  const listText = read(LIST_REL);
  const head = parseExpectedFailureIds(listText);

  it("the blocks in the list's file are the list and the points the walk runs", () => {
    expect([...head].sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
    expect(parseBootedAppPointIds(listText)).toEqual([...BOOTED_APP_POINTS]);
  });

  it("every listed point names a point of the walk, an issue and its reason", () => {
    for (const [id, issue] of Object.entries(EXPECTED_FAILURES)) {
      expect(BOOTED_APP_POINTS as readonly string[], `listed point ${id}`).toContain(id);
      expect(isIssueReference(issue), `the issue of ${id} is a real issue reference: ${JSON.stringify(issue)}`).toBe(true);
      expect(typeof EXPECTED_FAILURE_REASONS[id], `the stated reason of ${id} is a text`).toBe("string");
    }
    expect(Object.keys(EXPECTED_FAILURE_REASONS).sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
  });

  it("every stated reason is a non-empty exact text naming only declared placeholders", () => {
    for (const [id, reason] of Object.entries(EXPECTED_FAILURE_REASONS)) {
      expect(typeof reason, `the stated reason of ${id} is a text, not a pattern`).toBe("string");
      expect(reason.trim().length, `the stated reason of ${id} is not empty`).toBeGreaterThan(0);
      for (const [, name] of reason.matchAll(/\{([^{}]*)\}/g)) {
        expect(REASON_PLACEHOLDERS as readonly string[], `{${name}} in the reason of ${id}`).toContain(name);
      }
    }
  });

  it("a stated reason is filled from the cell's values; a named value the cell did not give is reported", () => {
    expect(fillStatedReason("of {package} at {package}", { package: "p-1" })).toEqual({
      ok: true,
      text: "of p-1 at p-1",
    });
    // A value the text does not name is fine.
    expect(fillStatedReason("plain", { package: "p" })).toEqual({ ok: true, text: "plain" });
    expect(fillStatedReason("of {package}", {})).toEqual({ ok: false, missing: "package" });
  });

  it("the host-port point's reason is the clean refusal, word for word", () => {
    const reason = EXPECTED_FAILURE_REASONS["connector.host-port-install"]!;
    for (const pkg of [
      "@quorvane/upload-walk-mj3k9x2apl-port-connector",
      // A run tag with a hyphen (E2E_UPLOAD_RUN_TAG may carry one).
      "@quorvane/upload-walk-ci-run-7pl-port-connector",
    ]) {
      expectCleanRefusalEqualsOnly(reason, pkg);
    }
  });

  function expectCleanRefusalEqualsOnly(reason: string, pkg: string): void {
    const filled = fillStatedReason(reason, { package: pkg });
    if (!filled.ok) throw new Error(`the reason names {${filled.missing}}`);
    const text = filled.text;
    // The message as the product composes it, piece by piece.
    // src/lib/extension-host-context.ts:1516-1519 — an ungranted port's refusal.
    const portRefusal = (port: string, prop: string) =>
      `[ExtensionHostContext] ${pkg}: host port "${port}".${prop} accessed but NOT GRANTED — ` +
      `add "${port}" to the extension manifest's cinatra.requestedHostPorts (least-privilege).`;
    // src/lib/extension-install-pipeline.ts:925-938 — a fresh install the probe refused.
    const pipeline = (gateReason: string, bytesNote: string) =>
      `install of ${pkg}@1.0.0 could not activate ` +
      `(${gateReason}): nothing was committed. No install-op journal, grant or ` +
      `provenance was written, ${bytesNote}, and the implementation bundled in the ` +
      `image stays in service.`;
    // packages/extensions/src/index.ts:1959-1962 — the placeholder row rolled back.
    const dispatcher = (reasonText: string) =>
      `install of ${pkg} did not finalize the real-integrity pipeline ` +
      `(${reasonText}) — the package is not anchorable; the placeholder ` +
      `install row was rolled back so a re-install re-runs the pipeline.`;
    // src/lib/extension-runtime-activate.ts:299 (probe) and :1315 (supplied road);
    // the spec's own prefix for a refusal read off the toast.
    const shown = (port: string, prop: string, bytesNote: string) =>
      `the upload screen refused the install: ${dispatcher(
        `supplied-install-failed:${pipeline(`register-threw:${portRefusal(port, prop)}`, bytesNote)}`,
      )}`;
    const removed = "the failed digest was GC'd";
    const leftOnDisk = "the materialized bytes are still on disk and need clearing";

    expect(shown("capabilities", "registerProvider", removed)).toBe(text);
    // A refusal that left the bytes on disk is not the listed one.
    expect(shown("capabilities", "registerProvider", leftOnDisk)).not.toBe(text);
    // Another port, or another property of the port, is not it either.
    expect(shown("settings", "registerProvider", removed)).not.toBe(text);
    expect(shown("capabilities", "resolveProviders", removed)).not.toBe(text);
    // Nor the dispatcher's other ending (no placeholder row rolled back), nor more text after it.
    expect(
      shown("capabilities", "registerProvider", removed).replace(
        "the package is not anchorable; the placeholder install row was rolled back so a re-install re-runs the pipeline.",
        "the new digest is not anchorable; the previous install (if any) was left intact.",
      ),
    ).not.toBe(text);
    expect(`${shown("capabilities", "registerProvider", removed)} More.`).not.toBe(text);
  }

  it("an issue is a real issue reference, never a placeholder", () => {
    expect(isIssueReference("cinatra#123")).toBe(true);
    expect(isIssueReference("cinatra-ui#5533")).toBe(true);
    for (const bad of ["cinatra#123-TBD", "NEEDS-ISSUE: x", "", "#123", "Cinatra#123", "cinatra#", "cinatra #123", "cinatra#0", "cinatra#007"]) {
      expect(isIssueReference(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("the walk asserts every point, each once, by a call the parser reads", () => {
    expect(pointCallFaults(read(SPEC_REL), BOOTED_APP_POINTS)).toEqual([]);
  });

  it("point calls are counted by the parser, not by their text", () => {
    const pts = ["a.one"];
    // A call split over lines counts once.
    expect(pointCallFaults('await point(\n  "a.one",\n  async () => {},\n);', pts)).toEqual([]);
    // A template without substitutions is a literal.
    expect(pointCallFaults("point(`a.one`, f);", pts)).toEqual([]);
    // The token in a comment or in a string counts zero.
    expect(readPointCalls('// point("a.one", f)\nconst s = \'point("a.one", f)\';').ids).toEqual([]);
    expect(pointCallFaults('// point("a.one", f)', pts)).toEqual(['point "a.one" is called 0 times (wanted: once)']);
    // A computed first argument cannot be read and fails by name.
    const computed = pointCallFaults('point("a.one", f);\npoint(ids[0], f);', pts);
    expect(computed).toHaveLength(1);
    expect(computed[0]).toMatch(/^unread point call \(its id is not a literal\) at line 2: point\(ids\[0\], f\)$/);
    expect(pointCallFaults('point(`a.${x}`, f); point("a.one", f);', pts)[0]).toMatch(/^unread point call/);
    // Two calls fail.
    expect(pointCallFaults('point("a.one", f);\npoint("a.one", g);', pts)).toEqual([
      'point "a.one" is called 2 times (wanted: once)',
    ]);
    // A call with an id outside the points block fails.
    expect(pointCallFaults('point("a.one", f); point("b.two", f);', pts)).toEqual([
      'point "b.two" is not in the points block',
    ]);
    // An awaited call whose answer is assigned, or tested, counts once.
    expect(pointCallFaults('const ok = await point("a.one", f);\nif (!ok) return;', pts)).toEqual([]);
    expect(pointCallFaults('if (await point(\n  "a.one",\n  f,\n)) { g(); }', pts)).toEqual([]);
    // A declaration named point is no call.
    expect(pointCallFaults('async function point(id, run) {}\npoint("a.one", f);', pts)).toEqual([]);
    // The three-argument form (the facts for a stated reason) counts once.
    expect(pointCallFaults('await point(\n  "a.one",\n  async () => {},\n  { package: name },\n);', pts)).toEqual([]);
  });

  it("a listed point that passed once fails every later attempt of the run", () => {
    const base = { id: "a.one", issue: "cinatra#1", reason: "the page draws: none", values: {} };
    // Passed now: the attempt fails, and asks for the marker.
    expect(judgeListedPoint({ ...base, markerExists: false, outcome: { threw: false } })).toEqual({
      fail: "a.one now PASSES: remove it from EXPECTED_FAILURES (cinatra#1)",
      writeMarker: true,
    });
    // An earlier attempt passed: a later attempt still fails, whatever it saw.
    const earlier = {
      fail: "a.one PASSED in an earlier attempt of this run: remove it from EXPECTED_FAILURES (cinatra#1)",
      writeMarker: false,
    };
    expect(judgeListedPoint({ ...base, markerExists: true, outcome: null })).toEqual(earlier);
    expect(
      judgeListedPoint({ ...base, markerExists: true, outcome: { threw: true, message: "the page draws: none" } }),
    ).toEqual(earlier);
    // No marker, fails as listed: the point did not hold, and the attempt goes on.
    expect(
      judgeListedPoint({ ...base, markerExists: false, outcome: { threw: true, message: "the page draws: none" } }),
    ).toEqual({ held: false });
    // Fails for another reason: the attempt fails, no marker.
    const other = judgeListedPoint({ ...base, markerExists: false, outcome: { threw: true, message: "timeout" } });
    expect(other).toMatchObject({ writeMarker: false });
    expect("fail" in other && other.fail).toBe(
      'a.one fails, but not for its stated reason "the page draws: none": timeout',
    );
    // Equality, not a substring: the stated text with more after it is another reason.
    expect(
      judgeListedPoint({
        ...base,
        markerExists: false,
        outcome: { threw: true, message: "the page draws: none, and bytes were left" },
      }),
    ).toMatchObject({ writeMarker: false });
    // Placeholders are filled from the cell's values before the comparison.
    const named = { ...base, reason: "refused: {package}", values: { package: "@q/a-b-connector" } };
    expect(
      judgeListedPoint({ ...named, markerExists: false, outcome: { threw: true, message: "refused: @q/a-b-connector" } }),
    ).toEqual({ held: false });
    // A placeholder the cell gave no value for fails by name.
    expect(
      judgeListedPoint({
        ...named,
        values: {},
        markerExists: false,
        outcome: { threw: true, message: "refused: @q/a-b-connector" },
      }),
    ).toEqual({
      fail: "a.one: the stated reason names {package} but the cell gave no package",
      writeMarker: false,
    });
    // The marker's name comes from the point id.
    expect(listedPointMarkerName("artifact.object-type-listed")).toBe("artifact.object-type-listed.passed");
  });

  it("an entry for a point the base has is growth; an entry for a new point is its seed", () => {
    const base = { listed: ["a"], points: ["a", "b"] };
    expect(listGrowth(base, ["a", "b"]), "b is a point of the base").toEqual(["b"]);
    expect(listGrowth(base, ["a", "c"]), "c is a new point").toEqual([]);
    expect(listGrowth(base, []), "a removed entry is not growth").toEqual([]);
  });

  it("no point joins the list against the base", () => {
    const result = compareFloorWithBase({
      gate: "booted-app-extension-points",
      floorPath: LIST_REL,
      headFloor: head,
      parse: (text: string) => ({ listed: parseExpectedFailureIds(text), points: parseBootedAppPointIds(text) }),
      grown: (base: { listed: string[]; points: string[] }, headIds: string[]) => listGrowth(base, headIds),
      repoRoot: REPO_ROOT,
    });
    // The pull request that introduces the list has no copy on its base: the
    // list is new, so it cannot have grown. Every other unreadable base fails.
    const introduced =
      result.status === "unreadable" && result.lines.some((l: string) => l.includes(`${LIST_REL} is not on the base`));
    expect(result.ok || introduced, result.lines.join("\n")).toBe(true);
  }, 90_000);
});

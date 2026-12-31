import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isVisitedDocument,
  LOCK_LINE_LIMIT,
  selectConnectorSetupRoutes,
  SMOKE_WALK_BUDGET_MS,
  visitProblem,
  walkSmokeSurfaces,
  withSlowVisitReading,
  type LockLine,
  type SmokeVisit,
} from "../dev-hmr-smoke/smoke-walk";

describe("the bounded warm-session smoke", () => {
  it("takes two distinct setup routes in stable path order without privileging a connector", () => {
    const descriptor = (slug: string) => ({ packageId: `@example/${slug}`, slug, setupSubroute: "setup" });
    const descriptors = [descriptor("d"), descriptor("a"), descriptor("c"), descriptor("b"), descriptor("a")];
    expect(selectConnectorSetupRoutes(descriptors)).toEqual([
      "/connectors/example/a/setup", "/connectors/example/b/setup",
    ]);
    expect(selectConnectorSetupRoutes([...descriptors].reverse())).toEqual(selectConnectorSetupRoutes(descriptors));
    expect(selectConnectorSetupRoutes([])).toEqual([]);
  });

  it("grants 180s to each route only on its first visit, then 90s across phases", async () => {
    const check = vi.fn(async () => null);
    const options = { routes: ["/connectors", "/agents", "/connectors/example/a/setup"], visitedRoutes: new Set<string>(), deadline: SMOKE_WALK_BUDGET_MS, now: () => 0, check, report: () => undefined };
    await walkSmokeSurfaces({ ...options, phase: "warm" });
    await walkSmokeSurfaces({ ...options, phase: "warm" });
    await walkSmokeSurfaces({ ...options, phase: "post-recompile" });
    expect(check.mock.calls).toEqual([
      ["/connectors", 180_000], ["/agents", 180_000], ["/connectors/example/a/setup", 180_000],
      ["/connectors", 90_000], ["/agents", 90_000], ["/connectors/example/a/setup", 90_000],
      ["/connectors", 90_000], ["/agents", 90_000], ["/connectors/example/a/setup", 90_000],
    ]);
  });

  it("uses the remaining total budget and stops before starting another route", async () => {
    let now = SMOKE_WALK_BUDGET_MS - 25_000;
    const check = vi.fn(async () => { now += 25_000; return null; });
    const failures = await walkSmokeSurfaces({ phase: "post-recompile", routes: ["/agents", "/connectors"], visitedRoutes: new Set<string>(), deadline: SMOKE_WALK_BUDGET_MS, now: () => now, check, report: () => undefined });
    expect(check.mock.calls).toEqual([["/agents", 25_000]]);
    expect(failures).toEqual([expect.stringContaining("[post-recompile] /connectors: total smoke budget exhausted")]);
    expect(SMOKE_WALK_BUDGET_MS).toBeLessThan(600_000);
  });

  it("bounds cold precompilation separately while charging the same total deadline", async () => {
    let now = 0;
    const check = vi.fn(async () => { now += 100_000; return null; });
    await walkSmokeSurfaces({ phase: "precompile", routes: ["/agents", "/connectors/example/a/setup"], visitedRoutes: new Set<string>(), deadline: 150_000, now: () => now, check, report: () => undefined });
    expect(check.mock.calls).toEqual([["/agents", 150_000], ["/connectors/example/a/setup", 50_000]]);
  });

  it.each(["HTTP 500", "rendered error surface: Build Error"])("stops on %s and keeps its elapsed timing", async (problem) => {
    let now = 0;
    const visits: SmokeVisit[] = [];
    const check = vi.fn(async () => { now += 740; return problem; });
    const failures = await walkSmokeSurfaces({ phase: "post-recompile", routes: ["/connectors/example/a/setup", "/agents"], visitedRoutes: new Set<string>(), deadline: SMOKE_WALK_BUDGET_MS, now: () => now, check, report: (visit) => visits.push(visit) });
    expect(check).toHaveBeenCalledTimes(1);
    expect(failures).toEqual([`[post-recompile] /connectors/example/a/setup after 740ms: ${problem}`]);
    expect(visits).toEqual([
      { phase: "post-recompile", route: "/connectors/example/a/setup", state: "start", budgetMs: 90_000 },
      { phase: "post-recompile", route: "/connectors/example/a/setup", state: "failed", budgetMs: 90_000, elapsedMs: 740, failure: problem },
    ]);
  });

  it("preserves a thrown recompile navigation error instead of trying the next surface", async () => {
    const check = vi.fn(async () => { throw new Error("navigation timed out"); });
    const failures = await walkSmokeSurfaces({ phase: "post-recompile", routes: ["/connectors/example/a/setup", "/agents"], visitedRoutes: new Set<string>(), deadline: SMOKE_WALK_BUDGET_MS, now: () => 0, check, report: () => undefined });
    expect(check).toHaveBeenCalledTimes(1);
    expect(failures).toEqual(["[post-recompile] /connectors/example/a/setup after 0ms: navigation timed out"]);
  });

  it("reports successful elapsed time for every visited surface", async () => {
    let now = 0;
    const visits: SmokeVisit[] = [];
    const failures = await walkSmokeSurfaces({ phase: "warm", routes: ["/connectors", "/agents"], visitedRoutes: new Set<string>(), deadline: SMOKE_WALK_BUDGET_MS, now: () => now, check: async () => { now += 30; return null; }, report: (visit) => visits.push(visit) });
    expect(failures).toEqual([]);
    expect(visits.filter((visit) => visit.state === "passed").map((visit) => [visit.route, visit.elapsedMs])).toEqual([["/connectors", 30], ["/agents", 30]]);
  });
});

describe("the answer of the visited document", () => {
  const answer = (type: string, frame: string, path: string) => ({
    url: () => `http://localhost:3000${path}`, request: () => ({ resourceType: () => type }), frame: () => frame,
  });

  // red-first-expect: is not a function
  it.each([
    ["the page's own document", answer("document", "main", "/agents?tab=1"), true],
    ["a document of a frame inside the page at the same path", answer("document", "inner", "/agents"), false],
    ["a document at another path", answer("document", "main", "/sign-in"), false],
    ["a request the page's script makes to its own path", answer("fetch", "main", "/agents"), false],
    ["an answer without a frame", { ...answer("fetch", "main", "/agents"), frame: () => { throw new Error("no frame"); } }, false],
  ])("judges %s", (_, given, expected) => {
    expect(isVisitedDocument(given, "main", "/agents")).toBe(expected);
  });
});

describe("the decision on one browser visit", () => {
  const setupRoute = "/connectors/example/a/setup";
  const at = (path: string) => `http://localhost:3000${path}`;
  const setupVisit = (over: Partial<Parameters<typeof visitProblem>[0]> = {}) => ({
    route: setupRoute,
    status: 200,
    finalUrl: () => at(setupRoute),
    errorMarker: async () => null,
    setupTabVisible: async () => true,
    ...over,
  });

  // red-first-expect: is not a function
  it("passes a setup page that answers at its address and shows its Setup tab", async () => {
    expect(await visitProblem(setupVisit())).toBeNull();
    expect(await visitProblem(setupVisit({ status: 204, finalUrl: () => at(`${setupRoute}?tab=setup#top`) }))).toBeNull();
  });

  // red-first-expect: is not a function
  it("passes a page without a setup form when it answers at its address", async () => {
    expect(await visitProblem({ route: "/agents", status: 200, finalUrl: () => at("/agents"), errorMarker: async () => null })).toBeNull();
  });

  // red-first-expect: is not a function
  it.each([0, 199, 304, 404, 500])("fails on the answer %i without reading the page", async (status) => {
    const errorMarker = vi.fn(async () => null);
    const setupTabVisible = vi.fn(async () => true);
    expect(await visitProblem(setupVisit({ status, errorMarker, setupTabVisible }))).toBe(`HTTP ${status}`);
    expect(errorMarker).not.toHaveBeenCalled();
    expect(setupTabVisible).not.toHaveBeenCalled();
  });

  // red-first-expect: is not a function
  it("fails when the visit ends at the marketplace", async () => {
    expect(await visitProblem(setupVisit({ finalUrl: () => at("/configuration/marketplace?q=%40example%2Fa") })))
      .toBe("ended at /configuration/marketplace instead of the visited address");
  });

  // One row for each wait of each kind of browser visit (the table at
  // visitProblem): the page moves to another address during that wait.
  // red-first-expect: is not a function
  it.each([
    ["page", "document"], ["page", "marker"],
    ["setup page", "document"], ["setup page", "tab"], ["setup page", "marker"],
  ])("fails when a %s moves on during the wait for the %s", async (kind, wait) => {
    const route = kind === "page" ? "/agents" : setupRoute;
    // Another connector's setup page: it answers and shows a Setup tab too.
    const elsewhere = at("/connectors/example/b/setup");
    let url = wait === "document" ? elsewhere : at(route);
    const during = <T,>(name: string, value: T) => async () => { if (name === wait) url = elsewhere; return value; };
    expect(await visitProblem({
      route,
      status: 200,
      finalUrl: () => url,
      errorMarker: during("marker", null),
      ...(kind === "page" ? {} : { setupTabVisible: during("tab", true) }),
    })).toBe("ended at /connectors/example/b/setup instead of the visited address");
  });

  // red-first-expect: is not a function
  it("fails when a setup page shows no Setup tab", async () => {
    expect(await visitProblem(setupVisit({ setupTabVisible: async () => false })))
      .toBe('no visible tab named "Setup" on the setup page');
  });

  // red-first-expect: is not a function
  it("sees an error marker that comes up during the wait for the tab, and names it first", async () => {
    for (const tab of [true, false]) {
      let marker: string | null = null;
      const setupTabVisible = async () => { marker = "Build Error"; return tab; };
      expect(await visitProblem(setupVisit({ errorMarker: async () => marker, setupTabVisible })))
        .toBe('rendered error surface ("Build Error")');
    }
  });
});

describe("the lock reading of a slow visit", () => {
  const lock = { state: "holds" as const, mode: "AccessExclusiveLock", relation: "example", statement: "ALTER TABLE" };
  const pending = () => undefined;
  const after = <T,>(ms: number, value: T) => new Promise<T>((done) => setTimeout(() => done(value), ms));

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // red-first-expect: is not a function
  it("reads nothing for a visit within ten seconds", async () => {
    const read = vi.fn(async () => [lock]);
    const print = vi.fn();
    const result = withSlowVisitReading({ visit: () => after(9_999, "answer"), read, print, pending });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe("answer");
    expect(read).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  // red-first-expect: is not a function
  it("reads once for a longer visit and prints the four named fields only", async () => {
    const read = vi.fn(async () => [{ ...lock, query: "secret text" }]);
    const print = vi.fn();
    const result = withSlowVisitReading({ visit: () => after(34_000, "HTTP 404"), read, print, pending });
    await vi.advanceTimersByTimeAsync(34_000);
    expect(await result).toBe("HTTP 404");
    expect(read).toHaveBeenCalledTimes(1);
    expect(print.mock.calls).toEqual([[{ locks: [lock] }]]);
  });

  // red-first-expect: is not a function
  it("spends no time of the walk on a reading that hangs, and still prints its end", async () => {
    const print = vi.fn();
    const readings: Promise<void>[] = [];
    const started = Date.now();
    const now = () => Date.now() - started;
    const visits: [string, number, number][] = [];
    const walk = walkSmokeSurfaces({
      phase: "warm", routes: ["/connectors", "/agents"], visitedRoutes: new Set<string>(), deadline: 20_000, now, report: () => undefined,
      check: (route, budgetMs) => {
        visits.push([route, now(), budgetMs]);
        return withSlowVisitReading({
          visit: () => after(route === "/connectors" ? 10_001 : 10, null),
          read: () => new Promise(() => undefined), print, pending: (reading) => readings.push(reading),
        });
      },
    });
    await vi.advanceTimersByTimeAsync(10_100);
    // The second visit starts at once, with all that the first one left.
    const failures = await Promise.race([walk, Promise.resolve().then(() => ["the walk still waits"])]);
    expect(failures.join()).toBe("");
    expect(visits).toEqual([["/connectors", 0, 20_000], ["/agents", 10_001, 9_999]]);
    expect(print).not.toHaveBeenCalled();
    expect(readings).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_900);
    await Promise.all(readings);
    expect(print.mock.calls).toEqual([[{ unread: "TIME_LIMIT" }]]);
  });

  // red-first-expect: is not a function
  it("prints waiting locks first and says how many lines it left out", async () => {
    const line = (state: LockLine["state"], n: number) => ({ ...lock, state, relation: `r${n}` });
    const holders = Array.from({ length: LOCK_LINE_LIMIT }, (_, n) => line("holds", n));
    const waiters = [line("waits", 1), line("waits", 2)];
    for (const [rows, printed] of [
      [[...holders, ...waiters], { locks: [...waiters, ...holders.slice(0, -2)], leftOut: 2 }],
      [[...holders.slice(2), ...waiters], { locks: [...waiters, ...holders.slice(2)] }],
      [Array.from({ length: LOCK_LINE_LIMIT + 5 }, (_, n) => line("waits", n)), { locks: Array.from({ length: LOCK_LINE_LIMIT }, (_, n) => line("waits", n)), leftOut: 5 }],
    ] as const) {
      const print = vi.fn();
      const result = withSlowVisitReading({ visit: () => after(11_000, null), read: async () => [...rows], print, pending });
      await vi.advanceTimersByTimeAsync(11_000);
      await result;
      expect(print.mock.calls).toEqual([[printed]]);
    }
  });

  // red-first-expect: is not a function
  it.each([
    [Object.assign(new Error("role example at host example"), { code: "28P01" }), "28P01"],
    [new Error("role example at host example"), "no code"],
  ])("prints no error message when the reading fails", async (error, unread) => {
    const print = vi.fn();
    const result = withSlowVisitReading({ visit: () => after(20_000, null), read: async () => { throw error; }, print, pending });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBeNull();
    expect(print.mock.calls).toEqual([[{ unread }]]);
  });

  // red-first-expect: is not a function
  it("keeps the error of a visit that throws", async () => {
    const visit = async () => { await after(12_000, null); throw new Error("visit failed"); };
    const outcome = expect(withSlowVisitReading({ visit, read: async () => [], print: () => undefined, pending })).rejects.toThrow("visit failed");
    await vi.advanceTimersByTimeAsync(12_000);
    await outcome;
  });
});

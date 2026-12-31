export type ConnectorDescriptor = { packageId: string; slug: string; setupSubroute: string };
export type SmokePhase = "precompile" | "warm" | "post-recompile";

export const SMOKE_WALK_BUDGET_MS = 540_000;

export function selectConnectorSetupRoutes(descriptors: readonly ConnectorDescriptor[]): string[] {
  // The first two distinct paths in lexical order: stable across catalog order
  // changes, with no connector-specific preference or unbounded environment knob.
  return [...new Set(descriptors
    .map((d) => `/connectors/${d.packageId.replace(/^@/, "").split("/")[0]}/${d.slug}/${d.setupSubroute}`))]
    .sort()
    .slice(0, 2);
}

export type SmokeVisit = {
  phase: SmokePhase;
  route: string;
  state: "start" | "passed" | "failed";
  budgetMs: number;
  elapsedMs?: number;
  failure?: string;
};

/**
 * Decides one browser visit: the failure text, or null for a good visit. A good
 * visit answered with HTTP 2xx, shows no error marker and ended at the address
 * it asked for. A setup route passes `setupTabVisible`: its page also shows the
 * tab named exactly "Setup". A 404, the marketplace and the install and rebuild
 * notices draw no such tab.
 */
export async function visitProblem(visit: {
  route: string;
  status: number;
  /** Read after the marker, so that a late move to another page is seen. */
  finalUrl: () => string;
  errorMarker: () => Promise<string | null>;
  setupTabVisible?: () => Promise<boolean>;
}): Promise<string | null> {
  if (visit.status < 200 || visit.status > 299) return `HTTP ${visit.status}`;
  const marker = await visit.errorMarker();
  if (marker) return `rendered error surface ("${marker}")`;
  const finalPath = new URL(visit.finalUrl()).pathname;
  if (finalPath !== visit.route) return `ended at ${finalPath} instead of the visited address`;
  if (visit.setupTabVisible && !(await visit.setupTabVisible())) {
    return 'no visible tab named "Setup" on the setup page';
  }
  return null;
}

export async function walkSmokeSurfaces(options: {
  phase: SmokePhase;
  routes: readonly string[];
  deadline: number;
  visitedRoutes: Set<string>;
  now: () => number;
  check: (route: string, timeoutMs: number) => Promise<string | null>;
  report: (visit: SmokeVisit) => void;
}): Promise<string[]> {
  const failures: string[] = [];
  for (const route of options.routes) {
    const started = options.now();
    const remainingMs = options.deadline - started;
    if (remainingMs <= 0) {
      const failure = "total smoke budget exhausted before navigation";
      options.report({ phase: options.phase, route, state: "failed", budgetMs: 0, elapsedMs: 0, failure });
      failures.push(`[${options.phase}] ${route}: ${failure}`);
      break;
    }
    const coldFirstVisit = options.phase !== "post-recompile" && !options.visitedRoutes.has(route);
    const budgetMs = Math.min(remainingMs, coldFirstVisit ? 180_000 : 90_000);
    options.visitedRoutes.add(route);
    options.report({ phase: options.phase, route, state: "start", budgetMs });
    let problem: string | null;
    try {
      problem = await options.check(route, budgetMs);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    const elapsedMs = options.now() - started;
    options.report({ phase: options.phase, route, state: problem ? "failed" : "passed", budgetMs, elapsedMs, ...(problem ? { failure: problem } : {}) });
    if (problem) {
      failures.push(`[${options.phase}] ${route} after ${elapsedMs}ms: ${problem}`);
      break;
    }
  }
  return failures;
}

/** One lock as the smoke prints it. No statement text, parameter or user name. */
export type LockLine = { state: "holds" | "waits"; mode: string; relation: string; statement: string };

/**
 * Runs one visit. When it lasts longer than `afterMs`, `read` is asked once for
 * the locks in the database and the answer is printed. The reading has its own
 * limit and never changes the result of the visit. A failed reading prints an
 * error code at most, because an error message can name the connection.
 */
export async function withSlowVisitReading<T>(options: {
  visit: () => Promise<T>;
  read: () => Promise<LockLine[]>;
  print: (reading: { locks: LockLine[] } | { unread: string }) => void;
  afterMs?: number;
  limitMs?: number;
}): Promise<T> {
  let reading: Promise<void> | undefined;
  const readOnce = async () => {
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const locks = await Promise.race([
        options.read(),
        new Promise<never>((_, reject) => {
          limit = setTimeout(() => reject({ code: "TIME_LIMIT" }), options.limitMs ?? 5_000);
        }),
      ]);
      options.print({ locks: locks.map(({ state, mode, relation, statement }) => ({ state, mode, relation, statement })) });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      options.print({ unread: typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "no code" });
    } finally {
      clearTimeout(limit);
    }
  };
  const start = setTimeout(() => { reading = readOnce(); }, options.afterMs ?? 10_000);
  try {
    return await options.visit();
  } finally {
    clearTimeout(start);
    await reading;
  }
}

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
 * notices draw no such tab. A visit for which the browser reported no response
 * fails too: no other response stands in for it.
 *
 * Where the visit ended is read once, after the last wait on the visited page.
 * The waits, in order:
 *
 *   page         document, error marker (page text, then dev overlay)
 *   setup page   document, Setup tab, error marker (page text, then dev overlay)
 *
 * A page that moves to another address during any of them fails. A move after
 * the last wait, while the earlier tabs close, is not seen. A precompile request
 * is no browser visit: only its status counts, and the walk visits the same
 * routes in the browser afterwards.
 */
export async function visitProblem(visit: {
  route: string;
  /** The status of the visit's own response, or null when the browser reported none. */
  status: number | null;
  /** Read once, after every wait below. */
  finalUrl: () => string;
  errorMarker: () => Promise<string | null>;
  setupTabVisible?: () => Promise<boolean>;
}): Promise<string | null> {
  if (visit.status === null) return "the browser reported no response";
  if (visit.status < 200 || visit.status > 299) return `HTTP ${visit.status}`;
  const tabVisible = visit.setupTabVisible ? await visit.setupTabVisible() : true;
  const marker = await visit.errorMarker();
  if (marker) return `rendered error surface ("${marker}")`;
  const finalPath = new URL(visit.finalUrl()).pathname;
  if (finalPath !== visit.route) return `ended at ${finalPath} instead of the visited address`;
  return tabVisible ? null : 'no visible tab named "Setup" on the setup page';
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

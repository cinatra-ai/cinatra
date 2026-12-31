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
 * Whether an answer is that of the visited page's own document: a document, in
 * the page's main frame, at the visited path. A frame inside the page can load a
 * document too; its answer says nothing about the visit.
 */
export function isVisitedDocument<Frame>(answer: {
  url: () => string;
  request: () => { resourceType: () => string };
  frame: () => Frame;
}, mainFrame: Frame, route: string): boolean {
  // The type first: an answer to a service worker has no frame to ask for.
  return answer.request().resourceType() === "document"
    && answer.frame() === mainFrame
    && new URL(answer.url()).pathname === route;
}

/**
 * Decides one browser visit: the failure text, or null for a good visit. A good
 * visit answered with HTTP 2xx, shows no error marker and ended at the address
 * it asked for. A setup route passes `setupTabVisible`: its page also shows the
 * tab named exactly "Setup". A 404, the marketplace and the install and rebuild
 * notices draw no such tab.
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
  status: number;
  /** Read once, after every wait below. */
  finalUrl: () => string;
  errorMarker: () => Promise<string | null>;
  setupTabVisible?: () => Promise<boolean>;
}): Promise<string | null> {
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

/** One lock as the smoke prints it. No statement text, parameter or user name. */
export type LockLine = { state: "holds" | "waits"; mode: string; relation: string; statement: string };

/** The most lock lines one reading prints. */
export const LOCK_LINE_LIMIT = 40;

/** What one reading prints. `leftOut` counts the lines above the limit. */
export type LockReading = { locks: LockLine[]; leftOut?: number } | { unread: string };

/** The waiting locks first, then the others; a cut is named, never silent. */
function lockReading(lines: readonly LockLine[]): LockReading {
  const ordered = [...lines.filter((line) => line.state === "waits"), ...lines.filter((line) => line.state !== "waits")];
  const locks = ordered.slice(0, LOCK_LINE_LIMIT)
    .map(({ state, mode, relation, statement }) => ({ state, mode, relation, statement }));
  return ordered.length > locks.length ? { locks, leftOut: ordered.length - locks.length } : { locks };
}

/**
 * Runs one visit. When it lasts longer than `afterMs`, `read` is asked once for
 * the locks in the database and the answer is printed. The reading never changes
 * the result of the visit and never holds it up: it has a limit of its own (five
 * seconds from its start), and the visit returns while it still runs. `pending`
 * receives it, so that the caller can wait for its line once the walk is over.
 * A failed reading does not reject. It prints an error code at most, because an
 * error message can name the connection.
 */
export async function withSlowVisitReading<T>(options: {
  visit: () => Promise<T>;
  read: () => Promise<LockLine[]>;
  print: (reading: LockReading) => void;
  pending: (reading: Promise<void>) => void;
  afterMs?: number;
  limitMs?: number;
}): Promise<T> {
  const readOnce = async () => {
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const locks = await Promise.race([
        options.read(),
        new Promise<never>((_, reject) => {
          limit = setTimeout(() => reject({ code: "TIME_LIMIT" }), options.limitMs ?? 5_000);
        }),
      ]);
      options.print(lockReading(locks));
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      options.print({ unread: typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "no code" });
    } finally {
      clearTimeout(limit);
    }
  };
  const start = setTimeout(() => options.pending(readOnce()), options.afterMs ?? 10_000);
  try {
    return await options.visit();
  } finally {
    clearTimeout(start);
  }
}

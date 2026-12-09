/**
 * Make sure the development server can actually route to its readiness endpoint.
 *
 * WHAT GOES WRONG WITHOUT THIS — measured, not inferred.
 *
 * The development server (Next 16 / Turbopack) builds the App Router's route
 * tree lazily and on the main thread. A request that arrives before that tree
 * exists is answered `404` — with no route and no application code in the
 * request's own timing breakdown — and the framework KEEPS that answer: every
 * later request for the same path is answered 404 too, for the life of the
 * process, even long after the tree is complete and even though the route file
 * has been compiled (it appears in `.next/dev/server/app-paths-manifest.json`).
 * The only thing that clears it is a filesystem change under `src/app`, which
 * makes the framework rebuild the entry.
 *
 * The boot sequence is what holds that window open: it starts the moment the
 * server becomes ready and occupies the main thread for minutes on a fresh
 * instance (several phases talk to Postgres synchronously). A harness that
 * starts polling as soon as the process starts therefore lands its first
 * request inside the window, and `/api/health` — the endpoint every development
 * harness polls for readiness — answers 404 until the instance is restarted.
 * Measured on a fresh instance: ten minutes of `GET /api/health 404` from a
 * server whose own boot log shows every phase finishing normally, against a
 * ten-minute readiness budget that then expires with nothing to read.
 *
 * WHAT THIS DOES. Before the first boot phase runs, ask the instance for
 * `/api/health` over loopback. Any answer other than 404 proves the route
 * resolved and ends it immediately — including the `503` the endpoint gives
 * while the boot has not started, which is the expected first answer. A 404
 * means the framework has cached a not-found for a route that exists, so the
 * route's own source file is touched — its modification time only, never its
 * bytes — which is the invalidation the framework acts on, and the ask repeats.
 *
 * WHAT IT IS NOT. It is not a readiness wait, it decides nothing, and it never
 * fails a boot: a server that cannot answer its own loopback request boots
 * exactly as it did before. It is bounded, so a boot can never be held behind
 * it, and it is confined to the development server — a production server builds
 * its route tree at build time and has no window to land in.
 */

import { utimesSync } from "node:fs";
import path from "node:path";

/** The path asked for: the one route that answers at every point of a boot. */
export const DEV_ROUTE_TREE_PROBE_PATH = "/api/health";

/** The source file whose entry is invalidated when that path answers 404. */
export const DEV_ROUTE_TREE_ROUTE_SOURCE = path.join("src", "app", "api", "health", "route.ts");

/** How many times to ask before booting anyway. */
export const DEV_ROUTE_TREE_MAX_ATTEMPTS = 24;

/** How long to wait between asks. */
export const DEV_ROUTE_TREE_RETRY_MS = 250;

/**
 * How long the WHOLE step may take, in wall-clock time. The attempt count alone
 * does not bound it: a server that accepts the connection and then answers late
 * would hold the step open for as long as it liked, and the boot behind it with
 * it. This is the same order as the step's former worst case — every one of its
 * asks running into a 2 s deadline, plus the wait after it.
 *
 * NO ASK IS EVER CANCELLED, though (cinatra#5458). A client that goes away while
 * the development runtime is still compiling the route it asked for leaves that
 * route answering 404 for the rest of the process — the very defect this file
 * repairs, and the one cinatra#3553 removed from the boot gate's route probes.
 * So a slow ask is waited for, and when this budget runs out the step stops
 * WAITING and lets the boot run, while the request is left to finish on its own.
 */
export const DEV_ROUTE_TREE_BUDGET_MS = DEV_ROUTE_TREE_MAX_ATTEMPTS * (2_000 + DEV_ROUTE_TREE_RETRY_MS);

const LOG = "[dev-route-tree]";

/**
 * `resolved` — the route answered on its own.
 * `repaired` — it answered 404 first, and answered after the invalidation.
 * `unresolved` — it never answered within the budget; the boot runs regardless.
 */
export type DevRouteTreeOutcome = "resolved" | "repaired" | "unresolved";

export type EnsureDevRouteTreeOptions = {
  /** The HTTP status the instance gave, or null when it could not be asked. */
  fetchStatus?: (url: string) => Promise<number | null>;
  /** Invalidate the route's compiled entry. */
  invalidate?: (file: string) => void;
  sleep?: (ms: number) => Promise<void>;
  env?: Record<string, string | undefined>;
  /** The command line the server was started with, for the port it names. */
  argv?: readonly string[];
  cwd?: string;
  log?: (message: string) => void;
};

/** Read a status without ever throwing: an unreachable server is not an error here. */
async function defaultFetchStatus(url: string): Promise<number | null> {
  try {
    // NO ABORT SIGNAL: see DEV_ROUTE_TREE_BUDGET_MS. The step's own budget bounds
    // how long the boot waits; nothing bounds the request itself.
    const response = await fetch(url, { cache: "no-store" });
    return response.status;
  } catch {
    // A refused connection and a reset are the same thing here: no answer yet.
    // An unanswered ask is never an error.
    return null;
  }
}

/**
 * The port this instance is actually listening on.
 *
 * The dev launcher resolves a port into `PORT` before it spawns the server, but
 * a server started by hand carries it on the command line instead
 * (`next dev --port 3126`, or `-p 3126`). Reading only `PORT` would ask a
 * DIFFERENT server on the framework's default port, and an unrelated service
 * answering there would end this step with the real route still unrepaired.
 */
export function resolveDevProbePort(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv,
): string {
  const fromEnv = env.PORT?.trim();
  if (fromEnv) return fromEnv;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const next = argv[i + 1]?.trim();
      if (next && /^[0-9]+$/.test(next)) return next;
    }
    const inline = /^--port=([0-9]+)$/.exec(arg ?? "");
    if (inline) return inline[1];
  }
  return "3000";
}

/**
 * Touch the route's source file — modification time only, so the working tree
 * is byte-identical afterwards and version control sees nothing. Best-effort:
 * a read-only checkout simply does not get the repair.
 */
function defaultInvalidate(file: string): void {
  try {
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    /* best-effort */
  }
}

/**
 * Wait for one ask, but no longer than what is left of the step's budget. The ask
 * itself is never cancelled: when the budget runs out first, the request is left
 * to finish on its own, and whatever it does then — a late answer or a late
 * rejection — is absorbed here, so it can neither throw unhandled nor change the
 * step's outcome. The budget timer is cleared when the ask settles and never
 * holds the process open.
 */
function withinBudget(
  ask: Promise<number | null>,
  remainingMs: number,
): Promise<{ timedOut: true } | { timedOut: false; status: number | null }> {
  const settled = ask.then(
    (status) => ({ timedOut: false as const, status }),
    () => ({ timedOut: false as const, status: null }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true as const }), remainingMs);
    timer.unref?.();
  });
  return Promise.race([settled, expired]).finally(() => clearTimeout(timer));
}

export async function ensureDevRouteTreeResolves(
  options: EnsureDevRouteTreeOptions = {},
): Promise<DevRouteTreeOutcome> {
  const env = options.env ?? process.env;
  const fetchStatus = options.fetchStatus ?? defaultFetchStatus;
  const invalidate = options.invalidate ?? defaultInvalidate;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((message: string) => console.log(message));

  // The port the dev launcher resolved into the environment before it spawned
  // the server (scripts/dev-server.mjs), falling back to the framework default.
  const url = `http://127.0.0.1:${resolveDevProbePort(env, options.argv ?? process.argv)}${DEV_ROUTE_TREE_PROBE_PATH}`;
  const routeSource = path.join(options.cwd ?? process.cwd(), DEV_ROUTE_TREE_ROUTE_SOURCE);

  const deadline = Date.now() + DEV_ROUTE_TREE_BUDGET_MS;
  let repaired = false;
  // ONE ASK AT A TIME, against the same route: the next ask starts only after the
  // previous one has answered. Asks that overlap a compiling route gain nothing —
  // any answer but 404 ends the step — and every extra one is another request the
  // runtime has to hold while it compiles.
  for (let attempt = 1; attempt <= DEV_ROUTE_TREE_MAX_ATTEMPTS; attempt += 1) {
    if (Date.now() >= deadline) break;
    const asked = await withinBudget(fetchStatus(url), deadline - Date.now());
    if (asked.timedOut) break;
    const status = asked.status;
    if (status !== null && status !== 404) {
      if (repaired) {
        log(
          `${LOG} ${DEV_ROUTE_TREE_PROBE_PATH} was answered 404 by a route tree this server had not ` +
            `finished building; the route's entry was invalidated and it answers again.`,
        );
      }
      return repaired ? "repaired" : "resolved";
    }
    if (status === 404) {
      invalidate(routeSource);
      repaired = true;
    }
    // No wait after the last ask: nothing follows it but giving up.
    if (attempt < DEV_ROUTE_TREE_MAX_ATTEMPTS) await sleep(DEV_ROUTE_TREE_RETRY_MS);
  }

  log(
    `${LOG} ${DEV_ROUTE_TREE_PROBE_PATH} did not answer within ${DEV_ROUTE_TREE_MAX_ATTEMPTS} attempts ` +
      `or ${DEV_ROUTE_TREE_BUDGET_MS}ms. ` +
      `Booting anyway — nothing here gates the boot.`,
  );
  return "unresolved";
}

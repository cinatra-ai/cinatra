const slot = Symbol.for("cinatra.knowledge-graph-key-refresh");
// An unanswered read returns its generation.
type Run = (startup: boolean) => Promise<string | void>;
type Queue = {
  run?: Run;
  changes: number;
  raise?: () => void;
  retry: boolean;
  running: boolean;
  pending: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
const host = globalThis as typeof globalThis & { [slot]?: Queue };
function queue(): Queue {
  return host[slot] ??= { changes: 0, retry: false, running: false, pending: false };
}

function raise(q: Queue, retry = false) {
  clearTimeout(q.timer);
  q.retry = true;
  if (!q.raise) return;
  try {
    q.raise();
    q.retry = false;
  } catch {
    if (!retry) console.warn("[graphiti] Could not clear the indexer key.");
  }
}

const firstDelay = 5_000;

function repeat(q: Queue, delay: number, generation?: string) {
  clearTimeout(q.timer);
  q.timer = setTimeout(() => {
    void drain(q, true, Math.min(delay * 2, 300_000), generation);
  }, delay);
  q.timer.unref();
}

async function drain(q: Queue, startup = false, delay = firstDelay, previous?: string) {
  if (!q.run || q.running) return;
  clearTimeout(q.timer);
  q.running = true;
  do {
    if (q.changes) break;
    if (q.retry) raise(q, true);
    if (q.retry) {
      repeat(q, delay);
      break;
    }
    const initial = startup && !q.pending;
    q.pending = false;
    try {
      const generation = await q.run(initial);
      if (generation && !q.pending && !q.changes) {
        if (generation !== previous) {
          console.warn("[graphiti] Could not refresh the indexer key. Retrying.");
          delay = firstDelay;
        }
        repeat(q, delay, generation);
      }
    } catch {
      // A refresh failure must not affect the caller.
    }
    delay = firstDelay;
    previous = undefined;
  } while (q.pending);
  q.running = false;
}

export function armKnowledgeGraphKeyRefresh(run: Run, invalidate: () => void) {
  const q = queue();
  q.run = run;
  q.raise = invalidate;
  if (q.retry) raise(q);
  return () => drain(q, true);
}

export function requestKnowledgeGraphKeyRefresh(): void {
  const q = queue();
  raise(q);
  q.pending = true;
  void drain(q);
}

export function withProviderChange<T>(change: () => T): T {
  const q = queue();
  q.changes++;
  raise(q);
  let limit: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    limit = undefined;
    q.changes--;
    q.pending = true;
    void drain(q);
  }, 30_000);
  limit.unref();
  function finish() {
    if (limit !== undefined) {
      clearTimeout(limit);
      q.changes--;
    }
    requestKnowledgeGraphKeyRefresh();
  }
  let result: T;
  try {
    result = change();
    if (typeof (result as PromiseLike<unknown> | null)?.then === "function") {
      return Promise.resolve(result).finally(finish) as T;
    }
  } catch (error) {
    finish();
    throw error;
  }
  finish();
  return result;
}

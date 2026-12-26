const slot = Symbol.for("cinatra.knowledge-graph-key-refresh");
type Run = (startup: boolean) => Promise<void>;
type Queue = {
  run?: Run;
  changes: number;
  raise?: () => void;
  retry: boolean;
  running: boolean;
  pending: boolean;
};
const host = globalThis as typeof globalThis & { [slot]?: Queue };
function queue(): Queue {
  return host[slot] ??= { changes: 0, retry: false, running: false, pending: false };
}

function raise(q: Queue, retry = false) {
  q.retry = true;
  if (!q.raise) return;
  try {
    q.raise();
    q.retry = false;
  } catch {
    if (!retry) console.warn("[graphiti] Could not clear the indexer key.");
  }
}

async function drain(q: Queue, startup = false) {
  if (!q.run || q.running) return;
  q.running = true;
  do {
    if (q.changes) break;
    if (q.retry) raise(q, true);
    if (q.retry) break;
    const initial = startup && !q.pending;
    q.pending = false;
    try {
      await q.run(initial);
    } catch {
      // A refresh failure must not affect the caller.
    }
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
  function finish() {
    q.changes--;
    requestKnowledgeGraphKeyRefresh();
  }
  let result: T;
  try {
    result = change();
  } catch (error) {
    finish();
    throw error;
  }
  if (result instanceof Promise) return result.finally(finish) as T;
  finish();
  return result;
}

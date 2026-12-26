const slot = Symbol.for("cinatra.knowledge-graph-key-refresh");
type Run = () => Promise<void>;
type Queue = { run: Run; running: boolean; pending: boolean };
const host = globalThis as typeof globalThis & { [slot]?: Queue };

async function drain(queue: Queue) {
  if (queue.running) {
    queue.pending = true;
    return;
  }
  queue.running = true;
  do {
    queue.pending = false;
    try {
      await queue.run();
    } catch {
      // A refresh failure must not affect the caller.
    }
  } while (queue.pending);
  queue.running = false;
}

// Boot can await the first run through the same queue as later requests.
export function armKnowledgeGraphKeyRefresh(run: Run): Run {
  const queue = host[slot] ??= { run, running: false, pending: false };
  queue.run = run;
  return () => drain(queue);
}

export function requestKnowledgeGraphKeyRefresh(): void {
  const queue = host[slot];
  if (queue) void drain(queue);
}

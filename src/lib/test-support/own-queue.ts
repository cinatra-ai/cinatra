import { randomUUID } from "node:crypto";
import { afterAll } from "vitest";
import { scheduleCleanup } from "./own-redis-url";

// background-jobs captures this at import. Vitest's stack order runs this
// hook after the file's hooks, while their Redis client is still available.
const queueName = `cinatra-test-${randomUUID()}`;
process.env.BULLMQ_QUEUE_NAME = queueName;

afterAll(async () => {
  const runtime = globalThis.__cinatraBackgroundJobRuntime;
  if (!runtime) return;
  const { queue, worker } = runtime;

  const { attempt, finish } = scheduleCleanup();
  if (worker) await attempt("worker close", () => worker.close());
  // Obliterate needs the live queue. BullMQ 5.80.1 drains repeat and
  // deletes stalled-check, marker, id and events in its final Lua pass.
  await attempt("queue obliterate", () => {
    if (queue.name !== queueName) throw new Error("Refusing to remove a foreign queue.");
    return queue.obliterate({ force: true });
  });
  await attempt("queue close", () => queue.close());
  // The runtime supplies both clients, so BullMQ leaves them connected.
  if (worker) {
    await attempt("worker Redis disconnect", () =>
      (worker.opts.connection as { disconnect(): void }).disconnect(),
    );
  }
  await attempt("queue Redis disconnect", () =>
    (queue.opts.connection as { disconnect(): void }).disconnect(),
  );
  globalThis.__cinatraBackgroundJobRuntime = undefined;
  finish();
}, 120_000);

import "server-only";


import { Redis } from "ioredis";

// ---------------------------------------------------------------------------
// Redis Streams durable per-run event log.
//
// Replaces the fire-and-forget pub/sub model with XADD'd streams so external
// A2A clients can reconnect via tasks/resubscribe + Last-Event-ID and replay
// any events they missed during a disconnect.
//
// KEYS:
//   cinatra:a2a:events:{runId}   — Redis Stream (XADD + XRANGE)
//   cinatra:a2a:notify:{runId}   — Pub/Sub wake-up channel (PUBLISH + SUBSCRIBE)
//
// CONTRACT:
//   - xaddRunEvent  : durable append; returns the Redis-assigned stream ID.
//   - readRunEvents : two-phase (XRANGE catch-up + notify-driven live tail).
//                     Yields { id, event } pairs; id is the SSE id: value.
//   - expireRunStream : set TTL on the stream key; call on terminal state.
//   - keepRunStream   : clear that TTL; call when an ended run goes on.
//
// ORDERING: within a single runId, Redis Streams guarantees monotonic IDs
// and strict append order. Cross-run ordering is not guaranteed and not needed.
//
// SAFETY: Stream entry IDs are always "<unix-ms>-<seq>" — never contain
// U+0000/U+000A/U+000D, so they are safe to emit as SSE `id:` fields per
// the WHATWG SSE spec.
// ---------------------------------------------------------------------------

const STREAM_MAXLEN = 1000;

// The A2UI publisher writes each frame as one entry whose `channel` key is
// last (agent-ui-protocol's a2ui-adapter.ts), so an A2UI entry ends with this text.
const A2UI_ENTRY_END = ',"channel":"a2ui"}';

/** The A2UI entry bound a caller may give the run log reader (cinatra#5680). */
export type A2UiEntryBoundOptions = {
  /**
   * The most UTF-8 bytes of one A2UI entry. An A2UI entry above it is not
   * parsed: the reader skips it as it skips an entry that does not parse.
   * The caller that knows A2UI passes the frame bound
   * (`A2UI_FRAME_MAX_BYTES` of agent-ui-protocol); without it the reader
   * bounds nothing.
   */
  maxA2uiEntryBytes?: number;
};

function isA2UiEntryAboveBound(data: string, maxBytes: number | undefined): boolean {
  if (maxBytes === undefined || !data.endsWith(A2UI_ENTRY_END)) return false;
  // A text of more UTF-16 code units than the bound has more bytes than it.
  return data.length > maxBytes || Buffer.byteLength(data, "utf8") > maxBytes;
}

const TERMINAL_TTL_SECONDS = 3600;
const DEFAULT_INACTIVITY_MS = 5 * 60 * 1000;

function resolveRedisUrl(): string {
  return process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
}

function streamKey(runId: string): string {
  return `cinatra:a2a:events:${runId}`;
}

function notifyChannel(runId: string): string {
  return `cinatra:a2a:notify:${runId}`;
}

// Lazy-singleton publisher — a single non-subscribe-mode connection handles
// all XADD + PUBLISH calls for the process. Mirrors the pattern in
// streaming-bridge.ts:65-75.
let sharedPublisher: Redis | null = null;
function getPublisher(): Redis {
  if (!sharedPublisher) {
    sharedPublisher = new Redis(resolveRedisUrl(), {
      lazyConnect: false,
      maxRetriesPerRequest: 3,
    });
  }
  return sharedPublisher;
}

/**
 * Test-teardown helper. Releases the shared publisher connection so Vitest
 * doesn't leak a handle. Paralleling streaming-bridge.ts:__disconnectSharedPublisher.
 */
export async function __disconnectSharedEventLogPublisher(): Promise<void> {
  if (sharedPublisher) {
    const pub = sharedPublisher;
    sharedPublisher = null;
    await pub.quit().catch(() => {
      /* swallow */
    });
  }
}

/**
 * Durably append one event to the per-run stream and wake live-tail
 * subscribers. Returns the Redis-assigned stream entry ID.
 *
 * Pipeline:
 *   XADD <streamKey> MAXLEN ~ 1000 * data <json>
 *   PUBLISH <notifyChannel> <id>
 *
 * `MAXLEN ~ 1000` uses approximate trimming: whole macro-nodes are evicted
 * when the stream crosses the threshold, which is O(1) amortized. The
 * stream may carry a few tens of extra entries past 1000 — acceptable
 * because the replay window is bounded by run lifetime, not entry count.
 */
export async function xaddRunEvent(
  runId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const r = getPublisher();
  const json = JSON.stringify(payload);
  try {
    const pipeline = r.pipeline();
    pipeline.xadd(
      streamKey(runId),
      "MAXLEN",
      "~",
      String(STREAM_MAXLEN),
      "*",
      "data",
      json,
    );
    const execResult = await pipeline.exec();
    // pipeline.exec returns Array<[err, result]> | null; the xadd result is at [0][1].
    if (!execResult || execResult.length === 0) {
      throw new Error(
        `xaddRunEvent: pipeline.exec returned null for runId=${runId}`,
      );
    }
    const [xaddErr, xaddId] = execResult[0] as [Error | null, string | null];
    if (xaddErr) throw xaddErr;
    const id = xaddId ?? "";
    // Second round-trip is acceptable — publish is fire-and-forget and live
    // subscribers also poll XRANGE after any notify, so an occasional lost
    // PUBLISH is not a correctness issue.
    await r.publish(notifyChannel(runId), id).catch(() => {
      /* best-effort */
    });
    return id;
  } catch (err) {
    // XADD failures must be observable. Upstream
    // wrappers (e.g. streaming-bridge.publishRunEvent) absorb via their own
    // .catch so business flow stays non-fatal, but replay durability gaps
    // would otherwise be invisible. Log before rethrowing.
    console.error("[event-log] XADD failed for run %s: %o", runId, err);
    throw err;
  }
}

/**
 * Set a TTL on the per-run stream key. Call after the run transitions to a
 * terminal state so old streams are cleaned up automatically.
 */
export async function expireRunStream(
  runId: string,
  ttlSeconds: number = TERMINAL_TTL_SECONDS,
): Promise<void> {
  const r = getPublisher();
  await r.expire(streamKey(runId), ttlSeconds);
}

/**
 * Clear the TTL that `expireRunStream` set. Call when an ended run goes on:
 * appending an event does not clear it, and the log would be gone while the
 * run works or waits at a question. A log that is gone already stays gone;
 * the next event starts a new one, which has no TTL.
 */
export async function keepRunStream(runId: string): Promise<void> {
  await getPublisher().persist(streamKey(runId));
}

/**
 * Bounded reverse-read for REST callers.
 *
 * `readRunEvents()` is a live-tail generator that can wait on inactivity.
 * For REST snapshots (`/api/agents/runs/[runId]`) we want one bounded
 * `XREVRANGE` — return the most-recent N events newest-first, no
 * subscription, no live-tail.
 *
 * Caller layers the AG-UI semantics on top: filter by
 * `event.channel === "ag-ui"` and walk newest-first until you find the
 * latest `INTERRUPT` (or a `RESUME` / terminal frame, which means the
 * latest interrupt has already been dispositioned).
 */
export async function readRecentRunEventsReverse(
  runId: string,
  count = 200,
  opts: A2UiEntryBoundOptions = {},
): Promise<Array<{ id: string; event: Record<string, unknown> }>> {
  const r = getPublisher();
  const entries = (await r.xrevrange(
    streamKey(runId),
    "+",
    "-",
    "COUNT",
    String(count),
  )) as Array<[string, string[]]>;

  const out: Array<{ id: string; event: Record<string, unknown> }> = [];
  for (const [id, fields] of entries) {
    // fields is flat: [key, value, key, value, ...] — find "data".
    let dataIdx = -1;
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] === "data") {
        dataIdx = i + 1;
        break;
      }
    }
    if (dataIdx < 0 || isA2UiEntryAboveBound(fields[dataIdx], opts.maxA2uiEntryBytes)) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(fields[dataIdx]) as Record<string, unknown>;
    } catch {
      continue;
    }
    out.push({ id, event });
  }
  return out;
}

export type StreamReadOptions = A2UiEntryBoundOptions & {
  /**
   * Lower bound for XRANGE catch-up. The reader yields events with IDs
   * STRICTLY GREATER than this value. Use "0" or "0-0" (or omit) to yield the full
   * stream history.
   */
  fromId?: string;
  /** Abort the generator — cancels live-tail loop, and any wait for a Redis that
   *  does not reply (cinatra#7964). */
  signal?: AbortSignal;
  /** Called when the entry after which the reading goes on is not in the stream any
   *  more: entries behind it can be lost too (cinatra#7964). Whether the stream still
   *  has its beginning is a question of its content. */
  onGap?: () => void;
  /** How long Redis may take to reply to one question of the reader. After that the
   *  reading fails (cinatra#7964). Without it, only the signal ends such a wait. */
  replyMs?: number;
  /**
   * Inactivity timeout — if no events arrive within this window the
   * generator returns. Default: 5 minutes.
   */
  inactivityMs?: number;
};

/** How long the reader waits for a reply to its goodbye. */
const GOODBYE_MS = 1_000;

/** What `work` gives, or null when the signal aborts first. An error after `ms`. */
function orAborted<Result>(work: Promise<Result>, signal: AbortSignal | undefined, ms?: number): Promise<Result | null> {
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(null);
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    const late = ms === undefined ? undefined : setTimeout(() => reject(new Error("The run log did not reply.")), ms).unref();
    void work.then(resolve, reject).finally(() => {
      clearTimeout(late);
      signal?.removeEventListener("abort", stop);
    });
  });
}

/**
 * Yield events from `fromId` (exclusive) onward, then live-tail until the
 * signal aborts, the inactivity timeout fires, or the caller returns.
 *
 * TWO-PHASE CURSOR (mitigates events arriving between catch-up and subscribe):
 *   1. Attach subscriber.on("message", ...) listener (no subscribe yet).
 *   2. subscriber.subscribe(notifyChannel) — listener is now live.
 *   3. XRANGE <streamKey> (<fromId> +  — catch-up; any events published
 *      in the window between step 1 and step 3 produce a notify that
 *      enqueues a wake-up (the listener is already attached), which we
 *      handle after catch-up by XRANGE-ing from the last-yielded id.
 *   4. Loop: on wake-up, XRANGE from last-yielded-id exclusive, yield deltas.
 */
export async function* readRunEvents(
  runId: string,
  opts: StreamReadOptions = {},
): AsyncGenerator<{ id: string; event: Record<string, unknown> }> {
  const inactivityMs = opts.inactivityMs ?? DEFAULT_INACTIVITY_MS;
  const redisUrl = resolveRedisUrl();
  const sKey = streamKey(runId);
  const nChan = notifyChannel(runId);

  // Dedicated subscriber connection — subscribe-mode clients cannot issue
  // normal commands, and maxRetriesPerRequest must be null (per ioredis docs
  // and the precedent in streaming-bridge.ts:155-159).
  const subscriber = new Redis(redisUrl, {
    lazyConnect: false,
    maxRetriesPerRequest: null,
  });

  // Separate reader connection for XRANGE — cannot share with subscriber.
  const reader = getPublisher();

  let closed = false;
  let wakeUp: (() => void) | null = null;
  /** A notify came while nobody waited for one. */
  let missed = false;

  const readAgain = (): void => {
    if (wakeUp) {
      const w = wakeUp;
      wakeUp = null;
      w();
    } else {
      missed = true;
    }
  };
  const onMessage = (incomingChannel: string): void => {
    if (incomingChannel === nChan) readAgain();
  };
  subscriber.on("message", onMessage);
  // Its connection broke and is there again: nobody repeats what was said meanwhile, also
  // not what was said before it subscribed again.
  const onReady = (): void => void subscriber.subscribe(nChan).then(readAgain, () => {});

  const onAbort = (): void => {
    closed = true;
    if (wakeUp) {
      const w = wakeUp;
      wakeUp = null;
      w();
    }
  };
  if (opts.signal) {
    if (opts.signal.aborted) closed = true;
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  // Cursor — exclusive lower bound. XRANGE accepts "(<id>" for exclusive
  // start; we convert from opts.fromId (inclusive-semantics in our API)
  // to Redis's exclusive syntax on first read, then track our own
  // last-yielded ID and use "(<id>" for subsequent XRANGE calls.
  let lastYieldedId: string | null =
    opts.fromId && opts.fromId !== "0" && opts.fromId !== "0-0" ? opts.fromId : null;

  try {
    await orAborted(subscriber.subscribe(nChan), opts.signal, opts.replyMs);
    subscriber.on("ready", onReady);

    while (!closed) {
      missed = false;
      // With `onGap` the last entry is read again: it says whether the stream still keeps it.
      const again = opts.onGap ? "" : "(";
      const start = lastYieldedId ? `${again}${lastYieldedId}` : "-";
      const entries = ((await orAborted(reader.xrange(sKey, start, "+"), opts.signal, opts.replyMs)) ?? []) as Array<
        [string, string[]]
      >;
      if (closed) return;
      if (opts.onGap && lastYieldedId) {
        if (entries[0]?.[0] === lastYieldedId) entries.shift();
        else opts.onGap();
      }
      for (const [id, fields] of entries) {
        if (closed) return;
        // fields is flat: [key, value, key, value, ...] — find "data".
        let dataIdx = -1;
        for (let i = 0; i < fields.length; i += 2) {
          if (fields[i] === "data") {
            dataIdx = i + 1;
            break;
          }
        }
        if (dataIdx < 0 || isA2UiEntryAboveBound(fields[dataIdx], opts.maxA2uiEntryBytes)) {
          lastYieldedId = id;
          continue;
        }
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(fields[dataIdx]) as Record<string, unknown>;
        } catch {
          lastYieldedId = id;
          continue;
        }
        yield { id, event };
        lastYieldedId = id;
      }

      if (closed) return;
      // Its entry can have come after the read above.
      if (missed) continue;

      // Wait for a notify or the inactivity timeout.
      let timeoutHandle: NodeJS.Timeout | null = null;
      const waitPromise = new Promise<void>((resolve) => {
        wakeUp = resolve;
      });
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timeoutHandle = setTimeout(() => resolve("timeout"), inactivityMs);
      });
      const result = await Promise.race([
        waitPromise.then(() => "wake" as const),
        timeoutPromise,
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (closed) return;
      if (result === "timeout") return;
      // Loop — next XRANGE reads any events published since lastYieldedId.
    }
  } finally {
    subscriber.off("message", onMessage);
    subscriber.off("ready", onReady);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    // The caller hears of the end only after this, so it must not wait for a silent Redis.
    const goodbye = AbortSignal.any([AbortSignal.timeout(GOODBYE_MS), ...(opts.signal ? [opts.signal] : [])]);
    try {
      await orAborted(subscriber.unsubscribe(nChan), goodbye);
    } catch {
      /* best-effort */
    }
    try {
      await orAborted(subscriber.quit(), goodbye);
    } catch {
      /* best-effort */
    }
    // Without a reply, the connection would stay open.
    if (goodbye.aborted) subscriber.disconnect();
  }
}

// ---------------------------------------------------------------------------
// WayFlow gate-sequence tracking persists the task-id map in Redis. The
// sequence survives Next.js hot-reloads and server restarts, eliminating the
// idx=0 re-trigger bug when the module-level map is cleared between the
// initial dispatch (BullMQ worker) and the approval (Next.js server action).
// ---------------------------------------------------------------------------

const GATE_SEQUENCE_TTL_S = 7 * 24 * 3600; // 7 days

/**
 * Returns the zero-based index of `taskId` in the per-run gate sequence.
 * If `taskId` is not yet in the list, appends it and returns the new index.
 * Idempotent: repeated calls for the same taskId return the same index.
 *
 * Also writes a Redis reverse-map `cinatra:wayflow:task-run:<taskId>`
 * → `runId`. A multi-gate WayFlow flow assigns a NEW task id per gate, and the
 * `agent_runs.a2a_task_id` column (a single value) is overwritten per gate by
 * `handleWayflowTaskState`. That overwrite races the BullMQ worker's status
 * transition on the same row and can fail with `tuple concurrently updated` —
 * the error is swallowed by a `.catch(() => undefined)`, leaving the column
 * stale. When the NEXT gate's approval reverse-looks-up the run by the new
 * task id, the stale column misses and the resume hard-fails. The reverse-map
 * here is written at INTERRUPT-emit time (when both ids are known for certain)
 * and is read as a fallback by `resolveRunIdByWayflowTaskId` — independent of
 * the racy DB column.
 */
export async function getOrAddWayflowGateIndex(
  runId: string,
  taskId: string,
): Promise<number> {
  const key = `cinatra:wayflow:gates:${runId}`;
  const r = getPublisher();
  const list = (await r.lrange(key, 0, -1)) as string[];
  // Reverse-map write is idempotent + cheap — do it every call so a re-emit
  // of the same gate (SSE reconnect) keeps the mapping fresh.
  await r.set(`cinatra:wayflow:task-run:${taskId}`, runId, "EX", GATE_SEQUENCE_TTL_S);
  const existing = list.indexOf(taskId);
  if (existing !== -1) return existing;
  await r.rpush(key, taskId);
  await r.expire(key, GATE_SEQUENCE_TTL_S);
  return list.length; // new index = old list length
}

/**
 * #824: record a WayFlow gate task WITHOUT assigning it a renderer-gate index.
 * Keeps the all-gate list (`cinatra:wayflow:gates:<runId>`) + the task→run
 * reverse-map complete for EVERY gate (so `resolveRunIdByWayflowTaskId` still
 * resolves context gates), but does not advance the renderer-gate sequence.
 * Used for context-selection gates, whose renderer is resolved by payload shape
 * (not by policy index), so they must be transparent to the renderer index that
 * maps xRenderer-bearing policy steps to gate events.
 */
export async function rememberWayflowGateTask(
  runId: string,
  taskId: string,
): Promise<void> {
  const key = `cinatra:wayflow:gates:${runId}`;
  const r = getPublisher();
  await r.set(`cinatra:wayflow:task-run:${taskId}`, runId, "EX", GATE_SEQUENCE_TTL_S);
  const list = (await r.lrange(key, 0, -1)) as string[];
  if (list.indexOf(taskId) !== -1) return;
  await r.rpush(key, taskId);
  await r.expire(key, GATE_SEQUENCE_TTL_S);
}

/**
 * #824: index into the RENDERER-gate sequence — the ordered set of gates that
 * consume an xRenderer-bearing approvalPolicy step. Context-selection gates are
 * excluded (they call `rememberWayflowGateTask` only), so this index stays
 * aligned with `resolveWayflowXRenderer`'s `childSteps` list even when context
 * gates interleave. Mirrors `getOrAddWayflowGateIndex` but on a separate list
 * (`cinatra:wayflow:renderer-gates:<runId>`); also keeps the all-gate list +
 * reverse-map current via `rememberWayflowGateTask`.
 *
 * cinatra#6050: a gate may be visited again, and each visit is a new task. With
 * `gateNode` (the node the runtime signed for this pause, when it names one step
 * of the flow) every visit keeps the place of the first one, so the gates after
 * it keep theirs. A task already placed keeps its place in any case.
 *
 * A place is told by its task or by its node, whichever the host knows when it
 * is asked, so the same task gets the same place with the node and without it,
 * in either order (a host that checks the node's claim may answer after one
 * that did not, or the other way round, after a restart). Each place is the
 * first task that opened it in the list; the later tasks of a place and the
 * node of a place are kept beside the list, for the same time as the list.
 */
export async function getOrAddWayflowRendererGateIndex(
  runId: string,
  taskId: string,
  gateNode?: string,
): Promise<number> {
  await rememberWayflowGateTask(runId, taskId);
  const key = `cinatra:wayflow:renderer-gates:${runId}`;
  const taskKey = `cinatra:wayflow:renderer-place-of-task:${runId}:${taskId}`;
  const nodeKey = gateNode === undefined ? null : `cinatra:wayflow:renderer-place-of-node:${runId}:${gateNode}`;
  const r = getPublisher();
  const list = (await r.lrange(key, 0, -1)) as string[];
  const kept = async (at: string | null): Promise<number | null> => {
    if (at === null) return null;
    const read = Number.parseInt((await r.get(at)) ?? "", 10);
    return Number.isInteger(read) && read >= 0 && read < list.length ? read : null;
  };
  const listed = list.indexOf(taskId);
  const known = listed !== -1 ? listed : ((await kept(taskKey)) ?? (await kept(nodeKey)));
  let place = known;
  if (place === null) {
    await r.rpush(key, taskId);
    place = list.length; // new renderer-gate index = old list length
  }
  // The task and the node of this place are kept from now on: a node is kept for the place of
  // its first task only, so a task asked for with a node that holds another place keeps its own.
  await r.set(taskKey, String(place), "EX", GATE_SEQUENCE_TTL_S);
  if (nodeKey !== null && (await kept(nodeKey)) === null) await r.set(nodeKey, String(place), "EX", GATE_SEQUENCE_TTL_S);
  await r.expire(key, GATE_SEQUENCE_TTL_S);
  return place;
}

/**
 * #1625 (F1) — the AUTHORITATIVE, non-racing source of the CURRENT gate
 * visit's a2a task id for a run. Written UNCONDITIONALLY at each input-required
 * interrupt (execution.ts) BEFORE the interrupt is published, so the run-scoped
 * test-delivery send resolves a fresh-guaranteed submission identity that CANNOT
 * be stale — unlike `agent_runs.a2a_task_id`, whose best-effort Postgres write
 * can LOSE a "tuple concurrently updated" race and leave the column pointing at
 * a PREVIOUS visit's id. A plain Redis SET (no compare-and-swap), so it never
 * races a Postgres row. The experiment (Stage-1) proved each gate visit mints a
 * DISTINCT a2a task id, so this key is a distinct-per-visit submission identity.
 *
 * MUST be awaited and treated as correctness-critical by the caller: a Redis
 * failure here THROWS so the interrupt is NOT published (fail closed) rather than
 * emitting a gate whose send would resolve a stale identity. Redis is already
 * load-bearing for gate resume (the reverse-map below is the resume fallback), so
 * this adds no new hard dependency.
 */
export async function rememberLatestWayflowGateTask(
  runId: string,
  taskId: string,
): Promise<void> {
  const r = getPublisher();
  await r.set(`cinatra:wayflow:latest-task:${runId}`, taskId, "EX", GATE_SEQUENCE_TTL_S);
}

/**
 * #1625 (F1) — read the current gate visit's a2a task id for a run,
 * written by `rememberLatestWayflowGateTask` at interrupt-emit. The passthrough
 * seam stamps this as the run-scoped send's `verifiedSubmissionId`. Returns null
 * when absent/expired; the seam then fails CLOSED (omits the id) rather than
 * trusting the racy DB column.
 */
export async function resolveLatestWayflowGateTaskId(
  runId: string,
): Promise<string | null> {
  if (!runId) return null;
  const r = getPublisher();
  const taskId = await r.get(`cinatra:wayflow:latest-task:${runId}`);
  return typeof taskId === "string" && taskId.length > 0 ? taskId : null;
}

/**
 * cinatra#3745 — the step of the flow that paused a run at a gate, as the flow
 * runtime signed it: `{ node, attestation }`, where `attestation` is
 * `g1:<hex>` over (context id, gate task id, node id) with the runtime's
 * dedicated key. Stored beside the gate's task id, as signed, under
 * `cinatra:wayflow:gate-node:<runId>:<taskId>` with the gate sequence's time
 * to live. A reader verifies the claim before it relies on the node.
 *
 * Written best-effort by the caller: this record never gates the interrupt.
 */
export type WayflowGateNodeClaim = { node: string; attestation: string };

function gateNodeClaimKey(runId: string, taskId: string): string {
  return `cinatra:wayflow:gate-node:${runId}:${taskId}`;
}

function parseWayflowGateNodeClaim(value: unknown): WayflowGateNodeClaim | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { node, attestation } = value as { node?: unknown; attestation?: unknown };
  if (typeof node !== "string" || node.length === 0) return null;
  if (typeof attestation !== "string" || attestation.length === 0) return null;
  return { node, attestation };
}

export async function rememberWayflowGateNodeClaim(
  runId: string,
  taskId: string,
  claim: WayflowGateNodeClaim,
): Promise<void> {
  const parsed = parseWayflowGateNodeClaim(claim);
  if (!runId || !taskId || !parsed) return;
  const r = getPublisher();
  await r.set(gateNodeClaimKey(runId, taskId), JSON.stringify(parsed), "EX", GATE_SEQUENCE_TTL_S);
}

/** Read back the claim `rememberWayflowGateNodeClaim` stored for (run, gate
 *  task); null when absent, expired or malformed. */
export async function resolveWayflowGateNodeClaim(
  runId: string,
  taskId: string,
): Promise<WayflowGateNodeClaim | null> {
  if (!runId || !taskId) return null;
  const r = getPublisher();
  const raw = await r.get(gateNodeClaimKey(runId, taskId));
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return parseWayflowGateNodeClaim(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Reverse lookup: WayFlow task id → agent run id.
 *
 * Backs the multi-gate resume path: when `readAgentRunByTaskId` misses
 * because `agent_runs.a2a_task_id` is stale (lost an update race), the
 * wayflow- approval branch falls back to this map, which was written by
 * `getOrAddWayflowGateIndex` at INTERRUPT-emit time. Returns null when the
 * task id was never seen or the key expired (7-day TTL).
 */
export async function resolveRunIdByWayflowTaskId(
  taskId: string,
): Promise<string | null> {
  if (!taskId) return null;
  const r = getPublisher();
  const runId = await r.get(`cinatra:wayflow:task-run:${taskId}`);
  return typeof runId === "string" && runId.length > 0 ? runId : null;
}

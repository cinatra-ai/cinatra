import "server-only";
/**
 * The looks at the messages that wait leave the sessions alone (cinatra#7965).
 *
 * The pool of the sessions has ten connections. A read over a connection that went silent
 * keeps it until the time limit of the pool ends, and while all are taken nobody can sign in
 * at this server. So all looks of a server together do two such reads at the same time,
 * however many conversations wait and however often it looks. A read keeps its place until
 * all its connections are free: the rights of a person use two at a time, the assistants of
 * a person three. While both hang, this server sends nothing: a look gives up after a moment,
 * and a later one tries again.
 */
const AT_ONCE = 2;
const WAIT_MS = 4_000;

const STATE = Symbol.for("cinatra.reads-of-the-looks");
type Reading = { since: number };
/** On `globalThis`, because Next.js bundles a route and the start of the server apart. */
const shared = globalThis as { [STATE]?: { reading: Set<Reading>; next: Set<() => void> } };
const state = () => (shared[STATE] ??= { reading: new Set(), next: new Set() });

/** No read hangs. So many looks wait that this one did not get its turn. */
export class ManyReads extends Error {}

/** Read who a person is and what the person may use. `read` must not call this again. */
export async function amongFewReads<Result>(read: () => Promise<Result>): Promise<Result> {
  const { reading, next } = state();
  const own: Reading = { since: 0 };
  const begin = () => { own.since = performance.now(); reading.add(own); };
  if (reading.size < AT_ONCE) begin();
  else await new Promise<void>((resolve, reject) => {
    const turn = () => { begin(); resolve(); };
    next.add(turn);
    setTimeout(() => {
      if (!next.delete(turn)) return;
      const late = [...reading].filter(({ since }) => performance.now() - since >= WAIT_MS).length;
      reject(late > 0
        ? new Error(`${late} of the reads before it did not come back from the database in ${WAIT_MS / 1_000} s`)
        : new ManyReads("many looks at the same time"));
    }, WAIT_MS);
  });
  try {
    return await read();
  } finally {
    reading.delete(own);
    const [first] = next;
    // The place goes on to the next one, so nobody can come between.
    if (first) { next.delete(first); first(); }
  }
}

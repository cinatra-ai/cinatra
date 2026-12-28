import "server-only";
/**
 * The looks at the messages that wait leave the sessions alone (cinatra#7965).
 *
 * The pool of the sessions has ten connections and no time limit. A read over a connection
 * that went silent keeps it until the connection breaks, and when all are taken nobody can
 * sign in at this server. So all looks of a server together do two such reads at the same
 * time, however many conversations wait and however often it looks. A read asks one thing
 * after the other and holds one connection; only the assistants of a person are read with
 * three. When both hang, this server sends nothing: a look gives up after a moment, and a
 * later one tries again.
 */
const AT_ONCE = 2;
const WAIT_MS = 4_000;

const STATE = Symbol.for("cinatra.reads-of-the-looks");
/** On `globalThis`, because Next.js bundles a route and the start of the server apart. */
const shared = globalThis as { [STATE]?: { reading: number; next: Set<() => void> } };
const state = () => (shared[STATE] ??= { reading: 0, next: new Set() });

/** Read who a person is and what the person may use. `read` must not call this again. */
export async function amongFewReads<Result>(read: () => Promise<Result>): Promise<Result> {
  const { next } = state();
  if (state().reading < AT_ONCE) state().reading += 1;
  else await new Promise<void>((resolve, reject) => {
    next.add(resolve);
    setTimeout(() => {
      if (next.delete(resolve)) reject(new Error(`${AT_ONCE} earlier reads have not come back from the database`));
    }, WAIT_MS);
  });
  try {
    return await read();
  } finally {
    const [first] = next;
    // The place goes on to the next one, so nobody can come between.
    if (first) { next.delete(first); first(); } else state().reading -= 1;
  }
}

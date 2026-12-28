/**
 * Two reads ask the database for several things at once: the projects of a person, and the
 * assistants. When one of them fails, the error goes on only when the others have ended
 * (cinatra#7965). Until then each of them holds a connection of the sessions, and a caller who
 * already has the error would ask again and take more. And an error is never an empty list: a
 * failed read of the paused assistants would show a paused one.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Asked = { words: string; fail: () => void; reply: () => void };
const asked: Asked[] = [];
const EMPTY = { rows: [], rowCount: 0 };
/** One assistant is installed, so the reader asks what belongs to it. */
const INSTALLED = ["@example/writer", "template-1", "Writer", null, "u-writer", "writer", "extension", {}];

beforeEach(() => {
  asked.length = 0;
  globalThis.__cinatraBetterAuthPool = {
    query: (config: { text: string } | string) => {
      const words = typeof config === "string" ? config : config.text;
      if (words.includes('"installed_extension"')) return Promise.resolve({ rows: [INSTALLED], rowCount: 1 });
      if (!/assistant_(tag_alias|audience|pause)"|"teamMember" tm|public\.member m/.test(words)) return Promise.resolve(EMPTY);
      return new Promise((resolve, reject) => {
        asked.push({ words, fail: () => reject(new Error("the connection broke")), reply: () => resolve(EMPTY) });
      });
    },
  } as never;
  vi.resetModules();
});
afterEach(() => {
  globalThis.__cinatraBetterAuthPool = undefined;
});

it.each([
  ["the names of the assistants", "assistants", "assistant_tag_alias", 3],
  ["who may see them", "assistants", "assistant_audience", 3],
  ["which are paused", "assistants", "assistant_pause", 3],
  ["the teams of the person", "projects", "teamMember", 2],
  ["the organizations of the person", "projects", "public.member", 2],
])("a failed read of %s is an error, and it waits for the reads beside it", async (_what, of, table, together) => {
  const read = of === "assistants"
    ? (await import("@/lib/assistant-registry-reader")).readAssistantRegistryForActor({} as never)
    : (await import("@/lib/better-auth-db")).readProjectGrantsForUser("u-1", "org-1", {});
  let ended = "still reads";
  const end = read.then(() => { ended = "a list"; }, (err: Error) => { ended = String(err.cause ?? err); });
  await vi.waitFor(() => expect(asked).toHaveLength(together));

  const broken = asked.find(({ words }) => words.includes(table))!;
  broken.fail();
  for (const other of asked.filter((one) => one !== broken)) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toBe("still reads");
    other.reply();
  }
  await end;
  expect(ended).toBe("Error: the connection broke");
});

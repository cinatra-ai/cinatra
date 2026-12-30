// red-first-expect: _internalFollowSourceVersion is not a function
// The column write that follows a record's source, when the database answers that
// the version is taken. It takes the lock of its package first.
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const statements: string[] = [];
let answer: { code: string } = { code: "23505" };
// The pool the store takes where a process has set one.
const holder = globalThis as unknown as { __cinatraCanonicalManifestPool?: unknown };
holder.__cinatraCanonicalManifestPool = {
  query: async (query: string | { text: string }) => {
    const text = typeof query === "string" ? query : query.text;
    statements.push(text);
    if (/^update/i.test(text)) throw Object.assign(new Error("made-up database answer"), answer);
    return { rows: [], rowCount: 0 };
  },
};
afterAll(() => {
  delete holder.__cinatraCanonicalManifestPool;
});

import { _internalFollowSourceVersion } from "../canonical-store";

describe("the version column write that meets a taken version", () => {
  it("rolls back this write alone, which names no source", async () => {
    statements.length = 0;
    await expect(_internalFollowSourceVersion("iext_one", "2.0.0")).resolves.toBeNull();
    expect(statements.map((text) => text.split(" ")[0]!.toLowerCase())).toEqual(["begin", "select", "update", "rollback"]);
    expect(statements[1]).toContain("pg_advisory_xact_lock");
    const [set] = statements[2]!.split(" where ");
    expect(set).toContain('set "version"');
    expect(set).not.toContain('"source"');
  });

  it("passes any other answer of the database on", async () => {
    answer = { code: "57014" };
    await expect(_internalFollowSourceVersion("iext_one", "2.0.0")).rejects.toThrow();
  });
});

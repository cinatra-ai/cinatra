// red-first-expect: readInstalledExtensionInOneReading is not a function
// The install row and its edges are read in one transaction that sees one moment.
import { afterAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// What was said, and on which connection: the pool itself or the one a transaction takes.
const statements: string[] = [];
let reads = 0;
const said = (on: string) => async (query: string | { text: string }, params: unknown[] = []) => {
  const text = typeof query === "string" ? query : query.text;
  statements.push(`${on} ${text}`);
  // Only the read of the asked id finds a row, so that its edges are read too.
  const rows = text.startsWith("select") && ++reads === 1 && params.includes("iext_one") ? [Array.from({ length: 60 }, () => null)] : [];
  return { rows, rowCount: rows.length };
};
// The store takes a transaction connection from anything it knows as a pool, which it tells by the name.
class FakePool {
  query = said("pool");
  connect = async () => ({ query: said("transaction"), release: () => {} });
}
// The pool the store takes where a process has set one.
const holder = globalThis as unknown as { __cinatraCanonicalManifestPool?: unknown };
holder.__cinatraCanonicalManifestPool = new FakePool();
afterAll(() => {
  delete holder.__cinatraCanonicalManifestPool;
});

import { readInstalledExtensionInOneReading } from "../canonical-store";

it("reads in a repeatable-read transaction that writes nothing", async () => {
  await expect(readInstalledExtensionInOneReading("iext_one")).resolves.not.toBeNull();
  expect(statements[0]).toBe("transaction begin isolation level repeatable read read only");
  expect(statements.map((text) => text.split(" ").slice(0, 2).join(" "))).toEqual([
    "transaction begin", "transaction select", "transaction select", "transaction commit",
  ]);
});

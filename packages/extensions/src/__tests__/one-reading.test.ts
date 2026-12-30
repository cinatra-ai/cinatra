// red-first-expect: readInstalledExtensionInOneReading is not a function
// The install row and its edges are read in one transaction that sees one moment.
import { afterAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const statements: string[] = [];
// The pool the store takes where a process has set one.
const holder = globalThis as unknown as { __cinatraCanonicalManifestPool?: unknown };
holder.__cinatraCanonicalManifestPool = {
  query: async (query: string | { text: string }) => {
    const text = typeof query === "string" ? query : query.text;
    statements.push(text);
    // The first read finds a row, so that its edges are read too.
    const first = text.startsWith("select") && statements.filter((said) => said.startsWith("select")).length === 1;
    const rows = first ? [Array.from({ length: 60 }, () => null)] : [];
    return { rows, rowCount: rows.length };
  },
};
afterAll(() => {
  delete holder.__cinatraCanonicalManifestPool;
});

import { readInstalledExtensionInOneReading } from "../canonical-store";

it("reads in a repeatable-read transaction that writes nothing", async () => {
  await expect(readInstalledExtensionInOneReading("iext_one")).resolves.not.toBeNull();
  expect(statements[0]).toBe("begin isolation level repeatable read read only");
  expect(statements.map((text) => text.split(" ")[0])).toEqual(["begin", "select", "select", "commit"]);
});

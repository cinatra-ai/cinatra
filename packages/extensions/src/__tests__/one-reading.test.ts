// red-first-expect: readInstalledExtensionInOneReading is not a function
// The install row and its edges are read in one transaction that sees one moment.
import { afterAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const statements: string[] = [];
// The pool the store takes where a process has set one.
const holder = globalThis as unknown as { __cinatraCanonicalManifestPool?: unknown };
holder.__cinatraCanonicalManifestPool = {
  query: async (query: string | { text: string }) => {
    statements.push(typeof query === "string" ? query : query.text);
    return { rows: [], rowCount: 0 };
  },
};
afterAll(() => {
  delete holder.__cinatraCanonicalManifestPool;
});

import { readInstalledExtensionInOneReading } from "../canonical-store";

it("reads in a repeatable-read transaction that writes nothing", async () => {
  await expect(readInstalledExtensionInOneReading("iext_one")).resolves.toBeNull();
  expect(statements[0]).toBe("begin isolation level repeatable read read only");
  expect(statements.map((text) => text.split(" ")[0])).toEqual(["begin", "select", "commit"]);
});

// red-first-expect: buildPairedMetadataChangeQuery) is not a function
import { expect, it } from "vitest";
import { buildPairedMetadataChangeQuery } from "../database-metadata";

// Each value stands behind the number that the statement gives it.
const filled = (change: Parameters<typeof buildPairedMetadataChangeQuery>[1]) => {
  const { text, values } = buildPairedMetadataChangeQuery("made_up", change);
  return text.replace(/\$(\d+)/g, (_, n) => `<${values[Number(n) - 1]}>`);
};

it("moves the record from its expected bytes and writes the value with it", () => {
  expect(filled({ record: { key: "r", expectedRaw: "old", raw: "new" }, value: { key: "v", raw: "chosen" } })).toBe(
    'WITH moved AS (UPDATE "made_up"."metadata" SET value = <new> WHERE key = <r> AND value = <old> RETURNING key), ' +
      'written AS (INSERT INTO "made_up"."metadata" (key, value) SELECT <v>, <chosen> FROM moved ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value) ' +
      "SELECT key FROM moved",
  );
});

it("creates the record only when there is none, and changes the value only over the given bytes", () => {
  expect(
    filled({ record: { key: "r", expectedRaw: null, raw: "new" }, value: { key: "v", raw: "earlier", onlyIfRaw: "chosen" } }),
  ).toBe(
    'WITH moved AS (INSERT INTO "made_up"."metadata" (key, value) VALUES (<r>, <new>) ON CONFLICT (key) DO NOTHING RETURNING key), ' +
      'written AS (UPDATE "made_up"."metadata" SET value = <earlier> WHERE key = <v> AND value = <chosen> AND EXISTS (SELECT 1 FROM moved)) ' +
      "SELECT key FROM moved",
  );
});

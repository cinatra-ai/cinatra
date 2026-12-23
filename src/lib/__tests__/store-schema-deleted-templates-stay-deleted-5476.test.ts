/**
 * cinatra#5476: a fresh database holds no agent template that names a package
 * which does not exist.
 *
 * The bootstrap list deletes the archived system:* templates, but the builder
 * moves every statement-leading INSERT behind all other statements. A seed of
 * the same ids therefore ran after the DELETE and left the rows on every boot.
 *
 * These are TEXT assertions on the list in the order the builder returns it
 * (the order the boot runs it); no database.
 */
import { describe, expect, it } from "vitest";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const SCHEMA = "cinatra_test_schema";
const DELETE_RE = /^\s*DELETE\s+FROM\s+"[^"]+"\."agent_templates"\s+WHERE\s+id\s+IN\s*\(([^)]*)\)/i;
const INSERT_RE = /^\s*INSERT\s+INTO\s+"[^"]+"\."agent_templates"/i;

function idsOf(list: string): string[] {
  return [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

describe("bootstrap agent_templates deletes stay effective (cinatra#5476)", () => {
  const texts = buildCreateStoreSchemaQueries(SCHEMA).map((q) => q.text);

  const deletes = texts.flatMap((t, index) => {
    const m = DELETE_RE.exec(t);
    return m ? [{ index, ids: idsOf(m[1]) }] : [];
  });

  it("still deletes the archived system:* templates", () => {
    expect(deletes.flatMap((d) => d.ids)).toEqual(
      expect.arrayContaining(["system:scrape", "system:research", "system:enrichment"]),
    );
  });

  it("inserts no deleted id again after its DELETE", () => {
    const reinserted = deletes.flatMap(({ index, ids }) =>
      texts
        .slice(index + 1)
        .filter((t) => INSERT_RE.test(t))
        .flatMap((t) => ids.filter((id) => t.includes(`'${id}'`))),
    );
    expect(reinserted).toEqual([]);
  });
});

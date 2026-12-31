/**
 * WHICH STATEMENTS OF THE SETUP EVERY NEW PROCESS SENDS (cinatra#9008). They are marked where
 * they are declared, and the setup reads only the mark. This file reads their text, so that
 * a repair without a mark, or a mark on a change of the schema, does not pass unseen.
 */
import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const texts = (marked: boolean) =>
  buildCreateStoreSchemaQueries("cinatra").filter((statement) => ("everyNewProcess" in statement) === marked).map(({ text }) => text);
const changesRows = (text: string) => /^\s*(UPDATE|INSERT|DELETE)\b/.test(text);

describe("the statements of the setup that every new process sends", () => {
  it("are all plain statements that change rows, and two blocks", () => {
    expect(texts(false).filter(changesRows)).toEqual([]);
    expect(texts(true).filter((text) => !changesRows(text))).toEqual([
      expect.stringContaining("SET origin = jsonb_build_object"),
      expect.stringContaining("member dedup"),
    ]);
  });

  it("change no schema", () => {
    expect(texts(true)).toHaveLength(24);
    expect(texts(true).filter((text) => /\b(ALTER|CREATE|DROP)\b/.test(text))).toEqual([]);
  });
});

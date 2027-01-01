import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

const inv = JSON.parse(
  read("src/lib/object-history/__generated__/write-surface-inventory.json"),
) as {
  tally: Record<string, number>;
  surfaces: Array<{ action: string; status: string }>;
};

describe("write surface inventory", () => {
  it("only the object version restore action remains", () => {
    expect(inv.tally).toEqual({ MIGRATED: 1 });
    expect(inv.surfaces).toEqual([
      expect.objectContaining({ action: "restoreObjectToVersionAction", status: "MIGRATED" }),
    ]);
  });
});

// cinatra#6400 — the server action publishToRegistry published a package to the
// private destination without writing the approved-versions record, and nothing
// called it. It is removed from the actions module and the package entry point.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

describe("the publish action that wrote no record (cinatra#6400)", () => {
  // red-first-expect: the module still names publishToRegistry
  it.each(["actions.ts", "index.ts"])("%s no longer exports publishToRegistry", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    expect(source.length, "the module was read").toBeGreaterThan(0);
    expect(/\bpublishToRegistry\b/.test(source), "the module still names publishToRegistry").toBe(false);
  });
});

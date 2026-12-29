import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const MODULE = new URL("../_lib/touch-ratchet.mjs", import.meta.url).href;

// red-first-expect: to deeply equal
it("names every added line with its real number, also after added lines that begin with ++ or -- (cinatra#8125)", () => {
  const dir = mkdtempSync(join(tmpdir(), "touch-ratchet-"));
  const run = (command, ...args) => execFileSync(command, args, { cwd: dir, encoding: "utf8" });
  const commit = (files) => {
    for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
    run("git", "add", "-A");
    run("git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "change");
  };
  // The function asks git in its working directory, so it runs in the made-up repository.
  const added = (file, before = file) => JSON.parse(run(process.execPath, "--input-type=module", "-e", `
    const { getAddedLineNumbers } = await import(${JSON.stringify(MODULE)});
    const renames = new Map([[${JSON.stringify(file)}, ${JSON.stringify(before)}]]);
    console.log(JSON.stringify([...getAddedLineNumbers(${JSON.stringify(file)}, "HEAD~1", renames)]));`));
  try {
    run("git", "init", "-q");
    commit({ "note.md": ["first", "-- taken away", "middle", "last"], "old.md": ["-- one", "two"] });
    rmSync(join(dir, "old.md"));
    commit({
      "note.md": ["first", "-- a/x", "++ b/x", "text", "++", "-- a/y", "end of the block", "middle", "last", "++ b/z", "end"],
      "written-anew.md": ["++ b/x", "other text", "-- a/x", "end"],
    });
    expect(added("note.md")).toEqual([2, 3, 4, 5, 6, 7, 10, 11]);
    // Two files in one diff: the header lines of the second one are no lines of it.
    expect(added("written-anew.md", "old.md")).toEqual([1, 2, 3, 4]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

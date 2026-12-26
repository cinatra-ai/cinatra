// ---------------------------------------------------------------------------
// The unused add-from-chat module is RETIRED (cinatra#6329): it had no
// production caller, only its own package export. Its module, its test, its
// `./add-from-chat` package export and its path aliases left the tree
// together. While the file or the export survives, any caller can reach it
// again in one import, so this gate reads the tree itself (the file, the
// package export map, every import specifier in the workspace) and does not
// ask a module loader what a specifier resolves to.
//
// red-first-expect: add-from-chat
// ---------------------------------------------------------------------------
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";

const REPO = path.resolve(__dirname, "../../../..");

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
]);

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    let s;
    try {
      s = statSync(full);
    } catch {
      continue;
    }
    if (s.isDirectory()) sourceFiles(full, acc);
    else if (/\.(ts|tsx)$/.test(entry)) acc.push(full);
  }
  return acc;
}

const FILES = [
  ...sourceFiles(path.join(REPO, "src")),
  ...sourceFiles(path.join(REPO, "packages")),
].filter((f) => !f.includes("add-from-chat-retired"));

describe("cinatra#6329: the unused add-from-chat module is retired", () => {
  it("the module file is gone from the tree", () => {
    const surviving = ["packages/extensions/src/add-from-chat.ts"].filter((rel) =>
      existsSync(path.join(REPO, rel)),
    );
    expect(surviving).toEqual([]);
  });

  it("the extensions package has no add-from-chat export", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(REPO, "packages/extensions/package.json"), "utf8"),
    ) as { exports?: Record<string, unknown> };
    const routes = Object.entries(pkg.exports ?? {})
      .filter(([key, value]) => key.includes("add-from-chat") || JSON.stringify(value).includes("add-from-chat"))
      .map(([key]) => key);
    expect(routes).toEqual([]);
  });

  it("no source file imports it by package specifier or by relative path", () => {
    const importers: string[] = [];
    const specifier = /["'`](?:@cinatra-ai\/extensions\/add-from-chat|\.{1,2}\/(?:[^"'`\n]*\/)?add-from-chat)["'`]/;
    for (const file of FILES) {
      if (specifier.test(readFileSync(file, "utf8"))) importers.push(path.relative(REPO, file));
    }
    expect(importers).toEqual([]);
  });
});

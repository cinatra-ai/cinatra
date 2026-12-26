// The ONE seam for the Cinatra assistant's runtime config (cinatra#1927).
//
// Every caller obtains the runtime config through
// `getCinatraAssistantRuntimeConfig()`; only the seam's own module calls the
// in-code builder. A later step makes the seam read the assistant package's
// declared skill dependencies; with one seam, that change touches no call site.
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCinatraAssistantRuntimeConfig,
  getCinatraAssistantRuntimeConfig,
} from "../cinatra-assistant-config";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SEAM_MODULE = "src/lib/assistant-runtime/cinatra-assistant-config.ts";
const BUILDER_CALL = /\bbuildCinatraAssistantRuntimeConfig\s*\(/;

const SKIP_DIR = new Set(["node_modules", ".next", ".git", "dist", "build", "coverage", "__tests__", "extensions"]);
const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".cts"]);

/** Product source files under the given roots (test files excluded). */
function productFiles(roots: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIR.has(entry)) continue;
      const full = path.join(dir, entry);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!SOURCE_EXT.has(path.extname(entry))) continue;
      if (/\.(test|spec)\.[cm]?tsx?$/.test(entry)) continue;
      out.push(full);
    }
  };
  for (const root of roots) walk(path.join(REPO_ROOT, root));
  return out;
}

/** Source text with block and line comments removed (a comment is not a call). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("getCinatraAssistantRuntimeConfig — the one seam (cinatra#1927)", () => {
  it("returns a value deep-equal to the in-code builder's result, as a new object per call", async () => {
    const fromSeam = await getCinatraAssistantRuntimeConfig();
    expect(fromSeam).toEqual(buildCinatraAssistantRuntimeConfig());
    // Same per-call freshness as the builder: a new object every call.
    expect(await getCinatraAssistantRuntimeConfig()).not.toBe(fromSeam);
  });

  it("no module other than the seam's own calls buildCinatraAssistantRuntimeConfig(", () => {
    const offenders: string[] = [];
    for (const file of productFiles(["src", "packages"])) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      if (rel === SEAM_MODULE) continue;
      if (BUILDER_CALL.test(withoutComments(readFileSync(file, "utf8")))) offenders.push(rel);
    }
    expect(offenders, `call getCinatraAssistantRuntimeConfig() instead in: ${offenders.join(", ")}`).toEqual([]);
  });
});

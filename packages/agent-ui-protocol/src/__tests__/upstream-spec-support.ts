import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

const UPSTREAM = "@a2ui/web_core";
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** Folder of the installed upstream package, or null when it is not installed.
 * Resolves its main entry and walks up to its package.json (releases do not
 * export package.json); nothing of the package is loaded. */
export function installedUpstreamFolder(from: string): string | null {
  let dir: string;
  try {
    dir = path.dirname(createRequire(from).resolve(UPSTREAM));
  } catch (error) {
    if ((error as { code?: string }).code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
  for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest) && readJson(manifest).name === UPSTREAM) return dir;
  }
  return null;
}

/** What is wrong with an upstream package folder; empty when it is the declared
 * version and ships the spec. Shipped means: the versioned schema folder exists
 * (old and new releases) and, where the release has a spec versions file, that
 * file (read as text) names the spec. */
export function upstreamProblems(folder: string, declared: string, spec: string): string[] {
  const problems: string[] = [];
  const installed = readJson(path.join(folder, "package.json")).version;
  if (installed !== declared) problems.push(`installed ${installed}, declared ${declared}`);
  const src = path.join(folder, "src");
  if (!existsSync(path.join(src, `v${spec.replace(".", "_")}`, "schemas"))) {
    problems.push(`no schema folder for spec ${spec}`);
  }
  const list = path.join(src, "spec_versions.js");
  const named = new RegExp(`["']v?${spec.replace(/\./g, "\\.")}["']`);
  if (existsSync(list) && !named.test(readFileSync(list, "utf8"))) {
    problems.push(`spec versions file does not name spec ${spec}`);
  }
  return problems;
}

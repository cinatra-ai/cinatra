// cinatra#5318: core reaches an artifact pack's renderer without a root
// dependency edge that names the pack.
//
// Both cases read the real tree through the generator itself: the artifact
// packs are the kind:"artifact" records it builds from the extension
// manifests, never a list kept here.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { buildManifest } from "../generate-extension-manifest.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let manifest;
beforeAll(async () => {
  manifest = await buildManifest();
});

describe("the root package and the artifact packs", () => {
  it("names no artifact pack the generator reads in dependencies or devDependencies", () => {
    const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const declared = new Set([
      ...Object.keys(rootPkg.dependencies ?? {}),
      ...Object.keys(rootPkg.devDependencies ?? {}),
    ]);
    const artifactPacks = manifest.records.filter((r) => r.kind === "artifact").map((r) => r.packageName);
    expect(artifactPacks.length).toBeGreaterThan(0);
    expect(artifactPacks.filter((name) => declared.has(name))).toEqual([]);
  });

  it("gives every renderer specifier of the generated map a tsconfig path alias", () => {
    const { config, error } = ts.parseConfigFileTextToJson(
      "tsconfig.json",
      readFileSync(path.join(REPO_ROOT, "tsconfig.json"), "utf8"),
    );
    expect(error).toBeUndefined();
    const paths = config.compilerOptions.paths;
    expect(manifest.artifactRenderers.length).toBeGreaterThan(0);
    const missing = manifest.artifactRenderers
      .map((a) => a.specifier)
      .filter((specifier) => !Array.isArray(paths[specifier]));
    expect(missing).toEqual([]);
  });
});

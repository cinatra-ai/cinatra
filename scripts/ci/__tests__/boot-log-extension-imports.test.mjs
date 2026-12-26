// cinatra#5305: the prod-boot e2e start log must show no extension import that
// core needs at start failing in the required-only image. This file pins the
// pure log reader (scripts/ci/boot-log-extension-imports.mjs) with made-up
// specifiers only, and that prod-boot-e2e.sh calls it.
//
// The module is imported dynamically so this file LOADS on a tree that lacks it
// and fails there by assertion.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = resolve(HERE, "..", "boot-log-extension-imports.mjs");
const SCRIPT = resolve(HERE, "..", "prod-boot-e2e.sh");

const mod = await import(MODULE).catch(() => ({}));

const REQUIRED = "@madeup-vendor/needed-pack";
const OPTIONAL = "@madeup-vendor/spare-pack";
const sets = { required: new Set([REQUIRED]), universe: new Set([REQUIRED, OPTIONAL]) };

const find = (text) => {
  expect(typeof mod.findExtensionImportFailures).toBe("function");
  return mod.findExtensionImportFailures(text, sets);
};

describe("boot-log-extension-imports (cinatra#5305)", () => {
  it("flags a raw not-found of a made-up optional extension", () => {
    const line = `Error: Cannot find module '${OPTIONAL}/server' imported from /app/.next/server/chunks/x.js`;
    expect(find(line)).toEqual([{ kind: "raw-not-found", packageName: OPTIONAL, line }]);
  });

  it("flags a raw not-found given as a path under the extensions folder", () => {
    const line = "Module not found: Can't resolve '/repo/extensions/madeup-vendor/spare-pack/src/index.ts'";
    expect(find(line).map((f) => f.packageName)).toEqual([OPTIONAL]);
  });

  it("does not flag the guard line for a made-up optional extension", () => {
    const line =
      `[extension-load-guard] optional extension module "${OPTIONAL}/server" is absent from this build — ` +
      `resolving the standardized degraded result (surface degrades per entry): Cannot find module '${OPTIONAL}/server'`;
    expect(find(line)).toEqual([]);
  });

  it("flags the guard line for a made-up required extension", () => {
    const line =
      `[extension-load-guard] optional extension module "${REQUIRED}" is absent from this build — ` +
      `resolving the standardized degraded result (surface degrades per entry): Cannot find module '${REQUIRED}'`;
    expect(find(line)).toEqual([{ kind: "guard-required-absent", packageName: REQUIRED, line }]);
  });

  it("does not flag an ordinary line or a not-found outside both locks", () => {
    const text = [
      "[boot] StaticBundleLoader: 2 packages",
      "Error: Cannot find module '@madeup-other/not-an-extension'",
      "Error: Cannot find module './relative-file'",
    ].join("\n");
    expect(find(text)).toEqual([]);
  });

  it("prod-boot-e2e.sh runs the reader on the app start log", () => {
    expect(readFileSync(SCRIPT, "utf8")).toContain(
      'node "${CHECK_DIR}/boot-log-extension-imports.mjs" --repo-root "${CHECK_DIR}/../.." <<<"$APP_LOGS"',
    );
  });
});

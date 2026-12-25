// cinatra#4519 — the manifest generator emits the short names of the catalogued
// extensions, by declared kind, into src/lib/generated/extension-short-names.ts:
// import-free data with no server-only guard, so a plain Node module may import
// it. Pins the derivation for a fixture tree of made-up packs and the committed
// file's place in the generated set.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as generator from "../generate-extension-manifest.mjs";
import { GENERATED_MANIFEST_FILES } from "../generated-manifest-files.mjs";

const { extensionShortNamesByKind, emitExtensionShortNames } = generator;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const OUT = "src/lib/generated/extension-short-names.ts";

const FIXTURE_RECORDS = [
  { packageName: "@example-org/zeta-connector", kind: "connector" },
  { packageName: "@example-org/alpha-agent", kind: "agent" },
  { packageName: "@example-org/alpha-connector", kind: "connector" },
  { packageName: "@example-org/alpha-connector", kind: "connector" },
  { packageName: "@example-org/notes-artifact", kind: "artifact" },
  { packageName: "@example-org/kindless" },
  { packageName: "unscoped-connector", kind: "connector" },
];

/** The emitted object literal parsed back into the value the module exports. */
function parseEmitted(text) {
  const start = text.indexOf("= {");
  const end = text.lastIndexOf("};");
  return JSON.parse(text.slice(start + 2, end + 1).replace(/,(\s*[\]}])/g, "$1"));
}

describe("extensionShortNamesByKind — the derivation", () => {
  it("groups short names by declared kind, sorted and once each; skips records without a kind or a scope", () => {
    expect(typeof extensionShortNamesByKind).toBe("function");
    expect(extensionShortNamesByKind(FIXTURE_RECORDS)).toEqual([
      { kind: "agent", shortNames: ["alpha-agent"] },
      { kind: "artifact", shortNames: ["notes-artifact"] },
      { kind: "connector", shortNames: ["alpha-connector", "zeta-connector"] },
    ]);
  });

  it("is empty for an empty catalogue", () => {
    expect(typeof extensionShortNamesByKind).toBe("function");
    expect(extensionShortNamesByKind([])).toEqual([]);
  });
});

describe("emitExtensionShortNames — the generated module text", () => {
  it("exports the derived map and imports nothing (no server-only guard)", () => {
    expect(typeof emitExtensionShortNames).toBe("function");
    const text = emitExtensionShortNames(FIXTURE_RECORDS);
    expect(text).toContain("export const GENERATED_EXTENSION_SHORT_NAMES_BY_KIND");
    expect(text).not.toMatch(/^\s*import\b/m);
    expect(text).not.toMatch(/["']server-only["']/);
    expect(parseEmitted(text)).toEqual({
      agent: ["alpha-agent"],
      artifact: ["notes-artifact"],
      connector: ["alpha-connector", "zeta-connector"],
    });
  });

  it("is deterministic and emits an empty map for an empty catalogue", () => {
    expect(typeof emitExtensionShortNames).toBe("function");
    expect(emitExtensionShortNames(structuredClone(FIXTURE_RECORDS))).toBe(emitExtensionShortNames(FIXTURE_RECORDS));
    expect(parseEmitted(emitExtensionShortNames([]))).toEqual({});
  });
});

describe("the committed generated file", () => {
  it("is in the generated set, so --check pins it byte for byte", () => {
    expect(GENERATED_MANIFEST_FILES).toContain(OUT);
  });

  it("exists and imports nothing, so plain Node may import it", () => {
    const file = path.join(REPO_ROOT, OUT);
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(/^\s*import\b/m);
    expect(text).not.toMatch(/["']server-only["']/);
    expect(Object.keys(parseEmitted(text)).length).toBeGreaterThan(0);
  });
});

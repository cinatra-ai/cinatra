// cinatra#4516: core keeps no map from an extension's short name to a directory.
//
// Core once held three copies of such a map for two agents. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `pack-slug-in-core`) reads
// every string token of core product code with the TypeScript parser and
// reports one whose value is the leaf of a pinned package. A quoted object key
// and an entry of a `new Map([...])` list are string tokens, so a slug-to-
// directory entry for an installed extension is a finding, and the base guard
// refuses a finding that the ledger does not already hold. This file pins that
// for the shapes such a map takes, with made-up `example-org` packages.
//
// Stated limit: a leaf is read only when written as a whole string token or a
// part of one (a path, a scoped name); a key built from pieces at run time is
// not read.

import { describe, expect, it } from "vitest";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type LeafGate = {
  scanPackLeafLiterals: (input: { file: string; text: string; packs: Set<string> }) => Finding[];
};

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const GATE_PATH = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-gate.mjs");
const gate = (await import(pathToFileURL(GATE_PATH).href)) as unknown as LeafGate;

const RULE = "pack-slug-in-core";
const PACKS = new Set(["@example-org/tide-planner-agent", "@example-org/quill-ledger-agent"]);
const TIDE = "tide-planner-agent (@example-org/tide-planner-agent)";
const QUILL = "quill-ledger-agent (@example-org/quill-ledger-agent)";

function leafFindings(text: string, file = "src/lib/agents-directory.ts"): string[] {
  return gate
    .scanPackLeafLiterals({ file, text, packs: PACKS })
    .filter((f) => f.rule === RULE)
    .map((f) => `${f.line} ${f.detail}`);
}

describe("core/extension border — a slug-to-directory map entry in core is a finding", () => {
  // red-first-pin: reports each key of a record from an extension's short name to an older directory name
  it("reports each key of a record from an extension's short name to an older directory name", () => {
    const text = [
      "const LEGACY_DIRECTORY_BY_SLUG: Record<string, string> = {",
      '  "tide-planner-agent": "tide-planner-desk",',
      '  "quill-ledger-agent": "quill-ledger-desk",',
      "};",
      "export function directoryFor(slug: string): string {",
      "  return LEGACY_DIRECTORY_BY_SLUG[slug] ?? slug;",
      "}",
    ].join("\n");
    expect(leafFindings(text)).toEqual([`2 ${TIDE}`, `3 ${QUILL}`]);
  });

  // red-first-pin: reports the entries of a Map built from pairs and of a computed key
  it("reports the entries of a Map built from pairs and of a computed key", () => {
    const text = [
      'const byMap = new Map([["tide-planner-agent", "tide-planner-desk"]]);',
      'const byComputedKey = { ["quill-ledger-agent"]: "quill-ledger-desk" };',
    ].join("\n");
    expect(leafFindings(text)).toEqual([`1 ${TIDE}`, `2 ${QUILL}`]);
  });

  // red-first-pin: reports the short name when it is the value and the directory is the key
  it("reports the short name when it is the value and the directory is the key", () => {
    expect(leafFindings('const slugByDirectory = { "tide-planner-desk": "tide-planner-agent" };\n')).toEqual([
      `1 ${TIDE}`,
    ]);
  });

  // red-first-pin: reports nothing for a directory resolved from the slug itself
  it("reports nothing for a directory resolved from the slug itself", () => {
    const text = [
      "export function directoryFor(slug: string): string {",
      "  return slug;",
      "}",
    ].join("\n");
    expect(leafFindings(text)).toEqual([]);
  });
});

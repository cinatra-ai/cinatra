// Field-renderer component map emitter (cinatra#1625, epic #1620 S8 — M3).
// Pins the committed generated file byte-for-byte against the emitter output for
// the CURRENT presence universe (a local proxy for the fail-closed `--check`
// staleness gate) and the per-claimant emission mechanics (the literal-import
// loader shape). The record below is empty while no pinned
// extension declares a component; the empty-input unit case below still holds
// independently.
//
// The committed file is generated for the extensions present (cinatra#5324): a
// job with only the required extensions writes it again for that set. The
// byte-proxy therefore emits the recorded entries whose declaring package is
// present on disk: every recorded entry except one whose package a lock pins
// and the disk lacks (absentPinnedPackages and entriesExcludingAbsentPins in
// generated-readings.mjs; a package no lock names is never left out). With every extension
// present (the full tree) that is the whole record, so a stale committed file
// or a wrong record still fails here; the generator's `--check` in "Perpetual
// core invariants" pins the committed full-set file as well.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { emitFieldRendererComponents } from "../generate-extension-manifest.mjs";
import { absentPinnedPackages, entriesExcludingAbsentPins, readAbsentPinnedPackages } from "../generated-readings.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const COMMITTED = join(REPO_ROOT, "src/lib/generated/field-renderer-components.ts");

// The claimant entries (cinatra#1625): what generate-extension-manifest derives
// from the extensions' cinatra.fieldRenderers[].component declarations, in its
// bindingId-sorted order. No pinned extension declares a component now: the last
// claimant, list-curator-agent, draws its review steps as host forms
// (cinatra#5851). Append the next claimant here.
const MIGRATED_ENTRIES = [];

// Two entries of one made-up package, for the cases that need entries to act on.
const SAMPLE_ENTRIES = ["one", "two"].map((name) => ({
  bindingId: `@example-org/claimant:${name}`,
  packageName: "@example-org/claimant",
  specifier: `@example-org/claimant/src/${name}-renderer`,
  resolution: "guardedOptional",
  propsApiVersion: 1,
}));

describe("emitFieldRendererComponents", () => {
  it("emits the current presence universe byte-identical to the committed generated file (--check proxy)", () => {
    const entries = entriesExcludingAbsentPins(MIGRATED_ENTRIES, readAbsentPinnedPackages(REPO_ROOT));
    expect(emitFieldRendererComponents(entries)).toBe(readFileSync(COMMITTED, "utf8"));
  });

  it("leaves out only the entries whose package a lock pins and the disk lacks (cinatra#5324)", () => {
    expect(typeof entriesExcludingAbsentPins).toBe("function");
    const names = [...new Set(SAMPLE_ENTRIES.map((e) => e.packageName))];
    const locks = [{ packages: names.map((packageName) => ({ packageName })) }];
    // The full tree: nothing is absent, every entry stays.
    expect(entriesExcludingAbsentPins(SAMPLE_ENTRIES, absentPinnedPackages(locks, new Set(names)))).toEqual(SAMPLE_ENTRIES);
    // A pinned package missing on disk: its entries leave.
    expect(entriesExcludingAbsentPins(SAMPLE_ENTRIES, absentPinnedPackages(locks, new Set()))).toEqual([]);
    // A package retired from every lock and from disk: its entries stay, so a stale record still fails.
    const otherLocks = [{ packages: [{ packageName: "@example-org/other" }] }];
    expect(entriesExcludingAbsentPins(SAMPLE_ENTRIES, absentPinnedPackages(otherLocks, new Set(["@example-org/other"])))).toEqual(SAMPLE_ENTRIES);
  });

  it("emits an empty object literal (no entries) for the empty presence universe", () => {
    const out = emitFieldRendererComponents([]);
    expect(out).toContain(
      "export const GENERATED_FIELD_RENDERER_COMPONENTS: Record<string, GeneratedFieldRendererComponentEntry> = {\n};",
    );
  });

  it("emits a client-safe literal-import loader keyed by binding id for a declared component", () => {
    const out = emitFieldRendererComponents([
      {
        bindingId: "@cinatra-ai/email-drafting-agent:email-drafts-review",
        packageName: "@cinatra-ai/email-drafting-agent",
        specifier: "@cinatra-ai/email-drafting-agent/field-renderer",
        resolution: "guardedOptional",
        propsApiVersion: 1,
      },
    ]);
    expect(out).toContain(
      '"@cinatra-ai/email-drafting-agent:email-drafts-review": { resolution: "guardedOptional", packageName: "@cinatra-ai/email-drafting-agent", propsApiVersion: 1, load: () => import("@cinatra-ai/email-drafting-agent/field-renderer") },',
    );
    // CLIENT-safe: the server-only guardedExtensionImport is never emitted as a
    // loader wrapper or import here (the doc comment names it, but no call/import).
    expect(out).not.toContain("guardedExtensionImport(");
    expect(out).not.toContain('import { guardedExtensionImport }');
    expect(out).not.toContain('import "server-only"');
  });

  it("emits one loader per declared component, in the given order", () => {
    const out = emitFieldRendererComponents([
      { bindingId: "@x/a:one", packageName: "@x/a", specifier: "@x/a/r", resolution: "required", propsApiVersion: 3 },
      { bindingId: "@x/b:two", packageName: "@x/b", specifier: "@x/b/r", resolution: "guardedOptional", propsApiVersion: 1 },
    ]);
    expect(out).toContain('"@x/a:one": { resolution: "required", packageName: "@x/a", propsApiVersion: 3, load: () => import("@x/a/r") },');
    expect(out).toContain('"@x/b:two": { resolution: "guardedOptional", packageName: "@x/b", propsApiVersion: 1, load: () => import("@x/b/r") },');
  });
});

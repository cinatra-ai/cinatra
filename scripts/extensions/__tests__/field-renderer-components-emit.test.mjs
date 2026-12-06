// Field-renderer component map emitter (cinatra#1625, epic #1620 S8 — M3).
// Pins the committed generated file byte-for-byte against the emitter output for
// the CURRENT presence universe (a local proxy for the fail-closed `--check`
// staleness gate) and the per-claimant emission mechanics (the literal-import
// loader shape). The first claimant migration (list-curator-agent) populated the
// map, so the byte-proxy now reflects those two entries; the empty-input unit
// case below still holds independently.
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

// The migrated S8/M3 claimant entries (cinatra#1625) — list-curator-agent (the
// retiring auditor claimant left this set with the cinatra#1796 teardown;
// blog-wordpress-publish-agent left it with cinatra#3650 and
// blog-linkedin-publish-agent with cinatra#4150, and their pinned packs declare
// no field renderer at all) —
// in the generator's bindingId-sorted order. This mirrors what
// generate-extension-manifest derives from the extensions'
// cinatra.fieldRenderers[].component declarations. Append the next claimant here.
const MIGRATED_ENTRIES = [
  {
    bindingId: "@cinatra-ai/blog-pipeline-agent:idea-selection",
    packageName: "@cinatra-ai/blog-pipeline-agent",
    specifier: "@cinatra-ai/blog-pipeline-agent/src/renderers/idea-selection",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-delivery-agent:output",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/send-confirmation",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-delivery-agent:send-confirmation",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/send-confirmation",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-drafting-agent:email-drafts-review",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/email-drafts-review",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-drafting-agent:follow-up-cadence",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/follow-up-cadence",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-follow-up-agent:email-drafts-review",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/email-drafts-review",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-follow-up-agent:follow-up-cadence",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/follow-up-cadence",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-outreach-agent:gmail-sender",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/gmail-sender",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-recipient-selection-agent:campaign-recipients-review",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/campaign-recipients-review",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/email-test-delivery-agent:input",
    packageName: "@cinatra-ai/email-artifacts",
    specifier: "@cinatra-ai/email-artifacts/src/renderers/test-delivery-input",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/list-curator-agent:final-list-review",
    packageName: "@cinatra-ai/list-curator-agent",
    specifier: "@cinatra-ai/list-curator-agent/src/list-curator-final-list-renderer",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
  {
    bindingId: "@cinatra-ai/list-curator-agent:scrape-schema-review",
    packageName: "@cinatra-ai/list-curator-agent",
    specifier: "@cinatra-ai/list-curator-agent/src/list-curator-scrape-schema-renderer",
    resolution: "guardedOptional",
    propsApiVersion: 1,
  },
];

describe("emitFieldRendererComponents", () => {
  it("emits the current presence universe byte-identical to the committed generated file (--check proxy)", () => {
    const entries = entriesExcludingAbsentPins(MIGRATED_ENTRIES, readAbsentPinnedPackages(REPO_ROOT));
    expect(emitFieldRendererComponents(entries)).toBe(readFileSync(COMMITTED, "utf8"));
  });

  it("leaves out only the entries whose package a lock pins and the disk lacks (cinatra#5324)", () => {
    expect(typeof entriesExcludingAbsentPins).toBe("function");
    const names = [...new Set(MIGRATED_ENTRIES.map((e) => e.packageName))];
    const locks = [{ packages: names.map((packageName) => ({ packageName })) }];
    // The full tree: nothing is absent, every entry stays.
    expect(entriesExcludingAbsentPins(MIGRATED_ENTRIES, absentPinnedPackages(locks, new Set(names)))).toEqual(MIGRATED_ENTRIES);
    // A pinned package missing on disk: its entries leave.
    expect(entriesExcludingAbsentPins(MIGRATED_ENTRIES, absentPinnedPackages(locks, new Set()))).toEqual([]);
    // A package retired from every lock and from disk: its entries stay, so a stale record still fails.
    const otherLocks = [{ packages: [{ packageName: "@example-org/other" }] }];
    expect(entriesExcludingAbsentPins(MIGRATED_ENTRIES, absentPinnedPackages(otherLocks, new Set(["@example-org/other"])))).toEqual(MIGRATED_ENTRIES);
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

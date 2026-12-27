// Installed-package binding collector (cinatra#151 Stage 5 — SOURCE B) pins.
//
// The collector enumerates <agentInstallDir>/<scope>/<name>/package.json,
// applies the SHARED validator skip-warn, merges with first-declarer-wins,
// and feeds: the runtime server action, the A2UI translator resolver, and
// kind-based ID lookups. Fixture-driven — no real DB (agent-install-path is
// mocked to a temp tree).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let FIXTURE_DIR = "";

vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => {
    if (!FIXTURE_DIR) throw new Error("fixture dir unset");
    return FIXTURE_DIR;
  },
}));

import {
  collectInstalledFieldRendererBindings,
  getMergedFieldRendererBindings,
  resolveRendererIdForKind,
  buildA2UiMidRunTranslatorResolver,
  __clearInstalledFieldRendererBindingsCache,
} from "../field-renderer-bindings.server";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";
import { A2UI_MID_RUN_TRANSLATOR_KINDS } from "@cinatra-ai/agent-ui-protocol/server";

function writePkg(scope: string, name: string, pkg: Record<string, unknown>) {
  const dir = join(FIXTURE_DIR, scope, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
}

beforeEach(() => {
  FIXTURE_DIR = mkdtempSync(join(tmpdir(), "frb-fixture-"));
  __clearInstalledFieldRendererBindingsCache();
});

afterEach(() => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  FIXTURE_DIR = "";
  __clearInstalledFieldRendererBindingsCache();
});

describe("collectInstalledFieldRendererBindings", () => {
  it("collects validated declarations from materialized packages", () => {
    writePkg("custom-scope", "future-agent", {
      name: "@custom-scope/future-agent",
      cinatra: {
        fieldRenderers: [
          { id: "@custom-scope/future-agent:gate", kind: "list-picker", priority: 70 },
        ],
      },
    });
    const entries = collectInstalledFieldRendererBindings();
    expect(entries).toEqual([
      {
        id: "@custom-scope/future-agent:gate",
        kind: "list-picker",
        priority: 70,
        declaredBy: "@custom-scope/future-agent",
      },
    ]);
  });

  it("SKIP-WARNs invalid runtime declarations and keeps an unknown kind with a warning (hostile data cannot break the host)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writePkg("s", "bad-agent", {
      name: "@s/bad-agent",
      cinatra: {
        fieldRenderers: [
          { id: "not-namespaced", kind: "list-picker", priority: 70 },
          { id: "@s/bad-agent:ok", kind: "no-such-kind", priority: 70 },
          { id: "@s/bad-agent:fine", kind: "list-picker", priority: 70 },
        ],
      },
    });
    const entries = collectInstalledFieldRendererBindings();
    // The bad id is skipped; the unknown kind is kept for the plain form (cinatra#5849).
    expect(entries.map((e) => e.id)).toEqual(["@s/bad-agent:fine", "@s/bad-agent:ok"]);
    expect(entries.find((e) => e.id === "@s/bad-agent:ok")?.kind).toBe("no-such-kind");
    // Each warning is its own assertion: the skipped invalid declaration…
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/skipped invalid declaration: .*cinatra\.fieldRenderers\[0\]: id must match/),
    );
    // …and the kept unknown kind.
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unknown kind "no-such-kind".*kept/));
    warn.mockRestore();
  });

  it("keeps a binding of the removed call-to-action kind as an unknown kind, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writePkg("s", "older-agent", {
      name: "@s/older-agent",
      cinatra: { fieldRenderers: [{ id: "@s/older-agent:step", kind: "cta", priority: 70 }] },
    });
    expect(collectInstalledFieldRendererBindings().map((e) => e.id)).toEqual(["@s/older-agent:step"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unknown kind "cta".*kept/));
    warn.mockRestore();
  });

  it("returns [] when the install dir is unreadable (normal degraded state)", () => {
    rmSync(FIXTURE_DIR, { recursive: true, force: true });
    expect(collectInstalledFieldRendererBindings()).toEqual([]);
  });

  it("first-declarer-wins among DIVERGENT runtime duplicates is ALPHABETICAL (sorted traversal), never filesystem-order", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Write the alphabetically-LATER package first so insertion order would
    // pick the wrong winner if traversal were unsorted.
    writePkg("s", "zz-agent", {
      name: "@s/zz-agent",
      cinatra: { fieldRenderers: [{ id: "@s/shared:gate", kind: "list-picker", priority: 10 }] },
    });
    writePkg("s", "aa-agent", {
      name: "@s/aa-agent",
      cinatra: { fieldRenderers: [{ id: "@s/shared:gate", kind: "list-picker", priority: 90 }] },
    });
    const entries = collectInstalledFieldRendererBindings();
    const hit = entries.filter((e) => e.id === "@s/shared:gate");
    expect(hit).toHaveLength(1);
    expect(hit[0].declaredBy).toBe("@s/aa-agent");
    expect(hit[0].priority).toBe(90);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("conflicting declarations"),
    );
    warn.mockRestore();
  });

  it("caches within the TTL and refreshes after the cache is cleared", () => {
    expect(collectInstalledFieldRendererBindings()).toEqual([]);
    writePkg("s", "late-agent", {
      name: "@s/late-agent",
      cinatra: { fieldRenderers: [{ id: "@s/late-agent:g", kind: "list-picker", priority: 70 }] },
    });
    expect(collectInstalledFieldRendererBindings()).toEqual([]); // cached
    __clearInstalledFieldRendererBindingsCache();
    expect(collectInstalledFieldRendererBindings()).toHaveLength(1);
  });
});

describe("getMergedFieldRendererBindings — generated precedence", () => {
  it("a runtime duplicate of a generated id never shadows the generated entry, and a DIVERGENT one is warned naming both declarers", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const generated = GENERATED_FIELD_RENDERER_BINDINGS[0];
    writePkg("s", "shadow-agent", {
      name: "@s/shadow-agent",
      cinatra: {
        fieldRenderers: [{ id: generated.id, kind: "list-picker", priority: 1 }],
      },
    });
    const merged = getMergedFieldRendererBindings();
    const hit = merged.filter((b) => b.id === generated.id);
    expect(hit).toHaveLength(1);
    expect(hit[0].kind).toBe(generated.kind);
    expect(hit[0].priority).toBe(generated.priority);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("@s/shadow-agent"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(generated.declaredBy),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("the generated binding wins"),
    );
    warn.mockRestore();
  });
});

describe("resolveRendererIdForKind", () => {
  it("resolves a kind's gate id from the generated bindings", () => {
    const generated = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "context-selector")!;
    expect(generated).toBeDefined();
    expect(resolveRendererIdForKind("context-selector")).toBe(generated.id);
  });

  it("a kind whose only pack binding was retired resolves to nothing (the idea step is a declared choice)", () => {
    expect(resolveRendererIdForKind("blog-idea-selection")).toBeUndefined();
  });

  it("returns undefined for a kind no present/installed package binds", () => {
    expect(resolveRendererIdForKind("kind-nobody-binds")).toBeUndefined();
  });

  it("cinatra#1796: the RETIRED reviewer-output kind resolves to nothing", () => {
    // The kind left KNOWN_FIELD_RENDERER_KINDS with the retirement teardown and
    // no package binds it any more, so the lookup must be empty rather than
    // silently resolving a stale id.
    expect(resolveRendererIdForKind("reviewer-output")).toBeUndefined();
  });
});

describe("buildA2UiMidRunTranslatorResolver", () => {
  it("core holds no translator of its own, so no binding in the build resolves to one (cinatra#5849)", () => {
    expect(Object.keys(A2UI_MID_RUN_TRANSLATOR_KINDS)).toEqual([]);
    const resolve = buildA2UiMidRunTranslatorResolver();
    for (const b of GENERATED_FIELD_RENDERER_BINDINGS) expect(resolve(b.id), b.id).toBeUndefined();
  });

  it("returns undefined for ids without an a2uiTranslator binding", () => {
    const resolve = buildA2UiMidRunTranslatorResolver();
    expect(resolve("@cinatra-ai/agent-builder:grouped-setup-form")).toBeUndefined();
    expect(resolve("@cinatra-ai/blog-pipeline-agent:idea-selection")).toBeUndefined();
    // cinatra#5444: the follow-up agent no longer declares its unused `:output` binding.
    expect(resolve("@cinatra-ai/email-follow-up-agent:output")).toBeUndefined();
  });

  it("a package installed at run time keeps its binding whatever translator it names, and the name draws nothing (cinatra#5849)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writePkg("example-org", "follow-up-agent", {
      name: "@example-org/follow-up-agent",
      cinatra: {
        fieldRenderers: [
          {
            id: "@example-org/follow-up-agent:output",
            kind: "campaign-recipients-review",
            priority: 80,
            a2uiTranslator: "followups-output",
          },
          {
            id: "@example-org/follow-up-agent:drafts",
            kind: "campaign-recipients-review",
            priority: 80,
            a2uiTranslator: "constructor",
          },
        ],
      },
    });
    const resolve = buildA2UiMidRunTranslatorResolver();
    expect(collectInstalledFieldRendererBindings().map((b) => b.id).sort()).toEqual([
      "@example-org/follow-up-agent:drafts",
      "@example-org/follow-up-agent:output",
    ]);
    expect(warn).not.toHaveBeenCalled();
    // A name every object inherits is no translator either.
    expect(resolve("@example-org/follow-up-agent:output")).toBeUndefined();
    expect(resolve("@example-org/follow-up-agent:drafts")).toBeUndefined();
    warn.mockRestore();
  });
});

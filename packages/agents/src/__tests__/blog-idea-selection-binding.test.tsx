// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fieldRendererRegistry,
  type FieldRendererContext,
} from "../field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { hasFieldRendererComponent } from "../field-renderer-components";
import { hasMidRunHitlBinding } from "../orchestrator-mid-run-hitl";

const CTX: FieldRendererContext = { connectedApps: [] };
const BINDING_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";

describe("blog-pipeline idea step: retired binding, declared choice", () => {
  beforeAll(() => {
    ensureDefaultFieldRenderersRegistered();
  });

  it("the pinned pipeline declares the idea step as a one-pick choice and ships no field renderer", () => {
    const pack = join(__dirname, "..", "..", "..", "..", "extensions", "cinatra-ai", "blog-pipeline-agent");
    const oas = JSON.parse(readFileSync(join(pack, "cinatra", "oas.json"), "utf8")) as {
      $referenced_components?: Record<string, { metadata?: { cinatra?: { choice?: Record<string, unknown> } } }>;
    };
    const choice = oas.$referenced_components?.idea_selection_gate?.metadata?.cinatra?.choice;
    expect(choice).toMatchObject({ rowsFrom: "ideas", selection: "one", minSelected: 1 });
    const manifest = JSON.parse(readFileSync(join(pack, "package.json"), "utf8")) as {
      cinatra?: { fieldRenderers?: unknown };
    };
    expect(manifest.cinatra?.fieldRenderers).toBeUndefined();
  });

  it("the former binding id has no component in the build, resolves to nothing and is no mid-run gate of its own", () => {
    expect(hasFieldRendererComponent(BINDING_ID)).toBe(false);
    expect(
      fieldRendererRegistry.resolve("selectedIdeaJson", { "x-renderer": BINDING_ID }, CTX as never),
    ).toBeFalsy();
    expect(hasMidRunHitlBinding(BINDING_ID)).toBe(false);
  });

  it("strict-id: the RETIRED shared reviewer binding resolves to nothing", () => {
    // cinatra#1796 teardown: the shared reviewer binding the chooser relocated
    // OFF is gone. Reconstructed here from parts so this file holds no live
    // reference to the retired identity (the same technique the
    // retirement-identity gate uses on itself).
    const RETIRED_SHARED_ID = ["@cinatra-ai/", "reviewer", "-agent:output"].join("");
    const orphaned = fieldRendererRegistry.resolve(
      "selectedIdeaJson",
      { "x-renderer": RETIRED_SHARED_ID },
      CTX as never,
    );
    expect(orphaned).toBeFalsy();
  });

  it("both panels forward validity reports through the mounted renderer", () => {
    for (const file of ["agentic-run-panel.tsx", "orchestrator-stepper-panel.tsx"]) {
      const source = readFileSync(join(__dirname, "..", file), "utf8");
      expect(source).toMatch(/<GateValidityOwner\s+renderer=\{RendererComponent\}/);
      expect(source).toContain("return <Renderer {...props} onValidityChange=");
    }
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from "vitest";
import {
  fieldRendererRegistry,
  type FieldRendererContext,
} from "../field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { hasFieldRendererComponent } from "../field-renderer-components";
import { hasMidRunHitlBinding } from "../orchestrator-mid-run-hitl";
import { KNOWN_FIELD_RENDERER_KINDS } from "../../../../scripts/extensions/agent-binding-kinds.mjs";

const CTX: FieldRendererContext = { connectedApps: [] };
const BINDING_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";

// That a panel holds its Continue on a renderer's "invalid" report and frees it on "valid" is
// proved for both panels in agentic-run-panel-setup-continue-3532.test.tsx and
// orchestrator-stepper-panel-setup-continue-3532.test.tsx.
describe("blog-pipeline idea step: retired binding, declared choice", () => {
  beforeAll(() => {
    ensureDefaultFieldRenderersRegistered();
  });

  it("the former binding id has no component in the build, resolves to nothing and is no mid-run gate of its own", () => {
    expect(hasFieldRendererComponent(BINDING_ID)).toBe(false);
    expect(
      fieldRendererRegistry.resolve("selectedIdeaJson", { "x-renderer": BINDING_ID }, CTX as never),
    ).toBeFalsy();
    expect(hasMidRunHitlBinding(BINDING_ID)).toBe(false);
    // The idea step is a declared choice; core keeps no renderer kind of its own for it (cinatra#7331).
    expect(KNOWN_FIELD_RENDERER_KINDS).not.toContain("blog-idea-selection");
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

});

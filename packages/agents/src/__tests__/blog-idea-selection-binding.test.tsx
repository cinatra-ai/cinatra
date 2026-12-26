// @vitest-environment jsdom
/**
 * The blog-pipeline idea-selection binding
 * (`@cinatra-ai/blog-pipeline-agent:idea-selection`, kind
 * "blog-idea-selection") is RETIRED at the pinned pipeline: the idea step is a
 * one-pick choice that Cinatra draws, declared in the flow
 * (`metadata.cinatra.choice`, cinatra-ai/blog-pipeline-agent#97), and the pack
 * ships no screen of its own.
 *
 * The KIND stays in the host table on the schema floor, so a binding of the
 * kind that an older pack installed at runtime still declares degrades to the
 * floor and never blanks.
 *
 * Asserts:
 *   - the pinned pipeline declares the idea step as a choice and ships no
 *     field renderer; its former binding id resolves to nothing and is no
 *     mid-run gate of its own;
 *   - the kind stays in the host vocabulary, like the other migrated kinds;
 *   - strict-id: the retired shared reviewer binding resolves to nothing;
 *   - a binding of the kind from an older pack keeps the kind's hold and floor.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ComponentType } from "react";
import { render, cleanup, waitFor } from "@testing-library/react";

import {
  continueAwaitsAPick,
  fieldRendererRegistry,
  type FieldRendererContext,
  type FieldRendererEntry,
  type FieldRendererProps,
} from "../field-renderer-registry";
import {
  ensureDefaultFieldRenderersRegistered,
  knownFieldRendererKinds,
  registerFieldRendererBindings,
} from "../register-default-renderers";
import {
  FIELD_RENDERER_PROPS_API_VERSION,
  hasFieldRendererComponent,
  __resetFieldRendererComponentMapForTests,
  __setFieldRendererComponentMapForTests,
} from "../field-renderer-components";
import { RendererFloorReportContext, SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import {
  classifyMidRunHitl,
  hasMidRunHitlBinding,
} from "../orchestrator-mid-run-hitl";

const CTX: FieldRendererContext = { connectedApps: [] };
const BINDING_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";
const rendererName = (renderer: unknown): string | undefined =>
  (renderer as ComponentType & { displayName?: string }).displayName;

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

  it("the kind stays in the host vocabulary (its floor keeps a not-in-build binding from blanking)", () => {
    expect(knownFieldRendererKinds()).toContain("blog-idea-selection");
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

  it("a binding of the kind from an older pack installed at runtime classifies as a mid-run gate", () => {
    const id = "@example/ideas:mid-run-pick";
    registerFieldRendererBindings([{ id, kind: "blog-idea-selection", priority: 80, midRunHitl: true }]);
    expect(hasMidRunHitlBinding(id)).toBe(true);
    expect(classifyMidRunHitl(id)).toBe(true);
  });
});

describe("the idea step's Continue waits for a pick (cinatra#3035)", () => {
  beforeAll(() => {
    ensureDefaultFieldRenderersRegistered();
  });

  it("continueAwaitsAPick holds only a held entry with no non-empty string pick", () => {
    const held = { holdsContinueUntilPicked: true } as FieldRendererEntry;
    expect(continueAwaitsAPick(undefined, {})).toBe(false);
    expect(continueAwaitsAPick({ holdsContinueUntilPicked: false } as FieldRendererEntry, {})).toBe(false);
    for (const pick of [undefined, "", 7, { id: "x" }]) expect(continueAwaitsAPick(held, { userResponse: pick })).toBe(true);
    const pick = JSON.stringify({ artifactId: "idea-a", representationRevisionId: "rev-a" });
    expect(continueAwaitsAPick(held, { userResponse: pick })).toBe(false);
  });
});

describe("the floor commits no pick, so a floor-drawn idea step does not hold its Continue (cinatra#3035)", () => {
  const PICK = JSON.stringify({ artifactId: "idea-a", representationRevisionId: "rev-a" });
  const resolveId = (id: string) =>
    fieldRendererRegistry.resolve("selectedIdeaJson", { "x-renderer": id }, CTX as never);

  beforeAll(() => {
    ensureDefaultFieldRenderersRegistered();
  });

  afterEach(() => {
    cleanup();
    __resetFieldRendererComponentMapForTests();
    vi.restoreAllMocks();
  });

  it("a binding of the kind with no component in the build draws the floor and does not hold", () => {
    const id = "@example/ideas:pick";
    expect(hasFieldRendererComponent(id)).toBe(false);
    registerFieldRendererBindings([{ id, kind: "blog-idea-selection", priority: 80, midRunHitl: true }]);
    const entry = resolveId(id);
    expect(entry!.renderer).toBe(SchemaOnlyFloorRenderer);
    expect(entry!.holdsContinueUntilPicked).toBe(false);
    // What the floor buffers for the object schema { selectedIdeaJson: string }: no userResponse.
    expect(continueAwaitsAPick(entry, {})).toBe(false);
    expect(continueAwaitsAPick(entry, { selectedIdeaJson: PICK })).toBe(false);
  });

  it("a binding whose component degrades tells the host that mounted it, and its entry keeps the kind's hold", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = "@example/ideas:degrading-pick";
    __setFieldRendererComponentMapForTests({
      [id]: {
        resolution: "guardedOptional",
        packageName: "@example/ideas",
        propsApiVersion: FIELD_RENDERER_PROPS_API_VERSION,
        load: async () => {
          throw new Error("chunk unavailable");
        },
      },
    });
    registerFieldRendererBindings([{ id, kind: "blog-idea-selection", priority: 80, midRunHitl: true }]);
    const entry = resolveId(id);
    expect(rendererName(entry!.renderer)).toBe(`ExtensionFieldRenderer(${id})`);
    const props = {
      fieldName: "selectedIdeaJson",
      schema: { type: "string" },
      value: "",
      onChange: () => {},
      context: CTX,
    } as unknown as FieldRendererProps;
    const reports: boolean[] = [];
    const report = (floored: boolean) => {
      reports.push(floored);
    };
    const mounted = render(
      createElement(RendererFloorReportContext.Provider, { value: report }, createElement(entry!.renderer, props)),
    );
    // The load window: not floored, the component may still mount.
    expect(reports[0]).toBe(false);
    await waitFor(() => expect(reports.at(-1)).toBe(true));
    // One instance's floor is that instance's: the entry, shared by every instance of the id, keeps the hold.
    expect(entry!.holdsContinueUntilPicked).toBe(true);
    expect(continueAwaitsAPick(entry, { selectedIdeaJson: PICK })).toBe(true);
    // An unmounted instance stops lifting its host's hold.
    mounted.unmount();
    expect(reports.at(-1)).toBe(false);
  });

  it("each Continue caller lifts the hold only on the floor report of the renderer it mounts", () => {
    const src = (file: string) => readFileSync(join(__dirname, "..", file), "utf8");
    const card = src("agent-hitl-screen-card.tsx");
    expect(card).toMatch(/<RendererFloorReportContext\.Provider value=\{setRendererFloored\}>\s*<AgentHitlScreenFields\b/);
    expect(card).toContain("awaitsPick={!rendererFloored && continueAwaitsAPick(resolveHitlGateEntry(runId, gate), activeBuffered)}");
    // The run panel and the stepper mount their renderer through its validity
    // owner (cinatra#3562). The floor report wraps that owner, and the owner
    // draws the renderer as its own child, so the renderer still reports its floor.
    const floorWrapsOwner =
      /<RendererFloorReportContext\.Provider value=\{setRendererFloored\}>\s*(?:\{\/\*[^*]*\*\/\}\s*)?<GateValidityOwner\s+renderer=\{RendererComponent\}/;
    const ownerDrawsRenderer = "return <Renderer {...props} onValidityChange=";
    const panel = src("agentic-run-panel.tsx");
    expect(panel).toMatch(floorWrapsOwner);
    expect(panel).toContain(ownerDrawsRenderer);
    expect(panel).toContain("(!rendererFloored && continueAwaitsAPick(hitlRendererEntry?.entry, bufferedHitlValue))");
    const stepper = src("orchestrator-stepper-panel.tsx");
    expect(stepper).toMatch(floorWrapsOwner);
    expect(stepper).toContain(ownerDrawsRenderer);
    expect(stepper).toContain("(!rendererFloored && continueAwaitsAPick(entry, bufferedHitlValue))");
    // No state is kept by binding id any more.
    expect(src("extension-field-renderer.tsx")).not.toMatch(/new Set<string>\(\)/);
  });

  it("each Continue caller keeps its floor report for the gate its renderer is keyed by", () => {
    const src = (file: string) => readFileSync(join(__dirname, "..", file), "utf8");
    // The key each caller remounts its renderer on is the key its floor report is kept for.
    const keyedOn: Array<[string, string]> = [
      ["agent-hitl-screen-card.tsx", "gateKey"],
      ["agentic-run-panel.tsx", "bufferedHitlValueKey"],
      ["orchestrator-stepper-panel.tsx", "bufferKey"],
    ];
    for (const [file, key] of keyedOn) {
      const text = src(file);
      expect(
        text.includes(`const [rendererFloored, setRendererFloored] = useGateRendererFloor(${key});`),
        `${file} keeps its floor report for ${key}`,
      ).toBe(true);
      // No plain boolean kept above the per-gate key.
      expect(
        /\[rendererFloored, setRendererFloored\] = useState\(/.test(text),
        `${file} keeps a plain floor boolean`,
      ).toBe(false);
    }
  });
});

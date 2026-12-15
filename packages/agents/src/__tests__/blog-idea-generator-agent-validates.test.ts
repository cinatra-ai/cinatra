/**
 * Hermetic regression gate for the blog-idea-generator-agent OAS.
 *
 * Loads `extensions/cinatra-ai/blog-idea-generator-agent/cinatra/oas.json` from disk and
 * asserts that the authored OAS validates clean against:
 *   - validateOasAgentJson (L1 validator)
 *   - scanOasForLlmMetadata (LLM metadata scanner — OAS-LLM-001..004)
 *   - scanOasForStartNodeInputsWithoutRequired (required+hidden invariant)
 *
 * Additionally enforces: agentspec_version, component_type, packageName,
 * the OpenAI/gpt-5.5 LLM pair, that toolboxes is UNDEFINED and hitlScreens
 * declares the context-selector HITL (from @cinatra-ai/context-selection-agent
 * integration — leaves now ship with 1 HITL by design), the single ApiNode
 * targeting templated /api/llm-bridge with SKILL.md auto-discovery (no
 * skill_source_path field), correct StartNode required+hidden coverage
 * (required=['brief'] + hidden=[6 others]), and EndNode shape with 2 outputs
 * (ideas array of plain strings + notes string) plus correct edge counts.
 * cinatra#3034 re-ratification: the two idea-batch outputs and their two edges
 * are retired — the ideas are filed one by one through the fan-out binding.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/blog-idea-generator-agent-validates.test.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";
import { readAgentContextSlotsFromOas } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { resolveContextNodeProvenance } from "@/lib/artifacts/context-attestation";
import { expectMessagesMatchAllowlist } from "./__fixtures__/known-broken-agents";

import {
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  validateOasAgentJson,
} from "../validate-agent-json";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/blog-idea-generator-agent/cinatra/oas.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;

// The context slots this agent declares, whole and in the order its pauses run. Every field is
// written out: `selectionMode` decides whether a person is asked or the run preselects (autonomous
// preselects, interactive waits), `resolutionMode`, the bounds and the accepted artifact types decide
// what the screen offers and how many picks it takes.
const DECLARED_SLOTS = [
  {
    slotId: "ideaContext",
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
];

describe("blog-idea-generator-agent OAS validates against L1, LLM-metadata, and required+hidden scanners", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    // The OAS declares its context slot only and core's loader injects the context
    // step at mount, so the file carries no context wiring. It is fully clean (zero
    // findings) AND mounts in WayFlow. The allowlist is empty;
    // expectMessagesMatchAllowlist therefore asserts the empty set here.
    expectMessagesMatchAllowlist("blog-idea-generator-agent", validateOasAgentJson(oas));
  });

  // The flow carries no copy of the context step: the declaration is all there is, so a pin that
  // drops or empties it would remove the context pause while every other check stays green.
  // red-first-pin: declares exactly the context slots core's loader adds a context step for: ideaContext
  it("declares exactly the context slots core's loader adds a context step for: ideaContext", () => {
    // The flow's own declaration, whole, and the same declaration read through core's reader (a strict
    // schema that adds no default: an absent optional field stays absent), so neither hides a change.
    const declared = (oas.metadata as { cinatra?: { contextSlots?: unknown } }).cinatra?.contextSlots;
    expect(declared).toEqual(DECLARED_SLOTS);
    expect(readAgentContextSlotsFromOas(oas)).toEqual(DECLARED_SLOTS);
  });

  // red-first-pin: core's loader adds the context step for each declared slot: a declaration-only slot, no copy, no marker
  it("core's loader adds the context step for each declared slot: a declaration-only slot, no copy, no marker", () => {
    // The server's re-anchor of an attested context node reads the loader's own rule: the generated id
    // `ctx-<slot>-<kind>` is anchored to the declaration only when the slot is declared exactly once,
    // no marker (author-placed or injected) exists for it and no generated id collides with the file.
    for (const { slotId } of DECLARED_SLOTS) {
      for (const [suffix, kind] of [
        ["resolve_context", "resolve"],
        ["finalize_interactive", "finalize"],
        ["finalize_autonomous", "finalize"],
      ] as const) {
        expect(
          resolveContextNodeProvenance(oas, `ctx-${slotId}-${suffix}`, { allowDeclarationAnchor: true }),
          `${slotId} ${suffix}`,
        ).toEqual({ slotId, kind, anchor: "declaration" });
      }
    }
  });

  it("scanOasForLlmMetadata returns [] (no OAS-LLM-001..004 findings)", () => {
    expect(scanOasForLlmMetadata(oas)).toEqual([]);
  });

  it("scanOasForStartNodeInputsWithoutRequired returns [] (required+hidden invariant covered)", () => {
    expect(scanOasForStartNodeInputsWithoutRequired(oas)).toEqual([]);
  });

  it("declares agentspec_version 26.1.0 + component_type Flow", () => {
    expect(oas.agentspec_version).toBe("26.1.0");
    expect(oas.component_type).toBe("Flow");
  });

  it("declares the locked OpenAI/gpt-5.5 LLM pair in metadata.cinatra.llm (no capabilityRequired)", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    const llm = cinatra.llm as Record<string, unknown>;
    expect(llm.preferredProvider).toBe("openai");
    expect(llm.preferredModel).toBe("gpt-5.5");
    expect(llm.capabilityRequired).toBeUndefined();
  });

  it("metadata.cinatra.packageName matches package.json name", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.packageName).toBe("@cinatra-ai/blog-idea-generator-agent");
  });

  it("metadata.cinatra.toolboxes is UNDEFINED — legacy MCP injection path (locked decision)", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra).not.toHaveProperty("toolboxes");
    expect(cinatra.toolboxes).toBeUndefined();
  });

  it("metadata.cinatra.hitlScreens declares context-selector HITL (from context-selection-agent integration)", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.hitlScreens).toEqual([
      "@cinatra-ai/context-selection-agent:context-selector",
    ]);
  });

  it("ApiNode targets {{CINATRA_BASE_URL}}/api/llm-bridge with agent_id='blog-idea-generator-agent' and no skill_source_path", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const apiNodes = Object.values(refs).filter((c) => c.component_type === "ApiNode");
    expect(apiNodes).toHaveLength(1);
    const apiNode = apiNodes[0]!;
    expect(apiNode.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    expect(apiNode.http_method).toBe("POST");
    const data = apiNode.data as Record<string, unknown>;
    expect(data.agent_id).toBe("blog-idea-generator-agent");
    expect(data.skill_source_path).toBeUndefined();
  });

  it("StartNode required=['brief'] AND hidden covers 6 other inputs incl. cinatra_run_id (the context step's own inputs are added by core's loader, not carried here); EndNode declares 2 outputs; 9 DFE + 2 CFE", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = refs.start;
    expect(start).toBeDefined();
    const meta = (start!.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.required).toEqual(["brief"]);
    expect(meta?.hidden).toEqual([
      "audience",
      "count",
      "tone",
      "existingIdeasContext",
      "referenceContent",
      "cinatra_run_id",
    ]);
    const startInputs = start!.inputs as Array<Record<string, unknown>>;
    const inputTitles = new Set(startInputs.map((i) => i.title as string));
    const requiredSet = new Set(meta?.required as string[]);
    const hiddenSet = new Set(meta?.hidden as string[]);
    const union = new Set<string>([...requiredSet, ...hiddenSet]);
    expect(union).toEqual(inputTitles);

    // EndNode shape
    const end = refs.end;
    expect(end).toBeDefined();
    const outputs = end!.outputs as Array<Record<string, unknown>>;
    const byTitle = new Map(outputs.map((o) => [o.title as string, o]));
    expect(byTitle.get("ideas")?.type).toBe("array");
    expect(byTitle.get("notes")?.type).toBe("string");
    // The ideas are plain text, and the batch pair is gone for good.
    expect(
      (byTitle.get("ideas")?.json_schema as { items?: { type?: string } } | undefined)?.items
        ?.type,
    ).toBe("string");
    expect(byTitle.has("ideaBatchTitle")).toBe(false);
    expect(byTitle.has("ideaBatchDocument")).toBe(false);

    // Edge counts. Two fewer than before cinatra#3034: the batch title and the
    // batch document each had an edge into the end node, and both are retired.
    // The agent declares its context slot and carries no context step of its own:
    // core's loader injects the step at mount (docker/wayflow/context_subflow_injection.py),
    // so the edges and the start inputs of the old copy are gone from this file.
    const dfc = oas.data_flow_connections as unknown[];
    expect(dfc.length).toBe(9);
    const cfc = oas.control_flow_connections as unknown[];
    expect(cfc.length).toBe(2);
  });
});

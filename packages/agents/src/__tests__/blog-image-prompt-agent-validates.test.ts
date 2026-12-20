/**
 * Hermetic regression gate for the blog-image-prompt-agent OAS.
 *
 * Loads `extensions/cinatra-ai/blog-image-prompt-agent/cinatra/oas.json` from disk and
 * asserts that the authored OAS validates clean against:
 *   - validateOasAgentJson (L1 validator)
 *   - scanOasForLlmMetadata (LLM metadata scanner)
 *   - scanOasForStartNodeInputsWithoutRequired (StartNode input coverage invariant)
 *
 * Additionally enforces: agentspec_version, component_type, packageName,
 * the OpenAI/gpt-5.5 LLM pair, no toolboxes (legacy MCP injection path is not
 * needed — this agent calls no tools), hitlScreens declares the context-selector
 * HITL (from @cinatra-ai/context-selection-agent integration — leaves now ship
 * with 1 HITL by design), the single ApiNode targeting templated
 * /api/llm-bridge with its instructions inline in data.system (the package
 * ships no skill; no skill_source_path field), correct StartNode required+hidden
 * coverage of all 6 inputs, and EndNode shape.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/blog-image-prompt-agent-validates.test.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";
import { readAgentContextSlotsFromOas } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { expectMessagesMatchAllowlist } from "./__fixtures__/known-broken-agents";

import {
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  validateOasAgentJson,
} from "../validate-agent-json";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/blog-image-prompt-agent/cinatra/oas.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;

// The context slots this agent declares, in the order its pauses run: ids, modes and bounds, and the
// NUMBER of accepted artifact types. `selectionMode` decides whether a person is asked or the run
// preselects (autonomous preselects, interactive waits); `resolutionMode` and the bounds decide what
// the screen offers and how many picks it takes. The accepted artifact types themselves are asserted
// in the agent's own repository, not here.
const DECLARED_SLOTS = [
  {
    slotId: "imagePromptContext",
    acceptedArtifactTypes: 2,
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
];

/** A declaration as DECLARED_SLOTS writes it: every field as declared, the accepted artifact types counted. */
const countAcceptedTypes = (slots: unknown) =>
  (Array.isArray(slots) ? slots : []).map(({ acceptedArtifactExtensions, ...rest }) => ({
    ...rest,
    acceptedArtifactTypes: Array.isArray(acceptedArtifactExtensions) ? acceptedArtifactExtensions.length : acceptedArtifactExtensions,
  }));

describe("blog-image-prompt-agent OAS validates against agent schema and metadata scans", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    // The OAS declares its context slot only and core's loader injects the context
    // step at mount, so the file carries no context wiring. It is fully clean (zero
    // findings); that the runtime mounts it is the runtime-mount CI job's check, not this test's. The allowlist is empty;
    // expectMessagesMatchAllowlist therefore asserts the empty set here.
    expectMessagesMatchAllowlist("blog-image-prompt-agent", validateOasAgentJson(oas));
  });

  // The flow carries no copy of the context step: its declaration is what core's loader reads to
  // inject the step at mount, so a pin that drops, empties or changes it would change the pause or
  // the screen while every other check stays green. This test compares the declaration only; that
  // the loader can mount the flow is exercised by the runtime-mount CI job, not here.
  // red-first-pin: declares exactly these context slots (ids, modes and bounds; the accepted artifact types are asserted in the agent's own repository)
  it("declares exactly these context slots (ids, modes and bounds; the accepted artifact types are asserted in the agent's own repository)", () => {
    // The flow's own declaration and the same declaration read through core's reader (a strict schema
    // that adds no default: an absent optional field stays absent), so neither hides a change. The
    // accepted artifact types are asserted in the agent's own repository, which owns its declaration.
    const declared = (oas.metadata as { cinatra?: { contextSlots?: unknown } }).cinatra?.contextSlots;
    expect(countAcceptedTypes(declared)).toEqual(DECLARED_SLOTS);
    expect(countAcceptedTypes(readAgentContextSlotsFromOas(oas))).toEqual(DECLARED_SLOTS);
  });

  it("scanOasForLlmMetadata returns [] (no LLM metadata findings)", () => {
    expect(scanOasForLlmMetadata(oas)).toEqual([]);
  });

  it("scanOasForStartNodeInputsWithoutRequired returns [] (required+hidden cover all inputs)", () => {
    expect(scanOasForStartNodeInputsWithoutRequired(oas)).toEqual([]);
  });

  it("declares agentspec_version 26.1.0 + component_type Flow", () => {
    expect(oas.agentspec_version).toBe("26.1.0");
    expect(oas.component_type).toBe("Flow");
  });

  it("declares metadata.cinatra.packageName matching the package.json name", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.packageName).toBe("@cinatra-ai/blog-image-prompt-agent");
  });

  it("declares metadata.cinatra.llm = { preferredProvider: 'openai', preferredModel: 'gpt-5.5' } with no extra keys", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    const llm = cinatra.llm as Record<string, unknown>;
    expect(llm).toEqual({
      preferredProvider: "openai",
      preferredModel: "gpt-5.5",
    });
  });

  it("omits metadata.cinatra.toolboxes (no toolboxes — agent calls no tools) and declares hitlScreens with context-selector HITL", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.toolboxes).toBeUndefined();
    expect(cinatra.hitlScreens).toEqual([
      "@cinatra-ai/context-selection-agent:context-selector",
    ]);
  });

  it("has exactly one ApiNode targeting templated /api/llm-bridge with SKILL.md auto-discovery (no skill_source_path)", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const apiNodes = Object.values(refs).filter((c) => c.component_type === "ApiNode");
    expect(apiNodes).toHaveLength(1);
    const apiNode = apiNodes[0]!;
    expect(apiNode.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    expect(apiNode.http_method).toBe("POST");
    const data = apiNode.data as Record<string, unknown>;
    expect(data.agent_id).toBe("blog-image-prompt-agent");
    // skill_source_path is omitted, and the package ships no skill of its own:
    // the bridge's own-skill probe (discoverBridgeSkillPath() in
    // src/app/api/llm-bridge/route.ts) finds no SKILL.md for this agent; the
    // instructions are inline in the step's data.system.
    expect(data.skill_source_path).toBeUndefined();
  });

  it("the generate step declares an empty tool list (it is offered no tool; the package ships no skill to keep)", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const step = Object.values(refs).find((c) => c.component_type === "ApiNode" && c.id === "generate")!;
    const meta = (step.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.tools).toEqual([]);
  });

  it("StartNode required=['draft'] + hidden covers 5 other inputs incl. cinatra_run_id (the context step's own inputs are added by core's loader, not carried here); covers all 6 inputs", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = refs.start;
    expect(start).toBeDefined();
    const meta = (start!.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.required).toEqual(["draft"]);
    expect(meta?.hidden).toEqual([
      "count",
      "placements",
      "style",
      "brandKeywords",
      "cinatra_run_id",
    ]);
    const inputs = start!.inputs as Array<Record<string, unknown>>;
    const inputTitles = new Set(inputs.map((i) => i.title as string));
    const required = new Set(meta?.required as string[]);
    const hidden = new Set(meta?.hidden as string[]);
    const union = new Set<string>([...required, ...hidden]);
    // required + hidden union covers every StartNode input title (set-equality)
    expect(union).toEqual(inputTitles);
    expect(union.size).toBe(6);
  });

  it("EndNode declares 2 expected outputs (prompts: array, notes: string)", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const end = refs.end;
    expect(end).toBeDefined();
    const outputs = end!.outputs as Array<Record<string, unknown>>;
    const byTitle = new Map(outputs.map((o) => [o.title as string, o.type as string]));
    expect(byTitle.get("prompts")).toBe("array");
    expect(byTitle.get("notes")).toBe("string");
    expect(byTitle.size).toBe(2);
  });
});

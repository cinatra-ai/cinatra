/**
 * Hermetic regression gate for the blog-draft-writer-agent OAS.
 *
 * Loads `extensions/cinatra-ai/blog-draft-writer-agent/cinatra/oas.json` from disk and
 * asserts that the authored OAS validates clean against:
 *   - validateOasAgentJson
 *   - scanOasForLlmMetadata (OAS-LLM-001..004)
 *   - scanOasForStartNodeInputsWithoutRequired
 *
 * Additionally enforces the locked behavior:
 *   - two ApiNodes: one targeting templated /api/llm-bridge, and the brand-voice
 *     read `read_brand_voice` at /api/agents/passthrough, which since
 *     blog-draft-writer-agent#56 is the host's own typed content read
 *     (artifact_content_read), not a tool module of the pack; no third ApiNode
 *   - OpenAI/gpt-5.5 LLM pair with no capabilityRequired
 *   - 1 HITL by design (context-selector from @cinatra-ai/context-selection-agent integration)
 *   - no toolboxes (no web_search)
 *   - no skill_source_path (autoDiscoverSkillPath via agent_id)
 *   - EndNode declares the structured blog-post outputs (title/excerpt/content+artifact/sourcesUsed/notes)
 * Plus the StartNode invariant (required + hidden cover all 9 inputs).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/blog-draft-writer-agent-validates.test.ts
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
  "../../../../extensions/cinatra-ai/blog-draft-writer-agent/cinatra/oas.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;

// The context slots this agent declares, whole and in the order its pauses run (the brand voice
// pauses first). Every field is written out: `selectionMode` decides whether a person is asked or the
// run preselects (autonomous preselects, interactive waits), `resolutionMode`, the bounds and the
// accepted artifact types decide what the screen offers and how many picks it takes.
const DECLARED_SLOTS = [
  {
    slotId: "brandVoice",
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "override",
    minItems: 0,
    maxItems: 1,
  },
  {
    slotId: "draftContext",
    acceptedArtifactExtensions: ["@cinatra-ai/blog-idea-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
];

// The brand-voice read (cinatra#4314). Since blog-draft-writer-agent#56 the flow
// checks the pick with its own steps and reads the ONE picked brand voice
// through the host's own content read, artifact_content_read, typed to the
// brand-voice type; the pack ships no tool module for it. Its URL, method and
// body are the one further call shape that the text-leaf parity gate admits
// beside its allowlisted endpoints (the bridge, /api/context-resolve and
// /api/context-finalize): packages/extensions/src/__tests__/blog-text-parity.test.ts,
// ALLOWED_API_URLS and BRAND_VOICE_READ.
const BRIDGE_URL = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const BRAND_VOICE_READ_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(oasPath), "..", "package.json"), "utf8")) as {
  cinatra?: { dependencies?: Array<{ packageName?: string; kind?: string; requirement?: string }> };
};

const expectBrandVoiceRead = (node: Record<string, unknown>): void => {
  expect(node.id).toBe("read_brand_voice");
  expect(node.url).toBe(BRAND_VOICE_READ_URL);
  expect(node.http_method).toBe("POST");
  // The exact body: the host's content read of the artifact and revision the
  // pick check answered, bound to one artifact type, and no toolbox_ids key
  // (no toolbox joins a passthrough read).
  const data = node.data as { input?: { objectType?: unknown } };
  const objectType = data.input?.objectType;
  expect(typeof objectType).toBe("string");
  expect(node.data).toEqual({
    tool: "artifact_content_read",
    input: {
      artifactId: "{{ artifactId }}",
      representationRevisionId: "{{ representationRevisionId }}",
      objectType,
    },
    agent_run_id: "{{ cinatra_run_id }}",
  });
  expect(node).not.toHaveProperty("toolbox_ids");
  // The type it reads belongs to a package the pack declares as a required
  // artifact dependency: the host admits the read by that declaration.
  const typePackage = (objectType as string).slice(0, (objectType as string).lastIndexOf(":"));
  const declared = (pkg.cinatra?.dependencies ?? [])
    .filter((d) => d.kind === "artifact" && d.requirement === "required")
    .map((d) => d.packageName);
  expect(declared).toContain(typePackage);
  const inputs = (node.inputs as Array<Record<string, unknown>>).map((i) => i.title);
  expect(inputs).toEqual(expect.arrayContaining(["artifactId", "representationRevisionId"]));
};

describe("blog-draft-writer-agent OAS validates against L1, LLM metadata, and StartNode input scans", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    // The OAS declares its context slots only and core's loader injects the context
    // steps at mount, so the file carries no context wiring. It is fully clean (zero
    // findings) AND mounts in WayFlow. The allowlist is empty;
    // expectMessagesMatchAllowlist therefore asserts the empty set here.
    expectMessagesMatchAllowlist("blog-draft-writer-agent", validateOasAgentJson(oas));
  });

  // The flow carries no copy of the context step: the declaration is all there is, so a pin that
  // drops or empties it would remove the context pauses while every other check stays green. The
  // loader chains the injected steps in the order the slots are declared.
  // red-first-expect: expected [ …(2) ] to deeply equal [ Array(2) ]
  it("declares exactly the context slots core's loader adds a context step for: brandVoice, draftContext", () => {
    // The flow's own declaration, whole, and the same declaration read through core's reader (a strict
    // schema that adds no default: an absent optional field stays absent), so neither hides a change.
    const declared = (oas.metadata as { cinatra?: { contextSlots?: unknown } }).cinatra?.contextSlots;
    expect(declared).toEqual(DECLARED_SLOTS);
    expect(readAgentContextSlotsFromOas(oas)).toEqual(DECLARED_SLOTS);
  });

  // red-first-expect: draftContext resolve_context: expected { slotId: 'draftContext'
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

  it("scanOasForStartNodeInputsWithoutRequired returns [] (required+hidden cover all inputs)", () => {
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
    expect(cinatra.packageName).toBe("@cinatra-ai/blog-draft-writer-agent");
  });

  it("metadata.cinatra.toolboxes is UNDEFINED (no web_search; no toolboxes)", () => {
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

  it("has exactly two ApiNodes: the brand-voice read and one targeting {{CINATRA_BASE_URL}}/api/llm-bridge with agent_id='blog-draft-writer-agent' and no skill_source_path", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const apiNodes = Object.values(refs).filter((c) => c.component_type === "ApiNode");
    expect(apiNodes).toHaveLength(2);
    const bridgeNodes = apiNodes.filter((c) => c.url === BRIDGE_URL);
    const otherNodes = apiNodes.filter((c) => c.url !== BRIDGE_URL);
    expect(bridgeNodes).toHaveLength(1);
    expect(otherNodes).toHaveLength(1);
    expectBrandVoiceRead(otherNodes[0]!);
    const apiNode = bridgeNodes[0]!;
    expect(apiNode.url).toBe(BRIDGE_URL);
    expect(apiNode.http_method).toBe("POST");
    const data = apiNode.data as Record<string, unknown>;
    expect(data.agent_id).toBe("blog-draft-writer-agent");
    expect(data.skill_source_path).toBeUndefined();
  });

  it("StartNode required=['idea'] + hidden covers the other 8 inputs including cinatra_run_id and the Regenerate note (the context steps' own inputs are added by core's loader, not carried here); EndNode declares the structured blog-post outputs (title/excerpt/content+artifact/sourcesUsed/notes); 26 DFE + 23 CFE", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = refs.start;
    expect(start).toBeDefined();
    const meta = (start!.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.required).toEqual(["idea"]);
    expect(meta?.hidden).toEqual([
      "tone",
      "length",
      "referenceContent",
      "audience",
      "voice",
      "sources",
      "cinatra_run_id",
      // The hidden revision note a Regenerate of the draft fills (cinatra#4264).
      "note",
    ]);
    const startInputs = start!.inputs as Array<Record<string, unknown>>;
    const inputTitles = new Set(startInputs.map((i) => i.title as string));
    const requiredSet = new Set(meta?.required as string[]);
    const hiddenSet = new Set(meta?.hidden as string[]);
    const coverage = new Set<string>([...requiredSet, ...hiddenSet]);
    expect(coverage).toEqual(inputTitles);

    const end = refs.end;
    expect(end).toBeDefined();
    const outputs = end!.outputs as Array<Record<string, unknown>>;
    const byTitle = new Map(outputs.map((o) => [o.title as string, o.type as string]));
    // The EndNode was reshaped from a monolithic draft:object into the
    // structured blog-post fields; content carries the declarative
    // @cinatra-ai/blog-post-artifact binding.
    expect([...byTitle.keys()].sort()).toEqual(["content", "excerpt", "notes", "sourcesUsed", "title"]);
    expect(byTitle.get("title")).toBe("string");
    expect(byTitle.get("excerpt")).toBe("string");
    expect(byTitle.get("content")).toBe("string");
    expect(byTitle.get("sourcesUsed")).toBe("array");
    expect(byTitle.get("notes")).toBe("string");
    const contentOut = outputs.find((o) => o.title === "content");
    const artifact = (contentOut?.cinatra as { artifact?: Record<string, unknown> } | undefined)?.artifact;
    expect(artifact?.extension).toBe("@cinatra-ai/blog-post-artifact");

    const dfc = oas.data_flow_connections as unknown[];
    // blog-draft-writer-agent#56's brand-voice steps (the pick check, its
    // branch, the host's content read, the text check, its branch and the six
    // plain-language endings) carry 26 data-flow and 23 control-flow
    // connections (the idea context step is core's, injected at mount, and is
    // not in this file). The Regenerate
    // note (cinatra#4264) is one of the data edges, from the start to the writer.
    expect(dfc.length).toBe(26);
    // That edge runs from the flow's start node's `note` output to the writer's
    // declared `note` input; both endpoints are read from this OAS.
    const startRef = (oas.start_node as { $component_ref: string }).$component_ref;
    expect(refs[startRef]?.component_type).toBe("StartNode");
    expect((refs[startRef].inputs as Array<{ title: string }>).map((i) => i.title)).toContain("note");
    const noteEdges = (dfc as Array<Record<string, unknown>>).filter(
      (c) =>
        (c.source_node as { $component_ref?: string } | undefined)?.$component_ref === startRef &&
        c.source_output === "note",
    );
    expect(noteEdges).toHaveLength(1);
    const writerRef = (noteEdges[0].destination_node as { $component_ref: string }).$component_ref;
    expect(writerRef).toBe("write");
    expect(noteEdges[0].destination_input).toBe("note");
    const writer = refs[writerRef];
    expect(writer?.component_type).toBe("ApiNode");
    expect(writer.url).toBe(BRIDGE_URL);
    expect((writer.inputs as Array<{ title: string }>).map((i) => i.title)).toContain("note");
    const cfc = oas.control_flow_connections as unknown[];
    expect(cfc.length).toBe(23);
  });
});

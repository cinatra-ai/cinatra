/**
 * Hermetic regression gate for the blog-image-generator-agent OAS.
 *
 * Loads `extensions/cinatra-ai/blog-image-generator-agent/cinatra/oas.json` from
 * disk and asserts that the authored OAS validates clean against:
 *   - validateOasAgentJson (L1 validator)
 *   - scanOasForLlmMetadata (LLM metadata scanner)
 *   - scanOasForStartNodeInputsWithoutRequired (StartNode input coverage invariant)
 *
 * Additionally enforces the shape wave P3 of cinatra#3034 gives this agent: it
 * takes the draft post and nothing that asks for more than one picture, its
 * placement is the featured image and is fixed by schema, it returns ONE image
 * record rather than a list, and its bridge node attaches no toolbox. Beside
 * the bridge node it has exactly one other ApiNode: the brand-voice read
 * `read_brand_voice` of blog-image-generator-agent#6, which since
 * blog-image-generator-agent#9 is the host's own typed content read
 * (artifact_content_read), not a tool module of the pack. The
 * predecessor of this package — `blog-image-prompt-agent` — wrote LISTS of
 * prompts; it is retired from the blog flow, and stays pinned only until the
 * pipeline package that still requires it is re-pinned.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/blog-image-generator-agent-validates.test.ts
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

// The brand-voice read (cinatra#4314). Since blog-image-generator-agent#9 the
// flow checks the pick with its own steps and reads the ONE picked brand voice
// through the host's own content read, artifact_content_read, typed to the
// brand-voice type; the pack ships no tool module for it. Its URL, method and
// body are the one further call shape that the text-leaf parity gate admits
// beside its allowlisted endpoints (the bridge, /api/context-resolve and
// /api/context-finalize): packages/extensions/src/__tests__/blog-text-parity.test.ts,
// ALLOWED_API_URLS and BRAND_VOICE_READ.
const BRIDGE_URL = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const BRAND_VOICE_READ_URL = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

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
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(oasPath), "..", "package.json"), "utf8")) as {
    cinatra?: { dependencies?: Array<{ packageName?: string; kind?: string; requirement?: string }> };
  };
  const typePackage = (objectType as string).slice(0, (objectType as string).lastIndexOf(":"));
  const declared = (pkg.cinatra?.dependencies ?? [])
    .filter((d) => d.kind === "artifact" && d.requirement === "required")
    .map((d) => d.packageName);
  expect(declared).toContain(typePackage);
  const inputs = (node.inputs as Array<Record<string, unknown>>).map((i) => i.title);
  expect(inputs).toEqual(expect.arrayContaining(["artifactId", "representationRevisionId"]));
};

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/blog-image-generator-agent/cinatra/oas.json",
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
    slotId: "imagePromptContext",
    acceptedArtifactExtensions: ["@cinatra-ai/blog-post-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
];
const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;

describe("blog-image-generator-agent OAS validates against agent schema and metadata scans", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    // The OAS declares its context slots only and core's loader injects the context
    // steps at mount, so the file carries no context wiring. It is fully clean (zero
    // findings) AND mounts in WayFlow. The allowlist is empty;
    // expectMessagesMatchAllowlist therefore asserts the empty set here.
    expectMessagesMatchAllowlist("blog-image-generator-agent", validateOasAgentJson(oas));
  });

  // The flow carries no copy of the context step: the declaration is all there is, so a pin that
  // drops or empties it would remove the context pauses while every other check stays green. The
  // loader chains the injected steps in the order the slots are declared.
  // red-first-expect: expected [ { …(6) }, …(1) ] to deeply equal [ Array(2) ]
  it("declares exactly the context slots core's loader adds a context step for: brandVoice, imagePromptContext", () => {
    // The flow's own declaration, whole, and the same declaration read through core's reader (a strict
    // schema that adds no default: an absent optional field stays absent), so neither hides a change.
    const declared = (oas.metadata as { cinatra?: { contextSlots?: unknown } }).cinatra?.contextSlots;
    expect(declared).toEqual(DECLARED_SLOTS);
    expect(readAgentContextSlotsFromOas(oas)).toEqual(DECLARED_SLOTS);
  });

  // red-first-expect: imagePromptContext resolve_context: expected { slotId: 'imagePromptContext'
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
    expect(cinatra.packageName).toBe("@cinatra-ai/blog-image-generator-agent");
  });

  it("names the retired prompt-writing package nowhere", () => {
    expect(JSON.stringify(oas)).not.toContain("blog-image-prompt-agent");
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

  it("omits metadata.cinatra.toolboxes and declares hitlScreens with context-selector HITL", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.toolboxes).toBeUndefined();
    expect(cinatra.hitlScreens).toEqual([
      "@cinatra-ai/context-selection-agent:context-selector",
    ]);
  });

  it("has exactly two ApiNodes: the brand-voice read and one targeting templated /api/llm-bridge, with an empty toolbox list", () => {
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
    expect(data.agent_id).toBe("blog-image-generator-agent");
    // No toolbox joins the turn, and the node says so rather than leaving the
    // claim to its prose (the W10 leaf-parity rule).
    expect(data.toolbox_ids).toEqual([]);
    // skill_source_path MUST be omitted — the bridge auto-discovers from agent_id.
    expect(data.skill_source_path).toBeUndefined();
  });

  it("takes the post, and nothing that asks for more than one picture", () => {
    const start = refs.start;
    expect(start).toBeDefined();
    const meta = (start!.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.required).toEqual(["post"]);
    expect(meta?.hidden).toEqual([
      "placement",
      "postArtifactId",
      "cinatra_run_id",
      // The hidden prompt a Regenerate of the picture fills (cinatra#4264).
      "prompt",
    ]);
    const inputs = start!.inputs as Array<Record<string, unknown>>;
    const inputTitles = new Set(inputs.map((i) => i.title as string));
    // The prompt writer's fields — a draft object, a picture count, a list of
    // placements, a style and brand keywords — are gone with it.
    for (const retired of ["draft", "count", "placements", "style", "brandKeywords"]) {
      expect(inputTitles.has(retired)).toBe(false);
    }
    const union = new Set<string>([
      ...(meta?.required as string[]),
      ...(meta?.hidden as string[]),
    ]);
    expect(union).toEqual(inputTitles);
    expect(union.size).toBe(5);
    // The prompt reaches the picture: exactly one data edge runs from the
    // start node's `prompt` output to the generating node's declared `prompt`
    // input; both endpoints are read from this OAS.
    const startRef = (oas.start_node as { $component_ref: string }).$component_ref;
    expect(refs[startRef]?.component_type).toBe("StartNode");
    const promptEdges = (oas.data_flow_connections as Array<Record<string, unknown>>).filter(
      (c) =>
        (c.source_node as { $component_ref?: string } | undefined)?.$component_ref === startRef &&
        c.source_output === "prompt",
    );
    expect(promptEdges).toHaveLength(1);
    const generatorRef = (promptEdges[0].destination_node as { $component_ref: string }).$component_ref;
    expect(generatorRef).toBe("generate");
    expect(promptEdges[0].destination_input).toBe("prompt");
    const generator = refs[generatorRef];
    expect(generator?.component_type).toBe("ApiNode");
    expect((generator.inputs as Array<{ title: string }>).map((i) => i.title)).toContain("prompt");
  });

  it("fixes the placement at the featured image", () => {
    const inputs = oas.inputs as Array<Record<string, unknown>>;
    const placement = inputs.find((i) => i.title === "placement");
    expect(placement).toBeDefined();
    expect(placement!.type).toBe("string");
    expect(placement!.default).toBe("featured");
    // The default is what a caller gets; the schema is what a caller CANNOT
    // get around. Both the bridge node's answer schema and the EndNode's admit
    // the featured placement only.
    for (const node of ["generate", "end"]) {
      const outputs = refs[node]!.outputs as Array<Record<string, unknown>>;
      const image = outputs.find((o) => o.title === "image")!;
      const schema = image.json_schema as {
        properties: { placement: { enum?: string[] } };
      };
      expect(schema.properties.placement.enum).toEqual(["featured"]);
    }
  });

  it("EndNode declares one picture (image: object) and notes, and binds nothing", () => {
    const end = refs.end;
    expect(end).toBeDefined();
    const outputs = end!.outputs as Array<Record<string, unknown>>;
    const byTitle = new Map(outputs.map((o) => [o.title as string, o.type as string]));
    // One object, never a list: a list would be more than one picture.
    expect(byTitle.get("image")).toBe("object");
    expect(byTitle.get("notes")).toBe("string");
    expect(byTitle.size).toBe(2);
    // The picture is a mid-run write, so no terminal binding files it.
    for (const output of outputs) {
      expect((output as { cinatra?: unknown }).cinatra).toBeUndefined();
    }
  });

  it("carries the post and the placement with the picture it returns", () => {
    const outputs = oas.outputs as Array<Record<string, unknown>>;
    const image = outputs.find((o) => o.title === "image")!;
    const schema = image.json_schema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(Object.keys(schema.properties).sort()).toEqual([
      "altText",
      "placement",
      "post",
      "prompt",
    ]);
    // All four are required: a picture nobody can describe to a reader who
    // cannot see it is not finished, and the placement is the featured one by
    // schema rather than by a default a caller could override.
    expect([...schema.required].sort()).toEqual([
      "altText",
      "placement",
      "post",
      "prompt",
    ]);
    const placement = schema.properties.placement as { enum?: string[] };
    expect(placement.enum).toEqual(["featured"]);
  });
});

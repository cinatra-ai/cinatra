/**
 * The REAL generated binding map and the pinned flow of the recipient selection agent (cinatra#3089, cinatra#3828).
 *
 * getMergedFieldRendererBindings() merges src/lib/generated/agent-bindings.ts (the map the generator writes from each
 * pinned package.json `cinatra.fieldRenderers`) with the runtime-installed bindings (none here: the runtime mount is
 * mocked away). No pinned package carries a mid-run recipients review gate: the recipient selection agent's review is a
 * declared choice and its removal is written by the host's generic `objects_update` step, read here from its pinned flow.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";
import { getMergedFieldRendererBindings } from "../field-renderer-bindings.server";
import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));

const OUTREACH = "@cinatra-ai/email-outreach-agent";

describe("the generated binding map no longer carries an outreach recipients-review gate", () => {
  it("has no outreach entry of kind campaign-recipients-review, in the map or in the merged snapshot", () => {
    const outreachReviews = (bindings: ReadonlyArray<{ id: string; kind: string }>) =>
      bindings.filter((b) => b.id.startsWith(`${OUTREACH}:`) && b.kind === "campaign-recipients-review");
    expect(outreachReviews(GENERATED_FIELD_RENDERER_BINDINGS)).toEqual([]);
    expect(outreachReviews(getMergedFieldRendererBindings())).toEqual([]);
  });
});

describe("the generated binding map no longer carries a recipient-selection recipients-review gate", () => {
  it("has no mid-run recipients-review entry of any package, in the map or in the merged snapshot", () => {
    const midRunReviews = (bindings: ReadonlyArray<{ id: string; kind: string; midRunHitl?: boolean }>) =>
      bindings.filter((b) => b.kind === "campaign-recipients-review" && b.midRunHitl === true);
    expect(midRunReviews(GENERATED_FIELD_RENDERER_BINDINGS)).toEqual([]);
    expect(midRunReviews(getMergedFieldRendererBindings())).toEqual([]);
    // What the recipient selection agent keeps is its result's `:output` binding, which is no gate.
    const resultBinding = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "campaign-recipients-review");
    expect(resultBinding?.id.endsWith(":output")).toBe(true);
    const owner = resultBinding!.id.split(":")[0]!;
    expect(GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.id.startsWith(`${owner}:`)).map((b) => b.id)).toEqual([
      resultBinding!.id,
    ]);
  });
});

describe("the recipients write has no second road (cinatra#4513)", () => {
  it("no recipients update tool is registered beside the generic objects_update write", () => {
    // red-first-expect: a second recipients write is registered
    const second = Object.keys(AGENT_BUILDER_TOOL_META).filter((name) => name.endsWith("recipients_update"));
    expect(second, "a second recipients write is registered").toEqual([]);
    const handlers = Object.keys(createAgentBuilderPrimitiveHandlers());
    expect(handlers).toContain("agent_list");
    expect(handlers.filter((name) => name.endsWith("recipients_update"))).toEqual([]);
  });
});

describe("the recipient selection agent writes its exclusions through objects_update, read from its pinned flow", () => {
  // The pack is read by the kind of its result binding, not by name (a core test does not name a pinned pack, cinatra#4531).
  const resultBinding = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "campaign-recipients-review");
  if (!resultBinding) throw new Error("no bundled binding of the campaign recipients review kind");
  const packDir = resultBinding.id.split(":")[0]!.replace(/^@/, "");
  const flowPath = path.resolve(__dirname, "../../../../extensions", packDir, "cinatra/oas.json");
  const flow = JSON.parse(fs.readFileSync(flowPath, "utf8")) as {
    $referenced_components: Record<string, { component_type: string; data?: { tool?: string; input?: Record<string, unknown> } }>;
    control_flow_connections: Array<{
      from_node: { $component_ref: string };
      from_branch?: string | null;
      to_node: { $component_ref: string };
    }>;
  };

  it("its apply step is the one write of the flow: a passthrough call of objects_update on the list the agent saved", () => {
    const steps = flow.$referenced_components;
    const passthroughTools = Object.entries(steps)
      // The refusal steps call run_refuse, which fails the run and writes nothing.
      .filter(([, node]) => node.component_type === "ApiNode" && typeof node.data?.tool === "string" && node.data.tool !== "run_refuse")
      .map(([id, node]) => id + ":" + node.data!.tool)
      .sort();
    // Besides the read of the saved list and the refusal steps, the one passthrough step is the write, and it names objects_update.
    expect(passthroughTools).toEqual(["apply:objects_update", "read_recipients:objects_read"]);
    expect(steps.apply.data?.input).toEqual({ objectId: "{{ listRef }}", data: "{{ patch }}" });
  });

  it("the write is reached from the recipients review through the apply branch, and the flow names no retired primitive", () => {
    const edges = flow.control_flow_connections.map(
      (e) => e.from_node.$component_ref + (e.from_branch ? "[" + e.from_branch + "]" : "") + "->" + e.to_node.$component_ref,
    );
    expect(edges).toContain("approval_gate->apply_wrap");
    expect(edges).toContain("apply_branch[ok]->apply");
    expect(edges.filter((e) => e.endsWith("->apply"))).toEqual(["apply_branch[ok]->apply"]);
    expect(JSON.stringify(flow)).not.toContain("email_outreach_recipients_update");
  });
});

/**
 * cinatra#6415 stage 1 — the product's step walks follow the runtime library's
 * catch node (PluginCatchExceptionNode), which holds the step it wraps under
 * `flow`, as the loader's own key list (_NESTING_KEYS) does.
 *
 * Stage 2 wraps a step its agent declared optional in such a node at load
 * time. The run reads its steps from the loader's declaration source (the
 * step-tool policy, agent-run-serde.ts), so a walk that did not follow `flow`
 * would refuse every model call inside the wrapped step. The document below has
 * the shape the pinned wayflowcore writes for a CatchExceptionStep (its `flow`
 * is written in place, with its own `$referenced_components`; see
 * docker/wayflow/tests/test_catch_node_runtime_behaviour.py, which builds it).
 *
 * An author never writes a catch node: OAS-RUNTIME-018 refuses one in an
 * authored flow, which is why the invariant scan of THIS document reports that
 * code and nothing else.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/catch-node-walks-6415.test.ts
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  findPublishingAncestor,
  findStepToolDeclaration,
  forEachRunStep,
  hasApiNodeStep,
  scanOasForInstallFindings,
  scanOasForRuntimeInvariantFindings,
  OPTIONAL_RESERVED_PREFIX,
} from "../validate-oas-runtime-invariants";
import { CATCH_NODE_KINDS } from "../artifact-binding";
import { collectPublishingSteps } from "../oas-compiler";

type Node = Record<string, unknown>;
const WRAP = "cinatra_optional__read_site";

const edge = (from: string, to: string, branch?: string) => ({
  component_type: "ControlFlowEdge",
  name: `${from}_to_${to}`,
  from_node: { $component_ref: from },
  from_branch: branch ?? null,
  to_node: { $component_ref: to },
});

/** A loader-shaped flow: start -> catch node (wrapping the model step read_site) -> next -> end. */
function loaderShaped(innerCinatra: Record<string, unknown> = { riskClass: "read_only", tools: ["web_search"] }, wrapCinatra?: Record<string, unknown>): Node {
  const inner: Node = {
    component_type: "Flow",
    id: "read_site_flow",
    name: "read_site_flow",
    inputs: [],
    outputs: [{ title: "cues", type: "string", default: "" }],
    start_node: { $component_ref: "read_site_start" },
    nodes: [{ $component_ref: "read_site_start" }, { $component_ref: "read_site" }, { $component_ref: "read_site_end" }],
    control_flow_connections: [edge("read_site_start", "read_site"), edge("read_site", "read_site_end")],
    data_flow_connections: [],
    $referenced_components: {
      read_site_start: { component_type: "StartNode", id: "read_site_start", name: "start", inputs: [], outputs: [], branches: ["next"] },
      read_site: {
        component_type: "ApiNode",
        id: "read_site",
        name: "read_site",
        url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
        http_method: "POST",
        data: {},
        outputs: [{ title: "cues", type: "string" }],
        metadata: { cinatra: innerCinatra },
      },
      read_site_end: { component_type: "EndNode", id: "read_site_end", name: "end", inputs: [], outputs: [{ title: "cues", type: "string" }], branch_name: "next" },
    },
  };
  return {
    component_type: "Flow",
    id: "loader-shaped",
    name: "loader-shaped",
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: WRAP }, { $component_ref: "next" }, { $component_ref: "end" }],
    control_flow_connections: [edge("start", WRAP), edge(WRAP, "next"), edge(WRAP, "next", "default_exception_branch"), edge("next", "end")],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [], outputs: [], branches: ["next"] },
      [WRAP]: {
        component_type: "PluginCatchExceptionNode",
        id: WRAP,
        name: WRAP,
        inputs: [],
        outputs: [{ title: "cues", type: "string", default: "" }],
        branches: ["default_exception_branch", "next"],
        flow: inner,
        except_on: {},
        catch_all_exceptions: true,
        component_plugin_name: "NodesPlugin",
        component_plugin_version: "26.1.2",
        ...(wrapCinatra ? { metadata: { cinatra: wrapCinatra } } : {}),
      },
      next: { component_type: "ApiNode", id: "next", name: "next", url: "https://example.invalid/next", http_method: "POST", data: {}, outputs: [] },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    },
  };
}

describe("cinatra#6415 — the run's step walks read a step wrapped in a catch node", () => {
  it("the run's traversal reaches the wrapped step, and its step-tool declaration is found", () => {
    const doc = loaderShaped();
    const ids: Array<string | null> = [];
    forEachRunStep(doc, ({ id }) => ids.push(id));
    expect(ids).toContain("read_site");
    expect(hasApiNodeStep(doc, "read_site")).toBe(true);
    expect(findStepToolDeclaration(doc, "read_site")).toEqual({ kind: "declared", tools: ["web_search"] });
  });

  it("the publishing ancestor of the wrapped step is the catch node, which does not publish", () => {
    expect(findPublishingAncestor(loaderShaped(), "read_site")).toEqual({ kind: "not_publishing", nodeId: WRAP });
  });

  it("the invariant scan reports no unread model step and no tool-list finding; only the authored-catch code", () => {
    const codes = scanOasForRuntimeInvariantFindings(loaderShaped()).map((f) => f.code);
    expect(codes).not.toContain("OAS-RUNTIME-016");
    expect(codes).not.toContain("OAS-RUNTIME-015");
    // The authored-source rule: a flow never writes the catch construct (the catch node and its reserved key).
    expect(codes.filter((c) => c === "OAS-RUNTIME-018")).toHaveLength(1);
  });

  it("a tool list on a node inside the wrapped flow that is not a model step is still reported (015)", () => {
    const doc = loaderShaped();
    const inner = (doc.$referenced_components as Record<string, Node>)[WRAP]!.flow as Node;
    ((inner.$referenced_components as Record<string, Node>).read_site_start as Node).metadata = { cinatra: { tools: ["web_search"] } };
    expect(scanOasForRuntimeInvariantFindings(doc).map((f) => f.code)).toContain("OAS-RUNTIME-015");
  });

  it("a publishes declaration inside a catch node's flow is read, and refused as nested", () => {
    const doc = loaderShaped({ riskClass: "read_only", publishes: true });
    const res = collectPublishingSteps(doc);
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toMatch(/^PUBLISHES_MISPLACED/);
  });
});

describe("cinatra#6415 — OAS-RUNTIME-018: an authored flow never writes the catch construct", () => {
  const flowWith = (refs: Record<string, Node>): Node => ({
    component_type: "Flow",
    id: "authored",
    name: "authored",
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    control_flow_connections: [edge("start", "end")],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [], outputs: [] },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
      ...refs,
    },
  });
  const codes018 = (doc: Node) => scanOasForRuntimeInvariantFindings(doc).filter((f) => f.code === "OAS-RUNTIME-018");

  it.each(["PluginCatchExceptionNode", "CatchExceptionNode"])("a %s is a blocker, also at install", (kind) => {
    const doc = flowWith({ guard: { component_type: kind, id: "guard", name: "guard" } });
    expect(codes018(doc)).toEqual([expect.objectContaining({ severity: "blocker", location: "$.$referenced_components.guard" })]);
    expect(scanOasForInstallFindings(doc, "@cinatra-ai/x").map((f) => f.code)).toContain("OAS-RUNTIME-018");
  });

  it("a key or an id with the reserved prefix is a blocker", () => {
    expect(codes018(flowWith({ cinatra_optional_x: { component_type: "ApiNode", id: "plain", name: "plain" } }))).toHaveLength(1);
    expect(codes018(flowWith({ plain: { component_type: "ApiNode", id: "cinatra_optional_y", name: "plain" } }))).toHaveLength(1);
  });

  it("a flow without either has no finding of this code", () => {
    expect(codes018(flowWith({ plain: { component_type: "ApiNode", id: "plain", name: "plain" } }))).toEqual([]);
  });
});

describe("cinatra#6415 — the loader refuses the same construct", () => {
  it("the loader's prefix and catch kinds are the product's", () => {
    const loader = readFileSync(path.join(__dirname, "../../../../docker/wayflow/agent_loader.py"), "utf8");
    expect(loader).toContain(`OPTIONAL_STEP_ID_PREFIX = "${OPTIONAL_RESERVED_PREFIX}"`);
    expect(loader).toContain(`_CATCH_NODE_KINDS = (${[...CATCH_NODE_KINDS].map((k) => `"${k}"`).join(", ")})`);
  });
});

import { describe, it, expect, vi, afterEach } from "vitest";
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs";

// cinatra#4530: the in-admin CMS content-editor run's cinatra self-MCP pin is
// read from the content-editor agents' declared `cinatra.consumes`, no longer
// from a list kept in core. WHICH runs are pinned is unchanged (the bridge's
// run selection). This file proves:
//   - on the pinned agents (the real generated maps), the declared union is
//     EXACTLY the list core carried before, as a set, and each content-editor
//     agent's own declaration is inside it;
//   - a missing or unreadable declaration fails closed: no tool, never all tools.

// The list packages/mcp-server/src/in-admin-cms-tool-policy.ts carried before
// cinatra#4530 (IN_ADMIN_CMS_MCP_ALLOWED_TOOLS), copied here as the reference.
const FORMER_PINNED_TOOLS = [
  "wordpress_site_tool_call",
  "wordpress_site_tool_write",
  "wordpress_site_tools_list",
  "drupal_node_get",
  "drupal_node_create_draft_revision",
  "drupal_node_update",
  "drupal_node_publish",
];

const sorted = (list: readonly string[] | null) => (list === null ? null : [...list].sort());

async function loadReal() {
  vi.resetModules();
  vi.doUnmock("@/lib/generated/extensions.server");
  const generated = await import("@/lib/generated/extensions.server");
  const widgetStream = await import("@/lib/widget-stream-agents.server");
  const declaredConsumes = await import("@/lib/extension-declared-consumes");
  const policy = await import("../../../packages/mcp-server/src/in-admin-cms-tool-policy");
  return { generated, widgetStream, declaredConsumes, policy };
}

type Declarations = Record<string, { readonly consumes?: unknown }>;

function relayEntry(relayAgentPackage?: string) {
  return {
    load: async () => ({}),
    packageName: "@example/cms-connector",
    factory: "createWidgetChatTool",
    label: "CMS",
    subjectNoun: "page",
    skillCapability: "widget-chat.example",
    ...(relayAgentPackage ? { relayAgentPackage } : {}),
    contextFields: [],
    auth: {},
  };
}

async function loadWith(agents: Record<string, unknown>, declarations: Declarations) {
  vi.resetModules();
  vi.doMock("@/lib/generated/extensions.server", () => ({
    GENERATED_WIDGET_STREAM_AGENTS: agents,
    GENERATED_EXTENSION_CONSUMES_DECLARATIONS: declarations,
  }));
  const widgetStream = await import("@/lib/widget-stream-agents.server");
  const declaredConsumes = await import("@/lib/extension-declared-consumes");
  return { widgetStream, declaredConsumes };
}

afterEach(() => {
  vi.doUnmock("@/lib/generated/extensions.server");
  vi.resetModules();
  vi.restoreAllMocks();
});

// The next block reads the REAL content-editor agents, which are optional
// extensions: with only the required extensions present the generated maps hold
// no such agent and there is nothing to compare (the block after it, on made-up
// agents, still runs there). So it runs in the full tree only.
const onlyTheRequiredExtensions = requiredOnlyTree();

// Before cinatra#4530 the host had no reader of the agents' declared tools:
// red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
describe.skipIf(onlyTheRequiredExtensions)("the content-editor pin on the pinned agents (real generated maps)", () => {
  it("the agents' declared union is exactly the list core carried before", async () => {
    const { widgetStream } = await loadReal();
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools();
    expect(sorted(tools)).toEqual(sorted(FORMER_PINNED_TOOLS));
    expect(new Set(tools).size).toBe(tools.length);
  });

  it("every selected content-editor run resolves to that same set, with and without a served list", async () => {
    const { widgetStream, policy } = await loadReal();
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools();
    expect(sorted(policy.resolveAgentRunCinatraMcpAllowedTools(true, null, tools))).toEqual(
      sorted(FORMER_PINNED_TOOLS),
    );
    const served = [...FORMER_PINNED_TOOLS, "artifact_get", "memory_search"];
    expect(sorted(policy.resolveAgentRunCinatraMcpAllowedTools(true, served, tools))).toEqual(
      sorted(FORMER_PINNED_TOOLS),
    );
    // Any other run stays unrestricted, as before.
    expect(policy.resolveAgentRunCinatraMcpAllowedTools(false, null, tools)).toBeNull();
  });

  it("each pinned content-editor agent's own declaration reads and lies inside the union", async () => {
    const { generated, widgetStream, declaredConsumes } = await loadReal();
    const agents = new Set<string>();
    for (const entry of Object.values(generated.GENERATED_WIDGET_STREAM_AGENTS)) {
      if (entry.relayAgentPackage) agents.add(entry.relayAgentPackage);
    }
    expect(agents.size).toBe(2);
    const union = new Set(await widgetStream.inAdminCmsContentEditorDeclaredTools());
    const covered = new Set<string>();
    for (const agent of agents) {
      const own = await declaredConsumes.declaredPrimitivesOfCompiledInPackages([agent]);
      expect(own, agent).not.toBeNull();
      expect(own!.length, agent).toBeGreaterThan(0);
      for (const tool of own!) {
        expect(union.has(tool), `${agent}: ${tool}`).toBe(true);
        covered.add(tool);
      }
    }
    expect(sorted([...covered])).toEqual(sorted([...union]));
  });
});

describe("the content-editor pin fails closed (no tool, never all tools)", () => {
  it("reads the union of both agents, an optional entry included", async () => {
    const { widgetStream } = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent"), c: relayEntry() },
      {
        "@example/a-agent": { consumes: [{ primitive: "a_read", requirement: "required" }] },
        "@example/b-agent": {
          consumes: [
            { primitive: "b_write", requirement: "required" },
            { primitive: "b_list", requirement: "optional" },
            { primitive: "a_read", requirement: "optional" },
          ],
        },
        "@example/unrelated-agent": { consumes: [{ primitive: "unrelated_tool", requirement: "required" }] },
      },
    );
    expect(sorted(await widgetStream.inAdminCmsContentEditorDeclaredTools())).toEqual([
      "a_read",
      "b_list",
      "b_write",
    ]);
  });

  it("an agent with no generated declaration gives no tool at all", async () => {
    const { widgetStream, declaredConsumes } = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent") },
      { "@example/a-agent": { consumes: [{ primitive: "a_read", requirement: "required" }] } },
    );
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools()).toEqual([]);
    expect(
      await declaredConsumes.declaredPrimitivesOfCompiledInPackages(["@example/a-agent", "@example/b-agent"]),
    ).toBeNull();
  });

  it.each([
    ["a non-array consumes", { consumes: "a_read" }],
    ["a null consumes", { consumes: null }],
    ["a malformed entry", { consumes: [{ primitive: "a_read" }] }],
    ["a duplicate entry", {
      consumes: [
        { primitive: "a_read", requirement: "required" },
        { primitive: "a_read", requirement: "optional" },
      ],
    }],
  ])("an unreadable declaration (%s) gives no tool at all", async (_label, declaration) => {
    const { widgetStream, declaredConsumes } = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent") },
      {
        "@example/a-agent": declaration as { consumes?: unknown },
        "@example/b-agent": { consumes: [{ primitive: "b_write", requirement: "required" }] },
      },
    );
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools()).toEqual([]);
    expect(await declaredConsumes.declaredPrimitivesOfCompiledInPackages(["@example/a-agent"])).toBeNull();
  });

  it("no content-editor agent gives no tool", async () => {
    const { widgetStream } = await loadWith({ c: relayEntry() }, {});
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools()).toEqual([]);
  });

  it("an agent that declares nothing adds nothing, and the others still count", async () => {
    const { widgetStream } = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent") },
      { "@example/a-agent": {}, "@example/b-agent": { consumes: [{ primitive: "b_write", requirement: "required" }] } },
    );
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools()).toEqual(["b_write"]);
  });
});

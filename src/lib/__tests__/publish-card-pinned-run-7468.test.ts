/**
 * cinatra#7468: a run bound to a retained version of the sending extension.
 *
 * The publish card shows a person's correction only where the tool that serves the run states that it sends it. That is
 * read from the registration of the default version. A run whose install pins another version is served that version's
 * own registration, so its card stays at the recorded versions, also when both versions state the same.
 *
 * Real here: the tool's registration through the host context, the retained registration, the host's own capture of its
 * registration pass (`buildHostSelfPrimitiveHandlers`), the lookup for a run (`readRunToolStatements`), the edge
 * resolution, and the checks of the call. Doubles: the install rows, the run row, the run's bound flow and what each
 * item stands at, and the text of a version. The extension and its tool are made up.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createExtensionHostContext } from "@/lib/extension-host-context";
import * as extensionRegistry from "@/lib/extension-mcp-registry";
import { __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import { __resetVersionKeyedServingForTests, beginVersionKeyedRegistration } from "@/lib/extension-version-keyed-serving";

const installs = vi.hoisted(() => ({ rows: new Map<string, unknown>(), dependent: null as string | null }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (original) => ({ ...(await original<object>()),
  readInstalledExtensionById: async (id: string) => installs.rows.get(id) ?? null,
  readInstalledExtensionsByPackageName: async () => [] }));
vi.mock("@cinatra-ai/agents", async (original) => ({ ...(await original<object>()),
  readAgentRunById: async (id: string) => ({ id, orgId: "org-1", templateId: "tpl-1", dependentInstallId: installs.dependent }),
  readAgentTemplateById: async () => null }));
const store = vi.hoisted(() => ({ readRunBoundGraph: vi.fn(), readPublishItemVersions: vi.fn() }));
vi.mock("../../../packages/agents/src/publish-decision-store", async (original) => ({ ...(await original<object>()), ...store }));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: async (asked: object) => ({ ...asked, text: "The corrected text.", truncated: false }) }));

const PACKAGE = "@example-org/mail";
const TOOL = "example_pinned_mail_send";
const [DEFAULT_VERSION, RETAINED_VERSION] = ["2.0.0", "1.0.0"];
const OUTWARD = { subject: { artifactId: "itemId", representationRevisionId: "revisionId" }, bind: { fromRow: {}, revisionText: "body" } };
const FLOW = JSON.stringify({ component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: "send" }], $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    send: { component_type: "ApiNode", id: "send", name: "send", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {},
      metadata: { cinatra: { publishes: true, tools: [TOOL] } } } } });
const DECISION = { orgId: "org-1", runId: "run-1", nodeId: "send", status: "parked", releasedItems: null,
  declaredRows: [{ kind: "artifacts", label: "Emails", input: "items" }],
  surfacedValues: { items: [{ artifactId: "art-1", representationRevisionId: "rev-1" }] } } as never;
const CORRECTED = { "rev-1": "rev-2" };

/** The run's agent is installed with an edge to this version of the sending extension. */
function bindRunTo(version: string, isDefault: boolean): void {
  installs.dependent = "install-agent";
  installs.rows.set("install-agent", { id: "install-agent", packageName: "@example-org/agent", status: "active", organizationId: "org-1",
    ownerLevel: "organization", ownerId: null, isDefault: true, dependencyEdges: [{ packageName: PACKAGE, resolvedInstallId: "install-mail" }] });
  installs.rows.set("install-mail", { id: "install-mail", packageName: PACKAGE, status: "active", organizationId: "org-1",
    ownerLevel: "organization", ownerId: null, isDefault, version, dependencyEdges: [] });
}

// Loaded inside the tests, so on a tree without the module each test fails on the missing module.
// red-first-expect: publish-item-versions
const shown = async () => (await import("../../../packages/agents/src/publish-item-versions")).readShownItemVersions("org-1", DECISION);

beforeEach(() => {
  installs.rows.clear();
  installs.dependent = null;
  store.readRunBoundGraph.mockResolvedValue(FLOW);
  store.readPublishItemVersions.mockResolvedValue(CORRECTED);
  __resetVersionKeyedServingForTests();
  const tool = { name: TOOL, description: TOOL, outward: OUTWARD, handler: async () => ({ sent: true }) };
  const ctx = createExtensionHostContext(PACKAGE, ["mcp"], {}, { installId: "install-default", version: DEFAULT_VERSION, isDefault: true });
  ctx.mcp.registerTool(tool as Parameters<typeof ctx.mcp.registerTool>[0]);
  const sink = beginVersionKeyedRegistration(PACKAGE, RETAINED_VERSION);
  sink.retainMcpTool({ ...tool, packageName: PACKAGE } as never);
  sink.commit();
  __resetHostSelfPrimitiveHandlers();
});
afterEach(() => {
  extensionRegistry.removeExtensionMcpToolsForPackage(PACKAGE);
  __resetVersionKeyedServingForTests();
  __resetHostSelfPrimitiveHandlers();
});

describe("a person's correction and the version of the sending extension (cinatra#7468)", () => {
  it("is shown for a run that no install binds to a version", async () => {
    expect(await shown()).toEqual(CORRECTED);
  }, 60_000);

  it("is shown for a run bound to the default version", async () => {
    bindRunTo(DEFAULT_VERSION, true);
    expect(await shown()).toEqual(CORRECTED);
  }, 60_000);

  it("is not shown for a run bound to a retained version, which states the same", async () => {
    bindRunTo(RETAINED_VERSION, false);
    expect(await shown()).toEqual({});
  }, 60_000);

  it("is not shown for a run bound to a retained version when only that version has the tool", async () => {
    extensionRegistry.removeExtensionMcpToolsForPackage(PACKAGE);
    __resetHostSelfPrimitiveHandlers();
    bindRunTo(RETAINED_VERSION, false);
    expect(await shown()).toEqual({});
  }, 60_000);
});

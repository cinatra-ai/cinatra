/**
 * cinatra#3745 — a flow step calls a connector's declared tool without a model, and the tool reaches the connector
 * instance the run is bound to.
 *
 * Real: the route, the signed step proof, the declaration reader, the MCP boundary, the frame of the call, and the
 * host's governed site tools with their checks of the bound instance and of the person's right to it. Doubles: the run
 * store, the readers of the person's roles, the connector's list of sites, the site itself, and the host's tool map,
 * which holds a made-up connector's registrations. A call that names a site, or none, goes on to the host as it is.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

import { deriveOboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import type { HostConnectorInstanceInvokerService } from "@cinatra-ai/sdk-extensions";

const h = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  template: null as unknown,
  person: vi.fn(),
  claim: null as string | null,
  orgRole: vi.fn(async (): Promise<string | undefined> => "member"),
  wire: [] as Array<{ endpoint: string; name: string }>,
  refused: [] as unknown[],
  frame: undefined as Record<string, unknown> | undefined,
  sites: undefined as undefined | HostConnectorInstanceInvokerService,
}));

vi.mock("server-only", () => ({}));
// The connector is installed for the organization, open to its members.
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "found", access: {
    resourceId: "install-1", owner: { ownerLevel: "organization", ownerId: "org-1", organizationId: "org-1" },
    policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: { mode: "default", scope: "workspace" } } }),
}));
vi.mock("@/lib/connector-instance-tool-policy-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connector-instance-tool-policy-store")>()),
  readInstanceToolPolicy: async (connectorKey: string, instanceId: string) => ({
    connectorKey,
    instanceId,
    mode: "open" as const,
    updatedBy: "test",
    updatedAt: "2026-01-01T00:00:00Z",
  }),
  ensureDefaultOpenPolicy: async () => ({ created: false }),
}));
vi.mock("@/lib/connector-instance-server-store", () => ({
  listEnrolledServers: async () => [
    { serverId: (await import("@/lib/connector-instance-catalog-cache")).CATALOG_DEFAULT_SERVER_ID, exposureMode: "triad-only", restPath: "/mcp" },
  ],
  ensureDefaultServerEnrollment: async () => {},
  readServer: async () => null,
  recordServerExposureMode: async () => {},
  recordServerStatus: async () => {},
  retireServersForInstance: async () => {},
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "viewer-1", role: "user" } }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForSession: async () => undefined,
  resolveOrgRoleForUser: h.orgRole,
}));
vi.mock("@/lib/connector-instance-mcp-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/connector-instance-mcp-transport")>();
  return {
    ...actual,
    callConnectorInstanceMcpTool: async (input: { endpoint: string; name: string; arguments: Record<string, unknown> }) => {
      h.wire.push({ endpoint: input.endpoint, name: input.name });
      if (input.name === actual.TRIAD_DISCOVER_ABILITIES) return { abilities: [{ name: "core/get-site-info" }, { name: "core/delete-page" }] };
      if (input.name === actual.TRIAD_GET_ABILITY_INFO) {
        const deletes = JSON.stringify(input.arguments).includes("core/delete-page");
        return { input_schema: {}, meta: { annotations: { readOnlyHint: !deletes, destructiveHint: deletes } } };
      }
      return { structuredContent: { ok: true } };
    },
    listConnectorInstanceMcpTools: async () => [],
  };
});
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async (_run: unknown, _step: unknown, hold: (release: () => Promise<void>, claim: object) => void) => {
    if (h.claim !== null) hold(async () => undefined, { decisionId: h.claim });
    return true;
  },
  readAgentRunById: async () => h.run,
  readAgentTemplateById: async () => h.template,
  readAgentRunByContextId: async () => h.run,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  RunStepToolPolicyRefusal: class extends Error {},
  verifyRunExecutedSource: async (_run: string, _org: string, proof: object) => proof,
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async () => ({ source: "" }),
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
  assertPassthroughStepTool: () => undefined,
  readReviewedStepArguments: async (i: { sent: unknown }) => i.sent,
  consumeRunActionDecision: async () => ({}),
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: async () => ({ orgId: "org-1" }) }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAgentRunMcpActor: h.person }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => null }));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", platformRole: "member" }),
  resolveRunOwnerMembershipOrgRole: async () => "member",
}));
vi.mock("@/lib/extension-scoped-tools", () => ({ EXTENSION_SCOPED_TOOLS: new Set<string>() }));
vi.mock("@/lib/run-folder-tools", () => ({ RUN_FOLDER_TOOLS: new Set<string>() }));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    return { agent_run_hitl_prompts_list: async () => {
      h.frame = { ...mcpRequestContextStorage.getStore() };
      return { prompts: [] };
    } };
  },
}));
vi.mock("@/lib/mcp-server", () => ({
  buildHostSelfPrimitiveHandlers: async () => {
    const { createSelfPrimitiveRecordingServer } = await import("@/lib/extension-mcp-registry");
    const handlers = new Map() as Parameters<typeof createSelfPrimitiveRecordingServer>[0];
    const server = createSelfPrimitiveRecordingServer(handlers);
    type Site = { instanceId?: string };
    const register = (name: string, config: object, call: (input: Site) => Promise<unknown>) =>
      (server.registerTool as (...a: unknown[]) => unknown)(name, config, async (input: Site) => {
        try {
          return { structuredContent: { answer: await call(input) } };
        } catch (error) {
          const refusal = error as { code?: unknown; reason?: unknown };
          h.refused.push(refusal.reason ?? refusal.code ?? error);
          throw error;
        }
      });
    register("example_site_list", { passthroughStep: "read" }, (input) => h.sites!.listSiteTools(input));
    register("example_site_write", { passthroughStep: "publishing" }, (input) =>
      h.sites!.invokeSiteTool({ toolName: "core/delete-page", args: {}, ...input }));
    return handlers;
  },
}));

const row = (id: string, orgId: string, siteUrl: string) => ({ id, orgId, siteUrl, username: "u", applicationPassword: "p" });
const rows = (): Record<string, ReturnType<typeof row>> => ({
  "site-1": row("site-1", "org-1", "https://one.example"),
  "site-2": row("site-2", "org-1", "https://two.example"),
});
let siteRows = rows();
const siteConnectorClient = {
  listInstances: () => Object.values(siteRows),
  getAPIStatus: () => ({ status: "connected", detail: "" }),
  getAPISettings: () => ({ instances: Object.values(siteRows), loggingEnabled: false }),
  readInstanceById: (id: string) => siteRows[id] ?? null,
  deleteInstance: async () => {},
  validateWordPressInstanceConnection: async () => ({}),
  saveWordPressInstance: async () => ({ id: "site-1", connectionId: "nango-1" }),
  saveWordPressInstanceFromNangoConnection: async () => {},
  persistLocalDevWordPressInstanceUnvalidated: async () => ({ id: "site-1", connectionId: "nango-1" }),
  setWordPressInstanceBlogConnector: () => {},
  saveWordPressLoggingSettings: async () => {},
  getWordPressLoggingSettings: () => ({ enabled: false, directory: "/data/logs/x" }),
  listWordPressInstances: async () => [],
  readLatestPublishedWordPressPost: async () => null,
  webhookSubscriptions: {
    list: async () => [],
    register: async () => ({}),
    remove: async () => {},
  },
};

beforeAll(async () => {
  const { registerCapabilityProvider, resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
  const { getConnectorDescriptorBySlug } = await import("@cinatra-ai/connectors-catalog/descriptors.mjs");
  const { HOST_CONNECTOR_SERVICE_CAPABILITIES } = await import("@cinatra-ai/sdk-extensions/internal");
  registerCapabilityProvider("@cinatra-ai/host:wordpress-mcp", {
    packageName: getConnectorDescriptorBySlug("wordpress-mcp-connector")!.packageId, impl: siteConnectorClient });
  await import("@/lib/register-host-connector-services");
  h.sites = resolveCapabilityProviders(HOST_CONNECTOR_SERVICE_CAPABILITIES.connectorInstanceInvoker)
    .find((p) => p.packageName === "@cinatra-ai/host")!.impl as HostConnectorInstanceInvokerService;
}, 60_000);

const KEY = "step-attest-key-under-test";
const HASHES = ["a", "b", "c"].map((c) => c.repeat(64));
const scopeOfTeam = (team: string) => deriveOboCeilingChain({ ownerLevel: "team", ownerId: team, orgId: "org-1", projectId: null });

async function call(tool: string, input: object = {}) {
  const { POST } = await import("@/app/api/agents/passthrough/route");
  const exp = Math.floor(Date.now() / 1000) + 300;
  const mac = (text: string) => createHmac("sha256", KEY).update(text).digest("hex");
  const proof = ["ctx-1", "step-1", "attempt-1", ...HASHES].join("\n");
  const s2 = mac(`s2\n${proof}\n${exp}`);
  const res = await POST(new Request("http://localhost:3000/api/agents/passthrough", { method: "POST",
    body: JSON.stringify({ tool, input, agent_run_id: "run-1" }),
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-1", "x-cinatra-step-node": "step-1",
      "x-cinatra-step-attestation": `s2:${exp}:${s2}`, "x-cinatra-execution-attempt": "attempt-1",
      "x-cinatra-raw-source": HASHES[0]!, "x-cinatra-executed-source": HASHES[1]!, "x-cinatra-declaration-source": HASHES[2]!,
      ...(h.claim ? { "x-cinatra-publish-decision": h.claim,
        "x-cinatra-publish-decision-attestation": `s3:${exp}:${mac(`s3\n${proof}\n${h.claim}\n${s2}\n${exp}`)}` } : {}) } }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The call fails with this refusal of the host, and nothing was sent to a site. */
async function expectRefused(answer: { status: number }, refusal: string) {
  expect(h.refused).toEqual([refusal]);
  expect(answer.status).toBe(500);
  expect(h.wire).toEqual([]);
}

beforeEach(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  h.run = { id: "run-1", orgId: "org-1", runBy: "user-1", templateId: "tpl-1", packageVersion: null, projectId: null, sourceType: "manual",
    oboCeiling: scopeOfTeam("team-1"), connectorInstanceBinding: { connectorKey: "wordpress", instanceId: "site-1" } };
  h.template = { ownerLevel: "team", ownerId: "team-1" };
  h.person.mockReset().mockResolvedValue({ delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1", platformRole: "member" });
  h.claim = null;
  h.orgRole.mockReset().mockResolvedValue("member");
  h.wire.length = 0;
  h.refused.length = 0;
  h.frame = undefined;
  siteRows = rows();
});

describe("a connector's declared tool, called by a step of a run that is bound to a site", () => {
  it.each([["names no site", {}], ["names the site of the run", { instanceId: "site-1" }]])(
    "reads the site of the run when the call %s", async (_name, input) => {
    const answer = await call("example_site_list", input);
    expect(h.refused).toEqual([]);
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.body)).toContain("core/get-site-info");
    expect(h.person).toHaveBeenCalledWith({ runId: "run-1", runBy: "user-1", orgId: "org-1", sourceType: "manual" });
    expect(h.orgRole).toHaveBeenCalledWith("org-1", "user-1");
  });

  it("changes the site of the run under a released decision", async () => {
    h.claim = "decision-1";
    const answer = await call("example_site_write");
    expect(h.refused).toEqual([]);
    expect(answer.status).toBe(200);
    expect(h.wire.at(-1)).toEqual({ endpoint: expect.stringMatching(/^https:\/\/one\.example\//), name: "mcp-adapter-execute-ability" });
  });

  it("is refused when the call names another site", async () => {
    await expectRefused(await call("example_site_list", { instanceId: "site-2" }), "instance_pin_mismatch");
  });

  it("is refused when the person is no member of the organization any more", async () => {
    h.orgRole.mockResolvedValue(undefined);
    await expectRefused(await call("example_site_list"), "member_without_org_membership");
  });

  it("is refused when the site belongs to another organization", async () => {
    siteRows["site-1"]!.orgId = "org-2";
    await expectRefused(await call("example_site_list"), "instance_org_mismatch");
  });
});

describe("a call that carries no bound site", () => {
  // red-first-pin: a run without a bound site is refused, also when the call names a site
  it("a run without a bound site is refused, also when the call names a site", async () => {
    h.run.connectorInstanceBinding = null;
    await expectRefused(await call("example_site_list", { instanceId: "site-1" }), "connector_key_underivable");
  });

  // red-first-pin: a run whose person has no standing any more is refused
  it("a run whose person has no standing any more is refused", async () => {
    h.person.mockResolvedValue(null);
    await expectRefused(await call("example_site_list"), "connector_key_underivable");
  });

  // red-first-pin: a run whose scope does not hold its agent is refused
  it("a run whose scope does not hold its agent is refused", async () => {
    h.run.oboCeiling = scopeOfTeam("team-2");
    await expectRefused(await call("example_site_list"), "connector_key_underivable");
  });

  // red-first-pin: a tool of the route's own list gets the frame it had
  it("a tool of the route's own list gets the frame it had", async () => {
    expect((await call("agent_run_hitl_prompts_list")).status).toBe(200);
    expect(h.frame).toMatchObject({ runId: "run-1", userId: "user-1", orgId: "org-1" });
    expect(h.frame).not.toHaveProperty("delegatedActor");
  });
});

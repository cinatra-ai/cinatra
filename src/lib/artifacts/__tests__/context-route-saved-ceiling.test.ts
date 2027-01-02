/**
 * The context routes work in the scopes saved with the run (cinatra#8262). They
 * derive none, and a run saved without them is refused.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composeOboCeilingChain, deriveOboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";

vi.mock("server-only", () => ({}));

const readAgentRunById = vi.fn();
const readAgentTemplateById = vi.fn();
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByTokenHash: async () => ({ id: "child-run", orgId: "org-1", runBy: "user-1" }),
  readAgentRunById: (...args: unknown[]) => readAgentRunById(...args),
  readAgentRunByContextId: vi.fn(),
  readAgentTemplateById: (...args: unknown[]) => readAgentTemplateById(...args),
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/does-not-exist",
  resolveDevExtensionSourceRoot: () => "/tmp/does-not-exist-dev-source",
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: () => ({ ok: true }) }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: async () => ({ platformRole: "member" }),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: async () => [{ id: "team-1" }],
  readProjectGrantsForUser: async () => [],
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({ principalId: "user-1", organizationId: "org-1" }),
}));
vi.mock("../context-mcp", () => ({ getInstalledExtensionDescriptors: () => [] }));
vi.mock("../context-resolver", () => ({ resolveContextSlot: () => [] }));

const { deriveContextRouteContext } = await import("../context-route-io");

const PACKAGE = "@example/child-agent";
const KINDS = ["resolve", "finalize"] as const;

function call(kind: (typeof KINDS)[number]) {
  const request = new Request(`http://localhost/api/context-${kind}`, {
    method: "POST",
    headers: { "x-cinatra-run-token": "token" },
  });
  return deriveContextRouteContext(
    request,
    { parentRunId: "child-run", parentPackageName: PACKAGE, slotId: "draftContext" },
    kind,
  );
}

function saveRun(oboCeiling: unknown) {
  readAgentRunById.mockResolvedValue({
    id: "child-run", orgId: "org-1", runBy: "user-1", templateId: "child-agent", projectId: null, oboCeiling,
  });
}

beforeEach(() => {
  readAgentTemplateById.mockResolvedValue({ packageName: PACKAGE, ownerLevel: "team", ownerId: "team-1" });
});

describe("the scopes of a context call", () => {
  it.each(KINDS)("%s: a child run of a team's agent keeps the scopes saved under its parent, a person's agent", async (kind) => {
    const anchor = { orgId: "org-1", projectId: null };
    const parent = deriveOboCeilingChain({ ...anchor, ownerLevel: "user", ownerId: "user-1" })!;
    const child = deriveOboCeilingChain({ ...anchor, ownerLevel: "team", ownerId: "team-1" })!;
    // What the start of a child run saves: the person is a member of the team.
    const saved = composeOboCeilingChain(parent, child, [
      { narrower: { tier: "user", id: "user-1" }, wider: { tier: "team", id: "team-1" } },
    ]);
    if (!saved.ok) throw new Error("the two scopes must compose");
    expect(saved.chain).toContainEqual({ tier: "user", id: "user-1", within: [{ tier: "team", id: "team-1" }] });
    saveRun(saved.chain);

    expect((await call(kind)).actor.oboCeiling).toEqual(saved.chain);
  });

  it.each(KINDS)("%s: a run saved without scopes is refused", async (kind) => {
    saveRun(null);

    await expect(call(kind)).rejects.toMatchObject({ status: 403, code: "run_scope_missing" });
  });
});

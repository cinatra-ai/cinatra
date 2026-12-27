/**
 * Every core tool that core's outward-effect list holds says the same through its
 * markings: it does not only read, and it reaches a system outside Cinatra
 * (cinatra#6471).
 *
 * The names are a fixed list of this file, not a read of core's list, so the test stands
 * when that list is gone. The other names on the list are tools a connector registers;
 * their markings are the connector's (cinatra#6435).
 *
 * The publish and proposal tools get their markings here, so the second case pins all five
 * values of each of them.
 */
// red-first-expect: expected undefined to be false
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { beforeAll, describe, expect, it, vi } from "vitest";

// Only the registrations are read, no handler is called: the sign-in modules and the
// tools of the published agents, which need the instance's own store, are not loaded.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(),
  resolveActorGrantsForUserInOrg: vi.fn(),
}));
vi.mock("../../../packages/agents/src/mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => undefined }));
vi.mock("../../../packages/agents/src/mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => undefined }));

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { registerApprovalsPrimitives } from "@/lib/approvals/approvals-mcp";
import { registerAgentBuilderPrimitives } from "../../../packages/agents/src/mcp/registry";
import { registerPermissionsPrimitives } from "../../../packages/permissions/src/mcp/registry";

type Config = { annotations?: { title?: string; readOnlyHint?: boolean; openWorldHint?: boolean } };

const OUTWARD_CORE_TOOLS = [
  "permissions_members_invite",
  "agent_registry_publish",
  "agent_source_publish",
  "artifact_source_publish",
  "skill_source_publish",
  "agent_creation_request_propose",
  "agent_creation_request_decide",
  "agent_creation_request_retry_publish",
  "agent_run_resume",
  "approvals_decide",
];

const publishes = (title: string, idempotentHint = false) => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint,
  openWorldHint: true,
});

const PUBLISH_AND_PROPOSAL = {
  // The call names the version; a version the registry holds is not published again.
  agent_registry_publish: publishes("Publish an agent to the registry", true),
  // These read the version from the folder on disk, so the same call can publish another one.
  agent_source_publish: publishes("Publish an agent from its source"),
  artifact_source_publish: publishes("Publish an artifact package"),
  skill_source_publish: publishes("Publish a skill package"),
  // A proposal is published to the instance's registry; an approval installs it from there.
  agent_creation_request_propose: publishes("Propose a new agent"),
  agent_creation_request_decide: publishes("Decide an agent proposal"),
  agent_creation_request_retry_publish: publishes("Retry an agent publish"),
};

describe("core's tools that act outward", () => {
  const seen = new Map<string, Config>();
  beforeAll(async () => {
    const server = { registerTool: (name: string, config: Config) => void seen.set(name, config) } as never;
    await registerAgentBuilderPrimitives(server);
    registerPermissionsPrimitives(server);
    registerApprovalsPrimitives(server);
  });

  it("each one is marked as not read-only and as reaching outside", () => {
    const marked = Object.fromEntries(
      OUTWARD_CORE_TOOLS.map((name) => {
        const annotations = seen.get(name)?.annotations;
        return [name, { readOnlyHint: annotations?.readOnlyHint, openWorldHint: annotations?.openWorldHint }];
      }),
    );
    expect(marked).toStrictEqual(
      Object.fromEntries(OUTWARD_CORE_TOOLS.map((name) => [name, { readOnlyHint: false, openWorldHint: true }])),
    );
  });

  it("the publish and proposal tools declare these five values", () => {
    expect(Object.fromEntries(Object.keys(PUBLISH_AND_PROPOSAL).map((name) => [name, seen.get(name)?.annotations]))).toStrictEqual(
      PUBLISH_AND_PROPOSAL,
    );
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const name of Object.keys(PUBLISH_AND_PROPOSAL)) {
      const config = seen.get(name);
      expect(config, name).toBeDefined();
      const { annotations: _markings, ...unmarked } = config as Config;
      // The marking's own answer (`onlyReads`, cinatra#6459) is no part of the chat class.
      const { onlyReads: _reads, ...plan } = planPrimitiveRegistration({ name, config: config as never, order: 0, host });
      const { onlyReads, ...unmarkedPlan } = planPrimitiveRegistration({ name, config: unmarked as never, order: 0, host });
      expect(onlyReads, name).toBe(false);
      expect(plan, name).toStrictEqual(unmarkedPlan);
    }
  });
});

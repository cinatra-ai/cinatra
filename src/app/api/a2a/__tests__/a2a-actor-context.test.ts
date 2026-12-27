/**
 * Who the caller of the A2A route is: the service account of its token, or, on a
 * development instance with A2A_DEV_BYPASS, a loopback worker. Anything else is
 * ACTOR_CONTEXT_UNRESOLVABLE. A run named in the request says nothing about the
 * caller, so its owner is never used.
 */
import { describe, it, expect, vi } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";
import { resolveA2AActorContext } from "../actor-context-resolver";

const svcCtx: ActorContext = {
  principalType: "ServiceAccount",
  principalId: "svc-1",
  organizationId: "org-1",
  authSource: "a2a",
  policyVersion: "v2",
};
describe("resolveA2AActorContext (buildActorContextFromRun contract)", () => {
  it("returns the service-account ActorContext when authResult carries one", async () => {
    const out = await resolveA2AActorContext({
      authResult: { ok: true, subject: "svc-1", actorContext: svcCtx },
      env: {},
      deps: {
        resolveDefaultOrgId: vi.fn(async () => "org-default"),
      },
    });
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(out.actorContext).toBe(svcCtx);
  });

  it("never takes the owner of the run a request names for the caller", async () => {
    for (const params of [{ id: "task-1" }, { message: { taskId: "task-1" } }]) {
      const request = { authResult: { ok: true as const, subject: "dev-bypass" }, body: { params } };
      // The run and its owner are there to be found; the resolver must not ask for them.
      const deps = {
        resolveDefaultOrgId: vi.fn(async () => "org-dev"),
        readAgentRunByTaskId: vi.fn(async () => ({ id: "run-1", runBy: "owner", orgId: "org-dev" })),
        buildActorContextFromRun: vi.fn(async () => ({ ...svcCtx, principalType: "HumanUser" as const, principalId: "owner" })),
      };
      const refused = await resolveA2AActorContext({ ...request, env: {}, deps });
      expect(refused).toMatchObject({ kind: "error", code: "ACTOR_CONTEXT_UNRESOLVABLE" });
      const local = await resolveA2AActorContext({ ...request, env: { A2A_DEV_BYPASS: "true" }, deps });
      expect(local).toMatchObject({ kind: "ok", actorContext: { principalType: "InternalWorker", principalId: "dev-bypass-loopback" } });
    }
  });

  it("returns ACTOR_CONTEXT_UNRESOLVABLE when no actorContext and no runBy can be resolved", async () => {
    const out = await resolveA2AActorContext({
      authResult: { ok: true, subject: "svc-1", actorContext: undefined },
      env: {},
      deps: {
        resolveDefaultOrgId: vi.fn(async () => "org-default"),
      },
    });
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.code).toBe("ACTOR_CONTEXT_UNRESOLVABLE");
  });

  it("dev-bypass uses resolveDefaultOrgId when A2A_DEV_BYPASS=true", async () => {
    const out = await resolveA2AActorContext({
      authResult: { ok: true, subject: "dev-bypass", actorContext: undefined },
      env: { A2A_DEV_BYPASS: "true" },
      deps: {
        resolveDefaultOrgId: vi.fn(async () => "org-dev"),
      },
    });
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") {
      expect(out.actorContext.organizationId).toBe("org-dev");
      expect(out.actorContext.principalType).toBe("InternalWorker");
      expect(out.actorContext.principalId).toBe("dev-bypass-loopback");
    }
  });

  it("dev-bypass returns ACTOR_CONTEXT_UNRESOLVABLE when no default org found", async () => {
    const out = await resolveA2AActorContext({
      authResult: { ok: true, subject: "dev-bypass", actorContext: undefined },
      env: { A2A_DEV_BYPASS: "true" },
      deps: {
        resolveDefaultOrgId: vi.fn(async () => null),
      },
    });
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.code).toBe("ACTOR_CONTEXT_UNRESOLVABLE");
  });
});

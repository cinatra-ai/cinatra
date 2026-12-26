/**
 * The `result_input_passthrough` echo of an objects_save ApiNode carries the
 * id of the saved object in the field the node declares (`result_id_field`).
 *
 * objects_save returns the new id as `objectId`; it has no `id`. The echo read
 * only `result.id` and the declared field, so the declared field was null for
 * every saved object. In the outreach flow that field is `campaignId`, and the
 * send confirmation then drew "No campaign selected yet" for every campaign.
 *
 * The objectId is read only for objects_save, and only after `id` and the
 * declared field. Other tools on the echo keep their reading: a result
 * `{ ok, runId, objectId }` of another tool can name an object that is not the
 * one its node declares, so the declared field is still read from the result
 * itself.
 *
 * Drives the real route; the run store, the bridge auth, the run binding, the
 * actor builder, the membership read, the gate
 * task read and the primitive handlers are test doubles. The objects_save
 * double returns the shape the real handler returns, and the type check below
 * pins that literal to the handler's return type.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-objects-save-echo-id.test.ts
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));

const h = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  objectsSave: vi.fn(),
  otherTool: vi.fn(),
  retiredTool: vi.fn(),
}));
// Hoisted with the mocks below, which name them: an admitted tool that is not
// objects_save and has no input shaper of its own.
const { OTHER } = vi.hoisted(() => ({
  OTHER: "objects_classify",
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: h.readAgentRunById,
  publishCallAllowed: async () => true, // cinatra#4150: no publish decision holds this run
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({
    objects_save: h.objectsSave,
    [OTHER]: h.otherTool,
    // A handler under the retired name, so a call that got through would reach it.
    email_outreach_recipients_update: h.retiredTool,
  }),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/bridge-run-binding", () => ({
  bindBridgeRunId: async () => ({ ok: true, runId: "run-echo" }),
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => undefined),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  resolveLatestWayflowGateTaskId: async () => "task-echo",
}));
vi.mock("@cinatra-ai/llm/actor-context", () => ({
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

// cinatra#3745: every passthrough call first prepares its arguments against the
// run's verified executing source and the step's declared tools (pinned in
// src/app/api/agents/passthrough/__tests__/passthrough-verified-step.test.ts and
// passthrough-refusal-map-3745.test.ts). Here that check admits the call and
// hands the tool its input unchanged. The guarded invocation reads the refusal
// class it throws when the boundary refuses a call; the class is the host's shape.
vi.mock("@/lib/extension-host-context", () => ({
  prepareDeclaredRunToolArguments: async (_tool: string, input: unknown) => input,
  OutwardActionRefusal: class OutwardActionRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "OutwardActionRefusal"; }
  },
}));

import { POST } from "@/app/api/agents/passthrough/route";
import type { createObjectsPrimitiveHandlers } from "@cinatra-ai/objects/mcp-handlers";

// The real objects_save handler's return type. The double below must satisfy
// it, so a double with an `id` key (a shape the handler never returns) or
// without `objectId` fails the typecheck.
type ObjectsSaveResult = Awaited<
  ReturnType<ReturnType<typeof createObjectsPrimitiveHandlers>["objects_save"]>
>;
const SAVED = {
  objectId: "obj-1",
  type: "@cinatra-ai/campaigns:context",
  isNew: true,
} satisfies Partial<ObjectsSaveResult> & Pick<ObjectsSaveResult, "objectId">;

// What another tool can return: the run id and an `objectId` that names an
// object it wrote, with no `id`.
const OTHER_RESULT = {
  ok: true,
  runId: "run-1",
  objectId: "bundle-1",
};
const OTHER_INPUT = { objectId: "bundle-1" };

const RUN = { id: "run-echo", orgId: "org-1", runBy: "user-1", oboCeiling: null };
const PLAIN = { typeHint: "@cinatra-ai/campaigns:context", rawData: { name: "Plain" } };

function echoReq(input: Record<string, unknown>, idField?: string) {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-echo" },
    body: JSON.stringify({
      tool: "objects_save",
      input,
      agent_run_id: RUN.id,
      result_input_passthrough: true,
      ...(idField === undefined ? {} : { result_id_field: idField }),
    }),
  });
}

function toolReq(tool: string, input: Record<string, unknown>, idField?: string) {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": "ctx-echo" },
    body: JSON.stringify({
      tool,
      input,
      agent_run_id: RUN.id,
      result_input_passthrough: true,
      ...(idField === undefined ? {} : { result_id_field: idField }),
    }),
  });
}

beforeEach(() => {
  h.readAgentRunById.mockReset().mockResolvedValue(RUN);
  h.objectsSave.mockReset().mockResolvedValue(SAVED);
  h.otherTool.mockReset().mockResolvedValue(OTHER_RESULT);
  h.retiredTool.mockReset();
});

afterAll(() => {
  for (const m of [
    "server-only",
    "@cinatra-ai/agents",
    "@/lib/primitive-handlers",
    "@/lib/wayflow-bridge-auth",
    "@/lib/authz/bridge-run-binding",
    "@/lib/authz/build-actor-context-from-run",
    "@cinatra-ai/llm/actor-context",
    "@cinatra-ai/a2a",
    "@/lib/extension-host-context",
  ]) {
    vi.doUnmock(m);
  }
  vi.resetModules();
});

describe("the objects_save passthrough echo carries the saved object's id", () => {
  it("sets the declared id field to the objectId that objects_save returns", async () => {
    const res = await POST(echoReq(PLAIN, "campaignId"));
    expect(res.status).toBe(200);
    expect(h.objectsSave).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ name: "Plain", campaignId: "obj-1" });
  });

  it("uses id as the field name when the node declares none", async () => {
    const res = await POST(echoReq(PLAIN));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe("obj-1");
  });

  it("keeps reading id from a result that carries one", async () => {
    h.objectsSave.mockResolvedValueOnce({ id: "id-1" });
    const res = await POST(echoReq(PLAIN, "campaignId"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.campaignId).toBe("id-1");
  });

  it("echoes null when the result carries no id", async () => {
    h.objectsSave.mockResolvedValueOnce({});
    const res = await POST(echoReq(PLAIN, "campaignId"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.campaignId).toBeNull();
  });
});

describe("a tool that no pinned flow calls any more is not admitted (cinatra#4513)", () => {
  it.each(["email_outreach_initial_drafts_update", "email_outreach_recipients_update", "email_test_delivery_run_send", "email_test_delivery_parse_action", "campaign_test_send_plan"])(
    "answers %s with the allowlist refusal",
    async (tool) => {
      const res = await POST(toolReq(tool, {}));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain("is not on the deterministic-passthrough allowlist");
    },
  );
});

describe("a run that started before the recipients write left core (cinatra#4513)", () => {
  it("answers its apply step with a readable refusal of the tool, and runs no handler", async () => {
    // The arguments the old recipient selection flow sent from its apply step.
    const res = await POST(toolReq("email_outreach_recipients_update", { resumePayloadJson: JSON.stringify({ removedRecipients: [] }) }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    // red-first-expect: the refusal is not the allowlist's readable answer
    expect(body.error, "the refusal is not the allowlist's readable answer").toContain('Tool "email_outreach_recipients_update" is not on the deterministic-passthrough allowlist');
    expect(h.retiredTool).not.toHaveBeenCalled();
    expect(h.otherTool).not.toHaveBeenCalled();
    expect(h.objectsSave).not.toHaveBeenCalled();
  });
});

describe("the declared field keeps its precedence over objectId", () => {
  it("reads the declared field of an objects_save result that carries it and objectId", async () => {
    h.objectsSave.mockResolvedValueOnce({ ...SAVED, campaignId: "declared-1" });
    const res = await POST(echoReq(PLAIN, "campaignId"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.campaignId).toBe("declared-1");
  });

  it("echoes the runId of another tool's result for result_id_field runId", async () => {
    const res = await POST(toolReq(OTHER, OTHER_INPUT, "runId"));
    expect(res.status).toBe(200);
    expect(h.otherTool).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.runId).toBe("run-1");
  });

  it("keeps the ok value of another tool's result for result_id_field ok", async () => {
    const res = await POST(toolReq(OTHER, OTHER_INPUT, "ok"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
  });

  it("does not read objectId for a tool other than objects_save", async () => {
    const res = await POST(toolReq(OTHER, OTHER_INPUT));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBeNull();
  });
});

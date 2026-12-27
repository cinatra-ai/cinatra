/**
 * cinatra#6392 — a flow step can use objects_update's version check.
 *
 * objects_update takes an optional whole-number `expectedVersion` and refuses a
 * stale one with OBJECTS_VERSION_CONFLICT (cinatra#6694). A flow's ApiNode
 * renders every leaf of its request data as a string, so the version a step
 * read reaches the passthrough as text. The passthrough's objects_update seam
 * converts the text of a whole number to that number and refuses any other
 * text, and a version conflict comes back to the step as one plain sentence
 * with HTTP 409, never as the primitive's own text.
 *
 * The objects_update handler here is a spy that validates its input with the
 * REAL `objectsUpdateSchema`, so a version the route hands on as text fails
 * exactly as the real handler's parse fails.
 *
 *   npx vitest run src/__tests__/passthrough-objects-update-expected-version-6392.test.ts
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));

import { PrimitiveInvocationError } from "@cinatra-ai/mcp-client";

import { objectsUpdateSchema } from "../../packages/objects/src/mcp/schemas";

const {
  isAuthorizedMock,
  bindBridgeRunIdMock,
  readAgentRunByIdMock,
  buildActorContextFromRunMock,
  collectAllPrimitiveHandlersMock,
  objectsUpdateHandlerMock,
  parsedInputs,
} = vi.hoisted(() => ({
  isAuthorizedMock: vi.fn(() => true),
  bindBridgeRunIdMock: vi.fn(
    async (): Promise<{ ok: true } | { ok: false; status: number; error: string }> => ({
      ok: true,
    }),
  ),
  readAgentRunByIdMock: vi.fn(),
  buildActorContextFromRunMock: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-a",
    platformRole: "member",
  })),
  collectAllPrimitiveHandlersMock: vi.fn(async () => ({})),
  objectsUpdateHandlerMock: vi.fn(),
  parsedInputs: [] as Array<Record<string, unknown>>,
}));

vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: readAgentRunByIdMock,
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: collectAllPrimitiveHandlersMock,
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: isAuthorizedMock,
}));
vi.mock("@/lib/authz/bridge-run-binding", () => ({
  bindBridgeRunId: bindBridgeRunIdMock,
}));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: buildActorContextFromRunMock,
}));
vi.mock("@cinatra-ai/llm/actor-context", () => ({
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

import { POST } from "../app/api/agents/passthrough/route";

const RUN = {
  id: "run-1",
  runBy: "user-1",
  orgId: "org-a",
  templateId: "tpl-1",
  packageVersion: "1.2.3",
};

const NOT_A_WHOLE_NUMBER =
  "objects_update input.expectedVersion must be a whole number or the text of one";
const CONFLICT_SENTENCE =
  "The item changed since this run read it; another run may be working on it. Nothing was written.";

/** A claim patch as a step's tojson leaf renders it. */
const CLAIM_DATA = '{"claimRunId": "run-1", "claimAt": "2026-12-23T08:00:00Z"}';

function post(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function updateBody(input: Record<string, unknown>): Record<string, unknown> {
  return { tool: "objects_update", input, agent_run_id: "run-1" };
}

beforeEach(() => {
  vi.clearAllMocks();
  parsedInputs.length = 0;
  isAuthorizedMock.mockReturnValue(true);
  bindBridgeRunIdMock.mockResolvedValue({ ok: true });
  readAgentRunByIdMock.mockResolvedValue(RUN);
  objectsUpdateHandlerMock.mockImplementation(async (request: { input: unknown }) => {
    const parsed = objectsUpdateSchema.parse(request.input) as Record<string, unknown>;
    parsedInputs.push(parsed);
    return { ok: true, changeSetId: "cs-1" };
  });
  collectAllPrimitiveHandlersMock.mockResolvedValue({ objects_update: objectsUpdateHandlerMock });
});

afterEach(() => {
  vi.clearAllMocks();
});

afterAll(() => {
  vi.doUnmock("@cinatra-ai/agents");
  vi.doUnmock("@/lib/primitive-handlers");
  vi.doUnmock("@/lib/wayflow-bridge-auth");
  vi.doUnmock("@/lib/authz/bridge-run-binding");
  vi.doUnmock("@/lib/authz/build-actor-context-from-run");
  vi.doUnmock("@cinatra-ai/llm/actor-context");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("V1 — the version a step rendered as text", () => {
  it.each([
    ["7", 7],
    ["1", 1],
    ["0042", 42],
  ])("expectedVersion %j reaches the handler as the number %d", async (text, version) => {
    const res = await POST(
      post(updateBody({ objectId: "post-1", expectedVersion: text, data: CLAIM_DATA })),
    );
    expect(res.status).toBe(200);
    expect(objectsUpdateHandlerMock).toHaveBeenCalledTimes(1);
    expect(parsedInputs[0].expectedVersion).toBe(version);
    expect(parsedInputs[0].data).toEqual({ claimRunId: "run-1", claimAt: "2026-12-23T08:00:00Z" });
  });

  it("a number reaches the handler unchanged", async () => {
    const res = await POST(post(updateBody({ objectId: "post-1", expectedVersion: 3, data: CLAIM_DATA })));
    expect(res.status).toBe(200);
    expect(parsedInputs[0].expectedVersion).toBe(3);
  });

  it("a call without expectedVersion reaches the handler without one", async () => {
    const res = await POST(post(updateBody({ objectId: "post-1", data: CLAIM_DATA })));
    expect(res.status).toBe(200);
    expect("expectedVersion" in parsedInputs[0]).toBe(false);
  });
});

describe("V2 — any other text is refused before the handler", () => {
  it.each([
    [""],
    [" 7"],
    ["7 "],
    ["-1"],
    ["+7"],
    ["7.0"],
    ["1e3"],
    ["0x10"],
    ["seven"],
    ["{{ version }}"],
    ["99999999999999999999"],
  ])("expectedVersion %j answers 400 and never reaches the handler", async (text) => {
    const res = await POST(
      post(updateBody({ objectId: "post-1", expectedVersion: text, data: CLAIM_DATA })),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: NOT_A_WHOLE_NUMBER });
    expect(objectsUpdateHandlerMock).not.toHaveBeenCalled();
  });
});

describe("V3 — a version conflict comes back as one plain sentence", () => {
  it("answers 409 with the sentence and the code, never the primitive's text", async () => {
    objectsUpdateHandlerMock.mockImplementation(async () => {
      throw new PrimitiveInvocationError({
        code: "OBJECTS_VERSION_CONFLICT",
        message:
          "version-conflict: the object is no longer at the expected version; nothing was written; re-read it with objects_get and decide again",
        retryable: false,
        details: { reason: "version-conflict", objectId: "post-1", expectedVersion: 7, currentVersion: 8 },
      });
    });
    const res = await POST(
      post(updateBody({ objectId: "post-1", expectedVersion: "7", data: CLAIM_DATA })),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: CONFLICT_SENTENCE, code: "OBJECTS_VERSION_CONFLICT" });
    expect(JSON.stringify(body)).not.toContain("objects_get");
  });

  it("another refusal of the handler keeps its own answer", async () => {
    objectsUpdateHandlerMock.mockImplementation(async () => {
      throw new PrimitiveInvocationError({
        code: "OBJECTS_NOT_FOUND",
        message: "object not found",
        retryable: false,
      });
    });
    const res = await POST(post(updateBody({ objectId: "post-1", data: CLAIM_DATA })));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "object not found" });
  });
});

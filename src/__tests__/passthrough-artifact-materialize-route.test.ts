// red-first-expect: passthrough_step_argument_not_shown
/**
 * Passthrough-route dispatch for the deterministic `artifact_materialize`
 * tool (cinatra#925): allowlist entry, generic-shaper 400 contract, the
 * non-MCP dispatch to `materializeToolArtifact` under the BOUND run's own
 * authority, and the error/response shapes.
 *
 *   npx vitest run src/__tests__/passthrough-artifact-materialize-route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const {
  isAuthorizedMock,
  bindBridgeRunIdMock,
  readAgentRunByIdMock,
  buildActorContextFromRunMock,
  collectAllPrimitiveHandlersMock,
  materializeToolArtifactMock,
  authorizeMock,
  callClaim,
} = vi.hoisted(() => ({
  isAuthorizedMock: vi.fn(() => true),
  bindBridgeRunIdMock: vi.fn(
    async (): Promise<
      { ok: true } | { ok: false; status: number; error: string }
    > => ({ ok: true }),
  ),
  readAgentRunByIdMock: vi.fn(),
  buildActorContextFromRunMock: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-a",
    platformRole: "member",
  })),
  collectAllPrimitiveHandlersMock: vi.fn(async () => ({})),
  materializeToolArtifactMock: vi.fn(),
  authorizeMock: vi.fn(),
  // cinatra#4762: the decision the call check claims for the call, or null when it claims none.
  callClaim: { decisionId: null as string | null },
}));

vi.mock("@cinatra-ai/agents", () => ({
  // cinatra#4150: no publish decision holds this run, unless a test sets the claim the check takes (cinatra#4762).
  publishCallAllowed: async (_run: unknown, _step: unknown, hold: (release: () => Promise<void>, claim: { decisionId: string }) => void) => {
    if (callClaim.decisionId) hold(async () => {}, { decisionId: callClaim.decisionId });
    return true;
  },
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
vi.mock("@/lib/artifacts/run-artifact-materializer", () => ({
  materializeToolArtifact: materializeToolArtifactMock,
  authorizeToolMaterializeWrite: authorizeMock,
}));
// cinatra#4860: a publishing call carries the runtime's signed source-bound pair and publish decision; the run
// store's source check and the run-authority mint those headers reach are test doubles (the rest stays real).
vi.mock("@cinatra-ai/agents/store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verifyRunExecutedSource: async (_runId: string, _orgId: string, proof: unknown) => proof,
}));
vi.mock("@/lib/org-write/run-authority-mint", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mintRunWriteAuthorityForMcp: async () => ({ authority: "run-authority-under-test" }),
}));

import { reviewedStepArguments } from "../../packages/agents/src/run-action-decision-consumption";
import { POST } from "../app/api/agents/passthrough/route";

const EXT = "@cinatra-ai/blog-post-artifact";

const RUN = {
  id: "run-1",
  runBy: "user-1",
  orgId: "org-a",
  templateId: "tpl-1",
  packageVersion: "1.2.3",
};

function post(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

// cinatra#4860: the runtime's source-bound pair (`s2`) and the publish decision of the call's visit (`s3`), signed
// with a test key as the runtime signs them.
const ATTEST_KEY = "step-attest-key-under-test";
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;
function signedPublishingHeaders(decision: string): Record<string, string> {
  const ctx = "ctx-run-1";
  const node = "persist_draft";
  const attempt = "attempt-1";
  const [raw, executed, declaration] = ["b", "c", "d"].map((c) => c.repeat(64));
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const hmac = (material: string) => createHmac("sha256", ATTEST_KEY).update(material).digest("hex");
  const stepSig = hmac(`s2\n${ctx}\n${node}\n${attempt}\n${raw}\n${executed}\n${declaration}\n${expiry}`);
  const decisionSig = hmac(`s3\n${ctx}\n${node}\n${attempt}\n${raw}\n${executed}\n${declaration}\n${decision}\n${stepSig}\n${expiry}`);
  return {
    "x-cinatra-a2a-context-id": ctx,
    "x-cinatra-step-node": node,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${stepSig}`,
    "x-cinatra-raw-source": raw!,
    "x-cinatra-executed-source": executed!,
    "x-cinatra-declaration-source": declaration!,
    "x-cinatra-publish-decision": decision,
    "x-cinatra-publish-decision-attestation": `s3:${expiry}:${decisionSig}`,
  };
}

function materializeBody(
  inputOverrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    tool: "artifact_materialize",
    agent_run_id: "run-1",
    input: {
      extension: EXT,
      content: "# Hello",
      declaredMime: "text/markdown",
      title: "My Draft",
      node_id: "persist_draft",
      ...inputOverrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  callClaim.decisionId = null;
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
  isAuthorizedMock.mockReturnValue(true);
  bindBridgeRunIdMock.mockResolvedValue({ ok: true });
  readAgentRunByIdMock.mockResolvedValue(RUN);
  materializeToolArtifactMock.mockResolvedValue({
    ok: true,
    artifactId: "art-1",
    representationRevisionId: "rep-1",
    deduped: false,
  });
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

describe("POST /api/agents/passthrough — artifact_materialize", () => {
  it("is on the allowlist and dispatches to the materializer core with the run's own authority", async () => {
    const res = await POST(post(materializeBody()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      artifactId: "art-1",
      representationRevisionId: "rep-1",
      deduped: false,
    });
    // Server-side authority: every identity field comes from the BOUND run
    // row — never from the request body.
    expect(materializeToolArtifactMock).toHaveBeenCalledWith({
      runId: "run-1",
      orgId: "org-a",
      templateId: "tpl-1",
      packageVersion: "1.2.3",
      createdBy: "user-1",
      nodeId: "persist_draft",
      extension: EXT,
      title: "My Draft",
      mime: "text/markdown",
      content: "# Hello",
    });
    // Not dispatched through the MCP primitive handlers.
    expect(collectAllPrimitiveHandlersMock).not.toHaveBeenCalled();
  });

  it("shapes via contentJsonField (parse-then-project) before dispatch", async () => {
    const res = await POST(
      post(
        materializeBody({
          content: JSON.stringify({ body: "# Projected" }),
          contentJsonField: "body",
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(materializeToolArtifactMock).toHaveBeenCalledWith(
      expect.objectContaining({ content: "# Projected" }),
    );
  });

  it("returns 400 with the shaper's message on an invalid input", async () => {
    const res = await POST(post(materializeBody({ node_id: "" })));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("input.node_id");
    expect(materializeToolArtifactMock).not.toHaveBeenCalled();
  });

  it("returns 400 with the materializer's error on a fail-closed outcome", async () => {
    materializeToolArtifactMock.mockResolvedValue({
      ok: false,
      error: `extension "${EXT}" is not declared in @test/agent's cinatra.produces ([])`,
    });
    const res = await POST(post(materializeBody()));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("cinatra.produces");
  });

  it("answers 409 with its reason when the create is refused while a publishing call of the run is in flight (cinatra#4762)", async () => {
    materializeToolArtifactMock.mockResolvedValue({
      ok: false,
      reason: "publish_call_in_flight",
      error: "a publishing call of this run is in flight; try again once it has ended",
    });
    const res = await POST(post(materializeBody()));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "publish_call_in_flight" });
  });

  it("still fails closed on a broken run binding BEFORE any materialization", async () => {
    bindBridgeRunIdMock.mockResolvedValue({
      ok: false,
      status: 403,
      error: "run binding mismatch",
    });
    const res = await POST(post(materializeBody()));
    expect(res.status).toBe(403);
    expect(materializeToolArtifactMock).not.toHaveBeenCalled();
  });

  it("supports the generic result_input_passthrough echo with result_id_field", async () => {
    const res = await POST(
      post({
        ...materializeBody(),
        result_input_passthrough: true,
        result_id_field: "artifactId",
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artifactId).toBe("art-1");
    // Echoes the shaped input fields for OAS-declared output parity.
    expect(body.extension).toBe(EXT);
    expect(body.title).toBe("My Draft");
  });
});

describe("POST /api/agents/passthrough — artifact_materialize appends a revision", () => {
  it("asks the write authorization for the BOUND run, so an uploaded agent's installed copy can be checked (cinatra#5559)", async () => {
    authorizeMock.mockResolvedValue({ ok: false, error: "refused here" });
    const res = await POST(
      post(materializeBody({ artifactId: "art-1", baseRepresentationRevisionId: "rep-1", runId: "run-smuggled" })),
    );
    expect(await res.json()).toEqual({ error: "refused here" });
    expect(res.status).toBe(400);
    expect(authorizeMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", orgId: "org-a", templateId: "tpl-1", extension: EXT }),
    );
    expect(materializeToolArtifactMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/passthrough — a released publishing artifact_materialize (cinatra#4762)", () => {
  // What the create writes its produced event under: the claim of the frame the materializer runs in.
  const claimSeen = async () => {
    const { publishCallClaimForRun, buildProducedEventInsertOp } = await import("@/lib/lifecycle/lifecycle-emit");
    let seen: { read: string | null; bound: unknown } | null = null;
    materializeToolArtifactMock.mockImplementation(async () => {
      seen = {
        read: publishCallClaimForRun("run-1"),
        bound: buildProducedEventInsertOp("cinatra", {
          orgId: "org-a", artifactId: "art-1", representationRevisionId: "rep-1", emitter: "createSemanticArtifact",
          originKind: "agent_generated", producerRunId: "run-1", producerAttempt: null,
        }).values[13],
      };
      return { ok: true, artifactId: "art-1", representationRevisionId: "rep-1", deduped: false };
    });
    return () => seen;
  };

  it("creates under the claim its call check took, so the create's event passes that claim's fence", async () => {
    callClaim.decisionId = "decision-1";
    const seen = await claimSeen();
    // cinatra#4860: a publishing call carries the verified decision of the claim it took.
    const res = await POST(post(materializeBody(), signedPublishingHeaders("decision-1")));
    expect(res.status).toBe(200);
    expect(seen()).toEqual({ read: "decision-1", bound: "decision-1" });
  });

  it("never takes a claim from the request: a call the check claimed nothing for writes under none", async () => {
    const seen = await claimSeen();
    const res = await POST(post({ ...materializeBody({ publishCallClaim: "decision-1" }), publishCallClaim: { runId: "run-1", decisionId: "decision-1" } }));
    expect(res.status).toBe(200);
    expect(seen()).toEqual({ read: null, bound: null });
  });
});

describe("POST /api/agents/passthrough — the list form of artifact_materialize (cinatra#5276)", () => {
  const listBody = (items: unknown[]) =>
    materializeBody({
      title: undefined,
      content: JSON.stringify(items),
      memberContentField: "text",
      memberTitleField: "heading",
    });
  const ITEMS = [
    { text: "# One", heading: "First" },
    { text: "# Two", heading: "Second" },
    { text: "# Three", heading: "Third" },
  ];

  it.each([1, 2, 0])("checks the filing output for %i review targets", async (count) => {
    let n = 0;
    materializeToolArtifactMock.mockImplementation(async () => {
      n += 1;
      return { ok: true, artifactId: `art-${n}`, representationRevisionId: `rep-${n}`, deduped: false };
    });
    const body = count === 0 ? materializeBody() : listBody(ITEMS.slice(0, count));
    const res = await POST(post(body));
    expect(res.status).toBe(200);
    const answer = await res.json();
    const outputs = Object.keys(answer);
    if (count === 0) expect(answer).not.toHaveProperty("reviewTargets");
    const output = outputs.find((key) => key === (count === 0 ? "artifactId" : "reviewTargets"));
    expect(output).toBeDefined();
    const targets = count === 0 ? [] : JSON.parse(answer[output!]);
    expect(targets).toHaveLength(count);

    const ref = (id: string) => ({ $component_ref: id });
    const edge = (from: string, key: string, to: string, input: string) => ({
      source_node: ref(from), source_output: key, destination_node: ref(to), destination_input: input,
    });
    const url = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
    const nodes = {
      make: { id: "step-make", component_type: "PluginExtractNode", outputs: [{ title: "draft" }, { title: "text" }] },
      file: { id: "persist_draft", component_type: "ApiNode", url, outputs: [{ title: output }],
        data: { ...body, input: { ...(body.input as object), content: "{{ draft | tojson }}" } } },
      review: { id: "step-review", component_type: "InputMessageNode",
        metadata: { cinatra: { artifactReview: { targetsInput: "items" } } } },
      write: { id: "step-write", component_type: "ApiNode", url, metadata: { cinatra: { publishes: true } },
        data: { tool: "write", input: { text: "{{ text }}" } } },
    };
    const source = JSON.stringify({ component_type: "Flow", nodes: Object.keys(nodes).map(ref),
      $referenced_components: nodes, data_flow_connections: [
        edge("make", "draft", "file", "draft"),
        edge("file", output!, "review", "items"),
        edge("make", "text", "write", "text"),
      ] });
    const sent = { text: ITEMS[0]!.text };
    const publish = () => reviewedStepArguments({ source, stepId: "step-write", toolName: "write", sent,
      declared: [{ kind: "artifacts", input: "items", label: "Items" }],
      surfaced: { ...sent, items: targets }, itemsShown: targets.length > 0, approvedItemShown: targets.length === 1 });
    if (count === 1) expect(publish()).toEqual(sent);
    else expect(publish).toThrow("passthrough_step_argument_not_shown");
  });

  it("files each member through the single filing, in order, and answers the targets for the review", async () => {
    let n = 0;
    materializeToolArtifactMock.mockImplementation(async () => {
      n += 1;
      return { ok: true, artifactId: `art-${n}`, representationRevisionId: `rep-${n}`, deduped: false };
    });
    const res = await POST(post(listBody(ITEMS)));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.parse(body.reviewTargets)).toEqual([
      { artifactId: "art-1", representationRevisionId: "rep-1" },
      { artifactId: "art-2", representationRevisionId: "rep-2" },
      { artifactId: "art-3", representationRevisionId: "rep-3" },
    ]);
    expect(body.artifacts).toHaveLength(3);
    expect(materializeToolArtifactMock.mock.calls.map((c) => c[0])).toEqual(
      ITEMS.map((item, index) => ({
        runId: "run-1",
        orgId: "org-a",
        templateId: "tpl-1",
        packageVersion: "1.2.3",
        createdBy: "user-1",
        nodeId: "persist_draft",
        ledgerOutputId: `persist_draft[${index}]`,
        extension: EXT,
        objectTypeId: undefined,
        title: item.heading,
        mime: "text/markdown",
        content: item.text,
        // cinatra#5559: the readings of an uploaded agent's files the members share.
        installedCopyReads: expect.any(Map),
      })),
    );
  });

  it("answers a refused member with its index and NO targets, so no review opens", async () => {
    materializeToolArtifactMock
      .mockResolvedValueOnce({ ok: true, artifactId: "art-1", representationRevisionId: "rep-1", deduped: false })
      .mockResolvedValueOnce({ ok: false, error: "the type refuses it" });
    const res = await POST(post(listBody(ITEMS)));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ reason: "member_refused", memberIndex: 1 });
    expect(body).not.toHaveProperty("reviewTargets");
    expect(body.error).toContain("member 1 of the list was not filed");
    expect(materializeToolArtifactMock).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty list before any filing", async () => {
    const res = await POST(post(listBody([])));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("empty list");
    expect(materializeToolArtifactMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/passthrough — the list form echoes member fields (cinatra#5278)", () => {
  const echoBody = (items: unknown[]) =>
    materializeBody({
      title: undefined,
      content: JSON.stringify(items),
      memberContentField: "text",
      memberTitleField: "heading",
      memberEchoFields: ["code", "label"],
    });

  it("answers each artifact with its member's fields and leaves reviewTargets as ids only", async () => {
    let n = 0;
    materializeToolArtifactMock.mockImplementation(async () => {
      n += 1;
      return { ok: true, artifactId: `art-${n}`, representationRevisionId: `rep-${n}`, deduped: false };
    });
    const res = await POST(
      post(
        echoBody([
          { text: "# One", heading: "First", code: "c-1", label: "Alpha" },
          { text: "# Two", heading: "Second", code: "c-2", label: "Beta" },
        ]),
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artifacts).toEqual([
      { artifactId: "art-1", representationRevisionId: "rep-1", deduped: false, code: "c-1", label: "Alpha" },
      { artifactId: "art-2", representationRevisionId: "rep-2", deduped: false, code: "c-2", label: "Beta" },
    ]);
    expect(JSON.parse(body.reviewTargets)).toEqual([
      { artifactId: "art-1", representationRevisionId: "rep-1" },
      { artifactId: "art-2", representationRevisionId: "rep-2" },
    ]);
  });

  it("refuses a nested echoed value with its index and field before filing any member", async () => {
    const res = await POST(
      post(
        echoBody([
          { text: "# One", heading: "First", code: "c-1", label: "Alpha" },
          { text: "# Two", heading: "Second", code: "c-2", label: { nested: "Beta" } },
        ]),
      ),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('list member 1: echoed field "label"');
    expect(materializeToolArtifactMock).not.toHaveBeenCalled();
  });
});

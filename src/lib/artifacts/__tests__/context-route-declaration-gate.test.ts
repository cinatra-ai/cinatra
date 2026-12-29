// red-first-pin: rejects a different run id on resolve
// red-first-pin: rejects a different run id on finalize
// red-first-pin: requires a run token
// red-first-pin: refuses a forged v2 signature
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fixture from "../../../../docker/wayflow/tests/fixtures/context_slot_records.json";

vi.mock("server-only", () => ({}));

const MOUNT_ROOT = mkdtempSync(join(tmpdir(), "ctx-decl-gate-"));

const mountRoot = vi.fn(() => MOUNT_ROOT);
const readAgentRunByTokenHash = vi.fn();
const readAgentRunById = vi.fn();
const readAgentRunByContextId = vi.fn();
const readAgentTemplateById = vi.fn();

vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunByTokenHash: (...a: unknown[]) => readAgentRunByTokenHash(...a),
  readAgentRunById: (...a: unknown[]) => readAgentRunById(...a),
  readAgentRunByContextId: (...a: unknown[]) => readAgentRunByContextId(...a),
  readAgentTemplateById: (...a: unknown[]) => readAgentTemplateById(...a),
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: mountRoot,
  // cinatra#2297 — dev-gated second read root; inert (gate closed) here.
  resolveDevExtensionSourceRoot: () => join(MOUNT_ROOT, "__no_dev_source__"),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: () => true,
}));
vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: () => ({ ok: true }),
}));
const resolveAgentRunMcpActor = vi.fn();
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAgentRunMcpActor: (...a: unknown[]) => resolveAgentRunMcpActor(...a),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
}));
vi.mock("@cinatra-ai/mcp-server/obo-ceiling", () => ({
  deriveOboCeilingChain: () => null,
  oboCeilingContains: () => false,
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({ sub: "user-1", organizationId: "org-1" }),
}));
vi.mock("../context-mcp", () => ({ getInstalledExtensionDescriptors: () => [] }));
function candidates(length: number, extension: string) {
  return Array.from({ length }, (_, i) => ({
    artifactId: String(i),
    representationRevisionId: "revision",
    semanticAssertionId: "assertion",
    sourceScope: "user",
    ownerId: "user-1",
    extension,
  }));
}
const resolveContextSlot = vi.fn(() => candidates(5, slot.acceptedArtifactExtensions[0]));
vi.mock("../context-resolver", () => ({ resolveContextSlot }));
vi.mock("../object-content-snapshot", () => ({
  captureSnapshotsForContextSlot: async () => ({ pins: new Map() }),
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({
  readAssignedContextForAgentScope: async () => [],
}));
vi.mock("../run-context-selections-store", () => ({}));
vi.mock("../ensure-artifact-registry", () => ({ ensureArtifactTypesRegistered: vi.fn() }));
const finalizePins = vi.fn((..._args: unknown[]): unknown[] => []);
vi.mock("../context-selection-finalize", () => ({
  finalizeContextSelectionPinsAtomic: finalizePins,
}));

const { POST: resolve } = await import("@/app/api/context-resolve/route");
const { POST: finalize } = await import("@/app/api/context-finalize/route");

const { deriveContextRouteContext } = await import("../context-route-io");
const { computeContextAttestation, computeContextAttestationV2 } = await import("../context-attestation");

const PARENT_PKG = "@cinatra-ai/parent-agent";
const CHILD_PKG = "@cinatra-ai/child-agent";
const SLOT = "ideaContext";
const NODE = `ctx-${SLOT}-resolve_context`;
const CTX_ID = "ctx-run-1";
const KEY = "attest-key-under-test";

const slot = {
  slotId: SLOT,
  acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
  selectionMode: "interactive",
  resolutionMode: "accumulate",
  maxItems: 3,
};

/** Slim composed parent: the inlined child def DECLARES the slot (no subflow
 *  bytes anywhere); the referencing FlowNode names the child package. */
function slimParentOasFile(): string {
  return JSON.stringify({
    component_type: "Flow",
    id: "parent-root",
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "child_flow" }],
    metadata: { cinatra: { packageName: PARENT_PKG, contextSlots: [{ ...slot, maxItems: 2 }] } },
    $referenced_components: {
      start: { component_type: "StartNode", id: "start" },
      "child-agent-subflow": {
        component_type: "Flow",
        id: "child-agent-subflow",
        start_node: { $component_ref: "child__start" },
        nodes: [],
        metadata: {
          cinatra: {
            contextSlots: [slot],
          },
        },
        $referenced_components: {
          child__start: { component_type: "StartNode", id: "child__start" },
        },
      },
      child_flow: {
        component_type: "FlowNode",
        id: "child_flow",
        subflow: { $component_ref: "child-agent-subflow" },
        metadata: { cinatra: { packageName: CHILD_PKG } },
      },
    },
  });
}

beforeAll(() => {
  const dir = join(MOUNT_ROOT, "cinatra-ai", "parent-agent", "cinatra");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "oas.json"), slimParentOasFile());
  const child = join(MOUNT_ROOT, "cinatra-ai", "child-agent", "cinatra");
  mkdirSync(child, { recursive: true });
  writeFileSync(join(child, "oas.json"), JSON.stringify({
    metadata: { cinatra: { contextSlots: [{ ...slot, maxItems: 9 }] } },
  }));
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_ACCEPT_V1", "1");
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(MOUNT_ROOT, { recursive: true, force: true });
});

function attestedHeaders(extra: Record<string, string> = {}, node = NODE): Record<string, string> {
  const exp = Math.floor(Date.now() / 1000) + 60;
  return {
    "x-cinatra-a2a-context-id": CTX_ID,
    "x-cinatra-context-node": node,
    "x-cinatra-context-attestation": `v2:${exp}:${computeContextAttestationV2(
      KEY,
      CTX_ID,
      node,
      exp,
    )}`,
    ...extra,
  };
}

function req(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/context-resolve", {
    method: "POST",
    headers,
  });
}

function composedBody() {
  return { parentRunId: "run-1", parentPackageName: CHILD_PKG, slotId: SLOT };
}

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  projectId: null,
  oboCeiling: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mountRoot.mockReturnValue(MOUNT_ROOT);
  readAgentRunByTokenHash.mockResolvedValue(RUN);
  readAgentTemplateById.mockResolvedValue({
    packageName: PARENT_PKG,
    ownerLevel: null,
    ownerId: null,
  });
  resolveAgentRunMcpActor.mockResolvedValue({ platformRole: "member" });
  readAgentRunByContextId.mockResolvedValue(RUN);
  readAgentRunById.mockResolvedValue(RUN);
});

function encodedRecord(slots: typeof slot[]) {
  return Buffer.from(JSON.stringify({
    packageName: CHILD_PKG, slotId: SLOT, slots,
  })).toString("base64url");
}

function signedRequest(
  kind: "resolve" | "finalize",
  parentRunId: string,
  allocationToken?: string,
  slots = [slot],
) {
  const node = kind === "resolve" ? NODE : `ctx-${SLOT}-finalize_interactive`;
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const encoded = encodedRecord(slots);
  const sig = createHmac("sha256", KEY)
    .update(`v3\n${CTX_ID}\n${node}\n${expiry}\n${encoded}`)
    .digest("hex");
  return new Request(`http://localhost/api/context-${kind}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cinatra-run-token": "raw-token",
      "x-cinatra-a2a-context-id": CTX_ID,
      "x-cinatra-context-node": node,
      "x-cinatra-context-attestation": `v3:${expiry}:${sig}`,
    },
    body: JSON.stringify({
      ...composedBody(), parentRunId, allocationToken, contextRecord: encoded,
      selectionMode: slot.selectionMode,
      userResponse: JSON.stringify({ slotId: SLOT, resolutionMode: slot.resolutionMode, selectedRefs: [] }),
    }),
  });
}

describe("embedded context slots", () => {
  it.each(["resolve", "finalize"] as const)("checks proof, record and package on %s", async kind => {
    const packages = { own: PARENT_PKG, child: CHILD_PKG, unknown: "@cinatra-ai/other-agent" };
    const altered = encodedRecord([{ ...slot, maxItems: 4 }]);
    const ok = [200, "ok"];
    const missing = [403, "attestation_missing"];
    const unrecognized = [403, "attestation_node_unrecognized"];
    const mismatch = [403, "package_mismatch"];
    const invalid = [403, "attestation_invalid"];
    const allMissing = { own: missing, child: missing, unknown: missing };
    const ownRun = {
      "none / missing": { own: ok, child: missing, unknown: missing },
      "none / present": allMissing,
      "none / altered": allMissing,
      "v1 / missing": { own: ok, child: unrecognized, unknown: unrecognized },
      "v1 / present": allMissing,
      "v1 / altered": allMissing,
      "v2 / missing": { own: ok, child: unrecognized, unknown: unrecognized },
      "v2 / present": allMissing,
      "v2 / altered": allMissing,
      "v3 / missing": allMissing,
      "v3 / present": { own: mismatch, child: ok, unknown: mismatch },
      "v3 / altered": { own: invalid, child: invalid, unknown: invalid },
      "v3 unreadable / missing": allMissing,
      "v3 unreadable / present": allMissing,
      "v3 unreadable / altered": allMissing,
    };
    const results: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    const unexpectedReads: string[] = [];

    for (const [label, row] of Object.entries(ownRun)) {
      const [proof, record] = label.split(" / ");
      for (const parentRunId of [RUN.id, "", "run-2"]) {
        for (const owner of ["own", "child", "unknown"] as const) {
          const parentPackageName = packages[owner];
          const key = `${label} / ${parentRunId || "empty"} / ${owner}`;
          const embedded = proof.startsWith("v3");
          const outcome = parentRunId === "run-2" ? [403, "run_mismatch"]
            : !parentRunId && !embedded ? [400, "invalid_body"]
            : row[owner];
          expected[key] = outcome;
          const send = async (step: typeof kind, allocationToken?: string) => {
            const signed = signedRequest(step, parentRunId, allocationToken);
            const { headers } = signed;
            const node = headers.get("x-cinatra-context-node")!;
            const header = "x-cinatra-context-attestation";
            if (proof === "none") headers.delete(header);
            if (proof === "v1") headers.set(header, `v1:${computeContextAttestation(KEY, CTX_ID, node)}`);
            if (proof === "v2") headers.set(header, attestedHeaders({}, node)[header]);
            if (proof === "v3 unreadable") headers.set(header, "v3:x");
            const data = await signed.json();
            if (record === "missing") delete data.contextRecord;
            if (record === "altered") data.contextRecord = altered;
            const body = JSON.stringify({ ...data, parentPackageName });
            const post = step === "resolve" ? resolve : finalize;
            return post(new Request(signed.url, { method: "POST", headers, body }));
          };

          mountRoot.mockClear();
          let token: string | undefined;
          if (kind === "finalize" && outcome[0] === 200) {
            const resolved = await send("resolve");
            token = (await resolved.json()).allocationToken;
          }
          const response = await send(kind, token);
          results[key] = [response.status, (await response.json()).error ?? "ok"];
          if ((embedded || record !== "missing" || parentRunId !== RUN.id) && mountRoot.mock.calls.length) {
            unexpectedReads.push(key);
          }
        }
      }
    }
    expect({ results, unexpectedReads }).toEqual({ results: expected, unexpectedReads: [] });
  });

  it("verifies the loader's first embedded call and requires its record", async () => {
    const row = fixture.rows.find(row => row.name === "two embedded slots");
    if (!row || !("firstCall" in row) || !row.firstCall) throw new Error("Missing firstCall");
    const { path, headers, body } = row.firstCall;
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixture.expiry * 1000);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", fixture.key);
    // Sent as the loader sent it: nothing is added here.
    const send = (data: unknown, sent: Record<string, string> = headers) =>
      resolve(new Request(new URL(path, "http://localhost"), {
        method: "POST",
        headers: sent,
        body: JSON.stringify(data),
      }));
    // Only the credential the task was given finds the run.
    const hash = createHash("sha256").update("made-up-run-token").digest("hex");
    readAgentRunByTokenHash.mockImplementation(async found => (found === hash ? RUN : null));
    try {
      expect((await send(body)).status).toBe(200);
      const { "x-cinatra-run-token": _credential, ...without } = headers;
      const refused = await send(body, without);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "run_token_absent" });
      const missing = await send({ ...body, contextRecord: undefined });
      expect(missing.status).toBe(403);
      expect(await missing.json()).toMatchObject({ error: "attestation_missing" });
    } finally {
      clock.mockRestore();
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    }
  });

  it("allocates different items to two steps of an embedded agent whose third slot is supplied", async () => {
    const row = fixture.rows.find(row => row.name === "parent supplies one of three")!;
    const refs = row.flow.$referenced_components;
    if (!("leaf" in refs) || !refs.leaf) throw new Error("Missing embedded agent");
    const dir = join(MOUNT_ROOT, "example-org", "leaf", "cinatra");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "oas.json"), JSON.stringify(refs.leaf));
    const slots = refs.leaf.metadata.cinatra.contextSlots;
    expect(slots.map(s => s.slotId)).toEqual(["a", "b", "c"]);
    resolveContextSlot.mockReturnValue(candidates(2, slots[0].acceptedArtifactExtensions[0]));
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixture.expiry * 1000);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", fixture.key);

    const send = (slotId: string, answer?: { allocationToken: string; plannedRefs: unknown[] }) => {
      const kind = answer ? "finalize" : "resolve";
      const node = `ctx-${slotId}-${answer ? "finalize_interactive" : "resolve_context"}`;
      const step = row.steps.find(s => s.nodeId === node)!;
      const route = answer ? finalize : resolve;
      return route(new Request(`http://localhost/api/context-${kind}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cinatra-run-token": "raw-token",
          "x-cinatra-a2a-context-id": fixture.contextId,
          "x-cinatra-context-node": node,
          "x-cinatra-context-attestation": step.attestation,
        },
        body: JSON.stringify({
          parentRunId: "", parentPackageName: step.record!.packageName, slotId,
          contextRecord: step.encoded,
          allocationToken: answer?.allocationToken,
          selectionMode: "interactive",
          userResponse: JSON.stringify({ slotId, resolutionMode: "accumulate", selectedRefs: answer?.plannedRefs }),
        }),
      }));
    };
    try {
      const answers: Array<{ slotId: string; answer: { allocationToken: string; plannedRefs: unknown[] } }> = [];
      for (const [slotId, artifactId] of [["b", "0"], ["c", "1"]]) {
        const response = await send(slotId);
        expect(response.status).toBe(200);
        const answer = await response.json();
        expect(answer.plannedRefs).toEqual([expect.objectContaining({ artifactId })]);
        answers.push({ slotId, answer });
      }
      finalizePins.mockImplementation(rows => (rows as unknown[]).map(() => ({ selectionWritten: true })));
      for (const { slotId, answer } of answers) {
        const response = await send(slotId, answer);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ wrote: true });
      }
      // What each step hands to the store: one row each, for two different items.
      const stored = (slotId: string, artifactId: string) => [
        [expect.objectContaining({
          selection: expect.objectContaining({ parentRunId: RUN.id, slotId, artifactId }),
        })],
        expect.objectContaining({ parentRunId: RUN.id, slotId }),
      ];
      expect(finalizePins.mock.calls).toEqual([stored("b", "0"), stored("c", "1")]);
    } finally {
      finalizePins.mockImplementation(() => []);
      resolveContextSlot.mockImplementation(() => candidates(5, slot.acceptedArtifactExtensions[0]));
      clock.mockRestore();
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
    }
  });

  it.each(["resolve", "finalize"] as const)("rejects a numeric contextRecord on %s", async kind => {
    const signed = signedRequest(kind, RUN.id, "token");
    const body = { ...await signed.json(), contextRecord: 42 };
    const route = kind === "resolve" ? resolve : finalize;
    const response = await route(new Request(signed.url, {
      method: "POST", headers: signed.headers, body: JSON.stringify(body),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_body" });
  });

  it("a call of an embedded agent's step binds the declaring package and its signed slots on both routes", async () => {
    mountRoot.mockImplementation(() => { throw new Error("unexpected installed flow read"); });
    const signed = signedRequest("resolve", "");
    const bound = await deriveContextRouteContext(signed, await signed.json(), "resolve");
    expect([bound.trustedPackageName, bound.trustedSlotPackageName]).toEqual([PARENT_PKG, CHILD_PKG]);
    const response = await resolve(signedRequest("resolve", ""));
    expect(response.status).toBe(200);
    const { slotMeta, plannedRefs, allocationToken } = await response.json();
    expect(slotMeta.maxItems).toBe(3);
    expect(plannedRefs).toHaveLength(3);
    const result = await finalize(signedRequest("finalize", "", allocationToken));
    expect(result.status).toBe(200);
    expect(finalizePins).toHaveBeenCalledWith([], expect.objectContaining({ parentRunId: RUN.id }));
    expect(mountRoot).not.toHaveBeenCalled();
  });

  it("resolves and finalizes a signed record of 100 slots over HTTP", async () => {
    const slots = Array.from({ length: 100 }, (_, i) =>
      i === 0 ? slot : { ...slot, slotId: `sibling${i}`, maxItems: 7 },
    );
    const server = createServer(async (incoming, outgoing) => {
      try {
        const request = new Request(`http://${incoming.headers.host}${incoming.url}`, {
          method: incoming.method,
          headers: incoming.headers as HeadersInit,
          body: await text(incoming),
        });
        const post = incoming.url === "/api/context-resolve" ? resolve : finalize;
        const response = await post(request);
        const body = await response.text();
        outgoing.writeHead(response.status).end(body);
      } catch {
        outgoing.writeHead(500).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing TCP address");
      const send = async (kind: "resolve" | "finalize", token?: string) => {
        const signed = signedRequest(kind, "", token, slots);
        const body = await signed.text();
        expect(JSON.parse(body).contextRecord.length).toBeGreaterThan(16 * 1024);
        return fetch(`http://127.0.0.1:${address.port}/api/context-${kind}`, {
          method: "POST", headers: signed.headers, body,
        });
      };
      const response = await send("resolve");
      expect(response.status).toBe(200);
      const { slotMeta, allocationToken } = await response.json();
      expect(slotMeta.maxItems).toBe(slot.maxItems);
      expect((await send("finalize", allocationToken)).status).toBe(200);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it.each(["resolve", "finalize"] as const)("rejects a different run id on %s", async kind => {
    const post = kind === "resolve" ? resolve : finalize;
    const result = await post(signedRequest(kind, "other"));
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: "run_mismatch" });
  });

  it.each(["resolve", "finalize"] as const)("accepts an empty run id only from the step a signed record names, on %s", async kind => {
    const post = kind === "resolve" ? resolve : finalize;
    const send = async (change: (headers: Headers) => void) => {
      const signed = signedRequest(kind, "");
      change(signed.headers);
      const response = await post(signed);
      return [response.status, (await response.json()).error];
    };
    // No run token.
    expect(await send(h => h.delete("x-cinatra-run-token"))).toEqual([403, "run_token_absent"]);
    // The token of another run beside this run's step.
    const other = { ...RUN, id: "run-2" };
    readAgentRunByTokenHash.mockResolvedValue(other);
    readAgentRunById.mockResolvedValue(other);
    expect(await send(() => {})).toEqual([403, "run_mismatch"]);
    readAgentRunByTokenHash.mockResolvedValue(RUN);
    readAgentRunById.mockResolvedValue(RUN);
    // The record of another step.
    expect(await send(h => h.set("x-cinatra-context-node", `ctx-other-${kind}_context`))).toEqual([403, "attestation_invalid"]);
  });

  it("requires a run token", async () => {
    await expect(deriveContextRouteContext(req(attestedHeaders()), composedBody(), "resolve"))
      .rejects.toMatchObject({ status: 403, code: "run_token_absent" });
  });

  it("refuses a forged v2 signature", async () => {
    await expect(deriveContextRouteContext(req(attestedHeaders({
      "x-cinatra-run-token": "raw-token",
      "x-cinatra-context-attestation": `v2:9999999999:${"0".repeat(64)}`,
    })), composedBody(), "resolve")).rejects.toMatchObject({ status: 403, code: "attestation_invalid" });
  });

  it("never falls back to the run package for an empty contextRecord", async () => {
    await expect(deriveContextRouteContext(req(attestedHeaders({
      "x-cinatra-run-token": "raw-token",
    })), { ...composedBody(), parentPackageName: PARENT_PKG, contextRecord: "" }, "resolve"))
      .rejects.toMatchObject({ status: 403, code: "attestation_missing" });
  });
});

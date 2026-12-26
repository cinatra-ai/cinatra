// cinatra#1194 — route-level proof that the declaration re-anchor is gated on
// the RUN-TOKEN path (servedBy === "run_token"), not merely available as a
// pure-walker option: the SAME slim installed OAS + valid attestation
// succeeds when the run is token-resolved and fails closed (403,
// attestation_node_unrecognized) when the run was resolved via the legacy
// context-id header. The parent OAS is a REAL file under a temp runtime
// mount root (readInstalledOas runs for real).
import ownerCases from "../../../../docker/wayflow/tests/fixtures/context_owner_parity.json";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("server-only", () => ({}));

const MOUNT_ROOT = mkdtempSync(join(tmpdir(), "ctx-decl-gate-"));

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
  resolveAgentRuntimeMountDir: () => MOUNT_ROOT,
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
vi.mock("../context-resolver", () => ({ resolveContextSlot: () => [] }));

const { deriveContextRouteContext, loadTrustedSlot } = await import("../context-route-io");
const { ContextRouteError, findBoundChildPackageForSlot } = await import("../context-route-support");
const { computeContextAttestationV2, resolveContextNodeProvenance } = await import("../context-attestation");

const PARENT_PKG = "@cinatra-ai/parent-agent";
const CHILD_PKG = "@cinatra-ai/child-agent";
const ACCEPTED = ["@cinatra-ai/brand-voice-artifact"];
const SLOT = "ideaContext";
const NODE = `ctx-${SLOT}-resolve_context`;
const CTX_ID = "ctx-run-1";
const KEY = "attest-key-under-test";

/** Slim composed parent: the inlined child def DECLARES the slot (no subflow
 *  bytes anywhere); the referencing FlowNode names the child package. */
function slimParentOasFile(): string {
  return JSON.stringify({
    component_type: "Flow",
    id: "parent-root",
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "child_flow" }],
    metadata: { cinatra: { packageName: PARENT_PKG } },
    $referenced_components: {
      start: { component_type: "StartNode", id: "start" },
      "child-agent-subflow": {
        component_type: "Flow",
        id: "child-agent-subflow",
        start_node: { $component_ref: "child__start" },
        nodes: [],
        metadata: {
          cinatra: {
            contextSlots: [
              {
                slotId: SLOT,
                acceptedArtifactExtensions: ACCEPTED,
                selectionMode: "interactive",
                resolutionMode: "accumulate",
                maxItems: 3,
              },
            ],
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
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(MOUNT_ROOT, { recursive: true, force: true });
});

function attestedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const exp = Math.floor(Date.now() / 1000) + 60;
  return {
    "x-cinatra-a2a-context-id": CTX_ID,
    "x-cinatra-context-node": NODE,
    "x-cinatra-context-attestation": `v2:${exp}:${computeContextAttestationV2(
      KEY,
      CTX_ID,
      NODE,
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
  readAgentTemplateById.mockResolvedValue({
    packageName: PARENT_PKG,
    ownerLevel: null,
    ownerId: null,
  });
  resolveAgentRunMcpActor.mockResolvedValue({ platformRole: "member" });
  readAgentRunByContextId.mockResolvedValue(RUN);
  readAgentRunById.mockResolvedValue(RUN);
});

// red-first-expect: no contextSlot 'ideaContext' on parent package
describe("trusted slots in a composed run", () => {
  // red-first-pin: declaration binding still needs a unique owner and an opt-in
  it("declaration binding still needs a unique owner and an opt-in", () => {
    const parent = JSON.parse(slimParentOasFile());
    const refs = parent.$referenced_components;
    const allow = { allowDeclarationBinding: true };
    expect(findBoundChildPackageForSlot(parent, SLOT)).toBeNull();
    expect(findBoundChildPackageForSlot(parent, SLOT, allow)).toBe(CHILD_PKG);
    const slots = refs["child-agent-subflow"].metadata.cinatra.contextSlots;
    slots.push(slots[0]);
    expect(findBoundChildPackageForSlot(parent, SLOT, allow)).toBeNull();
    slots.pop();
    refs.other = {
      ...refs.child_flow,
      metadata: { cinatra: { packageName: "@example-org/other" } },
    };
    expect(findBoundChildPackageForSlot(parent, SLOT, allow)).toBeNull();
  });

  it("serves the expected slots in the loader table", async () => {
    for (const { name, flow, runPackageName, expected } of ownerCases) {
      const dir = join(MOUNT_ROOT, runPackageName.slice(1), "cinatra");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "oas.json"), JSON.stringify(flow));
      const ids = new Set<string>();
      function collect(value: unknown) {
        if (!value || typeof value !== "object") return;
        if ("contextSlots" in value && Array.isArray(value.contextSlots)) {
          for (const slot of value.contextSlots) ids.add(slot.slotId);
        }
        for (const child of Object.values(value)) collect(child);
      }
      collect(flow);
      const served: { slotId: string; packageName: string }[] = [];
      for (const slotId of ids) {
        const owner = findBoundChildPackageForSlot(flow, slotId, { allowDeclarationBinding: true });
        const packageName = owner ?? runPackageName;
        if (owner) {
          for (const suffix of ["resolve_context", "finalize_interactive", "finalize_autonomous"]) {
            expect(resolveContextNodeProvenance(flow, `ctx-${slotId}-${suffix}`, {
              allowDeclarationAnchor: true,
            })?.slotId, name).toBe(slotId);
          }
        }
        try {
          const slot = await loadTrustedSlot(runPackageName, slotId, packageName);
          served.push({ slotId: slot.slotId, packageName });
        } catch (error) {
          expect(error, name).toMatchObject({ status: 404, code: "slot_missing" });
        }
      }
      expect(served, name).toEqual(expected.server);
      if (expected.runId.length) {
        expect(expected.runId, name).toEqual(expected.loader.asks.map((s) => s.slotId));
      }
    }
  });

  it("reads the embedded slot with only the parent installed", async () => {
    expect(await loadTrustedSlot(PARENT_PKG, SLOT, CHILD_PKG)).toMatchObject({
      slotId: SLOT, maxItems: 3,
    });
  });

  // red-first-pin: does not serve a slot supplied by the parent
  it("does not serve a slot supplied by the parent", async () => {
    const { flow, runPackageName } = ownerCases.find((row) =>
      row.name === "parent supplies one of two child slots",
    )!;
    const dir = join(MOUNT_ROOT, "example-org", "root", "cinatra");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "oas.json"), JSON.stringify(flow));
    await expect(loadTrustedSlot(runPackageName, "brief", "@example-org/child"))
      .rejects.toMatchObject({ status: 404, code: "slot_missing" });
  });

  it("keeps the embedded bounds when a different child is installed", async () => {
    const dir = join(MOUNT_ROOT, CHILD_PKG.slice(1), "cinatra");
    const child = JSON.parse(slimParentOasFile()).$referenced_components["child-agent-subflow"];
    child.metadata.cinatra.contextSlots[0].maxItems = 9;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "oas.json"), JSON.stringify(child));
    try {
      expect((await loadTrustedSlot(CHILD_PKG, SLOT)).maxItems).toBe(9);
      expect((await loadTrustedSlot(PARENT_PKG, SLOT, CHILD_PKG)).maxItems).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an author-placed step keeps the installed child slot", async () => {
    const parent = JSON.parse(slimParentOasFile());
    const child = parent.$referenced_components["child-agent-subflow"];
    child.$referenced_components.step = {
      component_type: "FlowNode",
      id: "step",
      subflow: { $component_ref: "context" },
      metadata: { cinatra: { purpose: `author-placed-context-resolution-for-${SLOT}` } },
    };
    for (const allowDeclarationBinding of [false, true]) {
      expect(findBoundChildPackageForSlot(parent, SLOT, { allowDeclarationBinding })).toBe(CHILD_PKG);
    }
    const dir = join(MOUNT_ROOT, "example-org", "marked", "cinatra");
    const installed = join(MOUNT_ROOT, CHILD_PKG.slice(1), "cinatra");
    mkdirSync(dir, { recursive: true });
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(dir, "oas.json"), JSON.stringify(parent));
    child.metadata.cinatra.contextSlots[0].maxItems = 8;
    writeFileSync(join(installed, "oas.json"), JSON.stringify(child));
    try {
      expect((await loadTrustedSlot("@example-org/marked", SLOT, CHILD_PKG)).maxItems).toBe(8);
    } finally {
      rmSync(installed, { recursive: true, force: true });
    }
  });

  it("ignores declarations, flow and bounds in the request", async () => {
    readAgentRunByTokenHash.mockResolvedValue(RUN);
    const contextSlots = [{
      slotId: SLOT, acceptedArtifactExtensions: ["@example-org/other-artifact"],
      selectionMode: "autonomous", resolutionMode: "override", maxItems: 99,
    }];
    const body = {
      ...composedBody(), contextSlots, minItems: 10, maxItems: 99,
      flow: { metadata: { cinatra: { contextSlots } } },
    };
    const ctx = await deriveContextRouteContext(
      req(attestedHeaders({ "x-cinatra-run-token": "raw-token" })), body, "resolve",
    );
    expect(ctx.trustedPackageName).toBe(PARENT_PKG);
    expect(ctx.trustedSlotPackageName).toBe(CHILD_PKG);
    expect(await loadTrustedSlot(ctx.trustedPackageName, body.slotId, ctx.trustedSlotPackageName))
      .toEqual({
        slotId: SLOT, acceptedArtifactExtensions: ACCEPTED,
        selectionMode: "interactive", resolutionMode: "accumulate", maxItems: 3,
      });
  });
});

describe("declaration re-anchor is gated on the run-token path (route level)", () => {
  it("token-served composed call anchors via declaration and binds the child package", async () => {
    readAgentRunByTokenHash.mockResolvedValue({
      id: "run-1",
      orgId: "org-1",
      runBy: "user-1",
    });
    const res = await deriveContextRouteContext(
      req(attestedHeaders({ "x-cinatra-run-token": "raw-token" })),
      composedBody(),
      "resolve",
    );
    expect(res.trustedPackageName).toBe(PARENT_PKG);
    expect(res.trustedSlotPackageName).toBe(CHILD_PKG);
  });

  it("the SAME call with NO run token fails closed even earlier (#1193 retirement)", async () => {
    // Pre-#1193 this reached the attestation and failed there with
    // `attestation_node_unrecognized`, because the legacy context-id channel
    // still SELECTED the run (and the declaration re-anchor was gated off that
    // weaker path). The channel is retired, so the request is now refused at run
    // resolution — strictly earlier, and for the more fundamental reason.
    await deriveContextRouteContext(
      req(attestedHeaders()), // no run token
      composedBody(),
      "resolve",
    ).then(
      () => {
        throw new Error("expected ContextRouteError, got success");
      },
      (e: unknown) => {
        expect(e).toBeInstanceOf(ContextRouteError);
        const err = e as InstanceType<typeof ContextRouteError>;
        expect(err.status).toBe(403);
        expect(err.code).toBe("run_token_absent");
      },
    );
  });

  it("a forged attestation on the token path still fails closed", async () => {
    readAgentRunByTokenHash.mockResolvedValue({
      id: "run-1",
      orgId: "org-1",
      runBy: "user-1",
    });
    await deriveContextRouteContext(
      req(
        attestedHeaders({
          "x-cinatra-run-token": "raw-token",
          "x-cinatra-context-attestation": `v2:9999999999:${"0".repeat(64)}`,
        }),
      ),
      composedBody(),
      "resolve",
    ).then(
      () => {
        throw new Error("expected ContextRouteError, got success");
      },
      (e: unknown) => {
        expect((e as InstanceType<typeof ContextRouteError>).code).toBe(
          "attestation_invalid",
        );
      },
    );
  });

  it("token path + a slot the declaration does NOT bind to the claimed package ⇒ 403 package_mismatch", async () => {
    readAgentRunByTokenHash.mockResolvedValue({
      id: "run-1",
      orgId: "org-1",
      runBy: "user-1",
    });
    await deriveContextRouteContext(
      req(attestedHeaders({ "x-cinatra-run-token": "raw-token" })),
      { ...composedBody(), parentPackageName: "@cinatra-ai/other-agent" },
      "resolve",
    ).then(
      () => {
        throw new Error("expected ContextRouteError, got success");
      },
      (e: unknown) => {
        expect((e as InstanceType<typeof ContextRouteError>).code).toBe(
          "package_mismatch",
        );
      },
    );
  });
});

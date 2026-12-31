// red-first-pin: rejects a different run id on resolve
// red-first-pin: rejects a different run id on finalize
import fixture from "../../../../docker/wayflow/tests/fixtures/context_run_flow.json";
import records from "../../../../docker/wayflow/tests/fixtures/context_slot_records.json";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("server-only", () => ({}));

const readRunStepToolPolicy = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
  readRunStepToolPolicy: (...args: unknown[]) => readRunStepToolPolicy(...args),
  RunStepToolPolicyRefusal: class extends Error {},
}));

const MOUNT_ROOT = mkdtempSync(join(tmpdir(), "ctx-multivendor-"));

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
  // cinatra#2297 — the resolver now also names the DEV source root. Pointed at
  // a non-existent dir and left dev-gated-OFF here so this suite keeps probing
  // the mount alone (production posture).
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
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({ sub: "user-1", organizationId: "org-1" }),
}));
vi.mock("../context-mcp", () => ({ getInstalledExtensionDescriptors: () => [] }));
const resolveContextSlot = vi.fn((): unknown[] => []);
vi.mock("../context-resolver", () => ({ resolveContextSlot }));
vi.mock("../object-content-snapshot", () => ({
  captureSnapshotsForContextSlot: async () => ({ pins: new Map() }),
}));
const readAssigned = vi.fn(async (..._args: unknown[]): Promise<{ slotId: string; artifactId: string }[]> => []);
vi.mock("@/lib/agent-assigned-context-store", () => ({
  readAssignedContextForAgentScope: readAssigned,
}));
vi.mock("../run-context-selections-store", () => ({}));
vi.mock("../ensure-artifact-registry", () => ({ ensureArtifactTypesRegistered: vi.fn() }));
const finalizePins = vi.fn((..._args: unknown[]): unknown[] => []);
vi.mock("../context-selection-finalize", () => ({
  finalizeContextSelectionPinsAtomic: finalizePins,
}));

const { POST: resolve } = await import("@/app/api/context-resolve/route");
const { POST: finalize } = await import("@/app/api/context-finalize/route");

const { loadTrustedSlot, deriveContextRouteContext } = await import("../context-route-io");
const { ContextRouteError } = await import("../context-route-support");
const { computeContextAttestation, computeContextAttestationV2 } = await import("../context-attestation");

// Same slug under an operator vendor and under first-party — DISTINCT slots.
const OPERATOR_LEAF_PKG = "@acme-operator/leaf-agent";
const FIRST_PARTY_LEAF_PKG = "@cinatra-ai/leaf-agent";
const OPERATOR_SLOT = "operatorIdeaContext";
const FIRST_PARTY_SLOT = "firstPartyIdeaContext";

const OPERATOR_PKG = "@example/composite";
const CHILD_PKG = "@example/left";
const CTX_ID = "ctx-run-1";
const KEY = "attest-key-under-test";

function slot(slotId: string) {
  return {
    slotId,
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
  };
}

/** Leaf OAS declaring one root-level context slot. */
function leafOasFile(packageName: string, slotId: string): string {
  return JSON.stringify({
    component_type: "Flow",
    id: "leaf-root",
    metadata: { cinatra: { packageName, contextSlots: [slot(slotId)] } },
  });
}

function writeOas(vendor: string, slugDir: string, contents: string): void {
  const dir = join(MOUNT_ROOT, vendor, slugDir, "cinatra");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "oas.json"), contents);
}

beforeAll(() => {
  // Front-door pair: the SAME "leaf-agent" slug installed under the operator
  // vendor and under first-party, each declaring a DIFFERENT slot.
  writeOas("acme-operator", "leaf-agent", leafOasFile(OPERATOR_LEAF_PKG, OPERATOR_SLOT));
  writeOas("cinatra-ai", "leaf-agent", leafOasFile(FIRST_PARTY_LEAF_PKG, FIRST_PARTY_SLOT));
  writeOas("example", "left", JSON.stringify(fixture.installed.$referenced_components.left));
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(MOUNT_ROOT, { recursive: true, force: true });
});

async function expectRouteError(p: Promise<unknown>, status: number, code: string) {
  await p.then(
    () => {
      throw new Error("expected ContextRouteError, got success");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(ContextRouteError);
      const err = e as InstanceType<typeof ContextRouteError>;
      expect(err.status).toBe(status);
      expect(err.code).toBe(code);
    },
  );
}

describe("loadTrustedSlot — multi-vendor front door (cinatra#1196)", () => {
  it("resolves an operator-vendor agent's installed OAS (no oas_missing on vendor scope alone)", async () => {
    const s = await loadTrustedSlot(OPERATOR_LEAF_PKG, OPERATOR_SLOT);
    expect(s.slotId).toBe(OPERATOR_SLOT);
  });

  it("resolves the first-party same-slug agent's OWN OAS (no regression)", async () => {
    const s = await loadTrustedSlot(FIRST_PARTY_LEAF_PKG, FIRST_PARTY_SLOT);
    expect(s.slotId).toBe(FIRST_PARTY_SLOT);
  });

  it("same slug, crossed vendors: each package sees ONLY its own slots (no shadowing either way)", async () => {
    // The operator copy does NOT declare the first-party slot and vice versa —
    // slot_missing (not a resolve of the other vendor's file) proves which
    // installed OAS was read.
    await expectRouteError(
      loadTrustedSlot(OPERATOR_LEAF_PKG, FIRST_PARTY_SLOT),
      404,
      "slot_missing",
    );
    await expectRouteError(
      loadTrustedSlot(FIRST_PARTY_LEAF_PKG, OPERATOR_SLOT),
      404,
      "slot_missing",
    );
  });

  it("an uninstalled vendor still fails closed with oas_missing", async () => {
    await expectRouteError(
      loadTrustedSlot("@ghost-vendor/leaf-agent", OPERATOR_SLOT),
      404,
      "oas_missing",
    );
  });

  it("a malformed package name still fails closed with oas_missing", async () => {
    await expectRouteError(
      loadTrustedSlot("@acme-operator/leaf-agent/../escape", OPERATOR_SLOT),
      404,
      "oas_missing",
    );
  });
});

// --- Composed-child runOas call site under a NON-first-party run package ----

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  projectId: null,
  oboCeiling: [{ tier: "organization", id: "org-1" }],
};

function call(
  kind: "resolve" | "finalize" = "resolve",
  slotId = "detail",
  parentPackageName = CHILD_PKG,
  key = KEY,
) {
  const node = kind === "resolve" ? "ctx-detail-resolve_context" : "ctx-detail-finalize_interactive";
  const exp = Math.floor(Date.now() / 1000) + 60;
  const signature = computeContextAttestationV2(key, CTX_ID, node, exp);
  const req = new Request(`http://localhost/api/context-${kind}`, {
    method: "POST",
    headers: {
      "x-cinatra-run-token": "raw-token",
      "x-cinatra-a2a-context-id": CTX_ID,
      "x-cinatra-context-node": node,
      "x-cinatra-context-attestation": `v2:${exp}:${signature}`,
    },
  });
  return deriveContextRouteContext(req, { parentRunId: RUN.id, parentPackageName, slotId }, kind);
}

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(join(MOUNT_ROOT, "example", "composite"), { recursive: true, force: true });
  readAgentTemplateById.mockResolvedValue({
    packageName: OPERATOR_PKG,
    ownerLevel: null,
    ownerId: null,
  });
  resolveAgentRunMcpActor.mockResolvedValue({ platformRole: "member" });
  readAgentRunByContextId.mockResolvedValue(RUN);
  readAgentRunById.mockResolvedValue(RUN);
  readAgentRunByTokenHash.mockResolvedValue(RUN);
  readRunStepToolPolicy.mockResolvedValue({ source: JSON.stringify(fixture.stored) });
});

describe("composed context routes", () => {
  it.each(["resolve", "finalize"] as const)("accepts the mounted %s step without a parent install", async (kind) => {
    const res = await call(kind);
    expect(readRunStepToolPolicy).toHaveBeenCalledWith(RUN.id, RUN.orgId);
    expect(res.trustedPackageName).toBe(OPERATOR_PKG);
    expect(res.trustedSlotPackageName).toBe(CHILD_PKG);
    expect(res.servedBy).toBe("run_token");
    expect((await loadTrustedSlot(res.trustedSlotPackageName, "detail")).slotId).toBe("detail");
  });

  type Component = Record<string, unknown>;
  type Flow = Component & { nodes: Component[]; $referenced_components: Record<string, Component> };
  const contextKey = "context-detail-subflow";
  const other = "@example/other";
  const ref = (key: string) => ({ $component_ref: key });

  /** The mounted flow: the root starts `child` through `run`; the marked step `marker` of `child` starts the context flow. */
  function mountedFlow() {
    const flow = structuredClone(fixture.stored) as Component as Flow;
    const child = flow.$referenced_components.left as Flow;
    const refs = child.$referenced_components;
    return { flow, child, run: flow.$referenced_components["run-left"], marker: refs.context_detail, context: refs[contextKey] as Flow };
  }
  type Parts = ReturnType<typeof mountedFlow>;
  /** Defines a step in `flow` and lists it among the flow's steps. */
  const add = (flow: Flow, step: Component) => {
    flow.$referenced_components[String(step.id)] = step;
    flow.nodes.push(ref(String(step.id)));
  };
  const starter = (subflow: string, cinatra: Component): Component => ({
    component_type: "FlowNode", id: "again", subflow: ref(subflow), metadata: { cinatra },
  });
  const purpose = (family: string, slotId = "detail") => ({ purpose: `${family}-context-resolution-for-${slotId}` });

  type Kind = "resolve" | "finalize";
  const onBothRoutes = <T,>(rows: Record<string, T>) =>
    Object.entries(rows).flatMap(([form, row]) => (["resolve", "finalize"] as const).map((kind): [string, Kind, T] => [form, kind, row]));
  const ask = async (kind: Kind, flow: Component, packageName = CHILD_PKG) => {
    readRunStepToolPolicy.mockResolvedValue({ source: JSON.stringify(flow) });
    return call(kind, "detail", packageName).then((r) => r.trustedSlotPackageName, (e: { code?: string }) => e.code ?? e);
  };

  it.each(onBothRoutes<(parts: Parts) => void>({
    "a step the loader placed": () => {},
    "a step the author placed": ({ marker }) => {
      marker.metadata = { cinatra: purpose("author-placed") };
    },
    "an embedded flow that two steps of one package start": ({ flow }) =>
      add(flow, starter("left", { packageName: CHILD_PKG })),
  }))("accepts %s on %s", async (_form, kind, edit) => {
    const parts = mountedFlow();
    edit(parts);
    expect(await ask(kind, parts.flow)).toBe(CHILD_PKG);
  });

  const unrecognized = "attestation_node_unrecognized";
  it.each(onBothRoutes<[string, (parts: Parts) => void]>({
    "a step without a marker": [unrecognized, ({ marker }) => {
      marker.metadata = { cinatra: {} };
    }],
    "a marked step that names no flow": [unrecognized, ({ marker }) => {
      marker.subflow = ref("missing");
    }],
    "a context flow that the loader's marker claims for a second slot": [unrecognized, ({ child }) =>
      add(child, starter(contextKey, purpose("loader-injected", "more")))],
    "a second step with the signed id": [unrecognized, ({ flow, context }) => {
      for (const id of ["ctx-detail-resolve_context", "ctx-detail-finalize_interactive"]) {
        add(flow, context.$referenced_components[id]);
      }
    }],
    "an embedded flow whose step names another package": ["package_mismatch", ({ run }) => {
      run.metadata = { cinatra: { packageName: other } };
    }],
    "an embedded flow that two packages start": ["package_mismatch", ({ flow }) =>
      add(flow, starter("left", { packageName: other }))],
    "an embedded flow whose step names no package": ["package_mismatch", ({ run }) => {
      run.metadata = { cinatra: {} };
    }],
  }))("refuses %s on %s", async (_form, kind, [code, edit]) => {
    const parts = mountedFlow();
    expect(await ask(kind, parts.flow)).toBe(CHILD_PKG);
    edit(parts);
    expect(await ask(kind, parts.flow)).toBe(code);
  });

  it("#1151 uses the stored step even when the installed marker has drifted", async () => {
    const stale = structuredClone(fixture.stored);
    stale.$referenced_components.left.$referenced_components.context_detail.subflow.$component_ref = "missing";
    writeOas("example", "composite", JSON.stringify(stale));
    expect((await call()).trustedSlotPackageName).toBe(CHILD_PKG);
  });

  it("#1151 refuses a missing stored step even if the install has a matching step", async () => {
    const installed = JSON.stringify(fixture.stored).replace("loader-injected-", "author-placed-");
    writeOas("example", "composite", installed);
    readRunStepToolPolicy.mockResolvedValue({ source: JSON.stringify(fixture.installed) });
    await expectRouteError(call(), 403, "attestation_node_unrecognized");
  });

  it("refuses a run without stored text", async () => {
    writeOas("example", "composite", JSON.stringify(fixture.installed));
    readRunStepToolPolicy.mockResolvedValue({});
    await expectRouteError(call(), 403, "run_flow_missing");
  });

  it("refuses malformed stored JSON", async () => {
    readRunStepToolPolicy.mockResolvedValue({ source: "{" });
    await expectRouteError(call(), 403, "run_flow_missing");
  });

  it("a signed step cannot claim another child's slot or package", async () => {
    const flow = structuredClone(fixture.stored);
    const refs = flow.$referenced_components;
    const sibling = JSON.stringify({ right: refs.left, "run-right": refs["run-left"] })
      .replaceAll("left", "right").replaceAll("detail", "other");
    Object.assign(refs, JSON.parse(sibling));
    flow.nodes.push({ $component_ref: "run-right" });
    readRunStepToolPolicy.mockResolvedValue({ source: JSON.stringify(flow) });
    await expectRouteError(call("resolve", "other", "@example/right"), 403, "attestation_slot_mismatch");
    await expectRouteError(call("resolve", "detail", "@example/right"), 403, "package_mismatch");
  });

  // red-first-pin: refuses a forged signature
  it("refuses a forged signature", async () => {
    await expectRouteError(call("resolve", "detail", CHILD_PKG, "wrong"), 403, "attestation_invalid");
  });
});

describe("embedded context slots", () => {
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
  const PARENT_PKG = "@cinatra-ai/parent-agent";
  const CHILD_PKG = "@cinatra-ai/child-agent";
  const SLOT = "ideaContext";
  const NODE = `ctx-${SLOT}-resolve_context`;

  const slot = {
    slotId: SLOT,
    acceptedArtifactExtensions: ["@example-org/note-artifact"],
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
    mountRoot.mockImplementation(() => MOUNT_ROOT);
    vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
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
    oboCeiling: [{ tier: "organization", id: "org-1" }],
  };

  beforeEach(() => {
    mountRoot.mockImplementation(() => MOUNT_ROOT);
    resolveContextSlot.mockImplementation(() => candidates(5, slot.acceptedArtifactExtensions[0]));
    readAgentRunByTokenHash.mockResolvedValue(RUN);
    readAgentTemplateById.mockResolvedValue({
      packageName: PARENT_PKG,
      ownerLevel: null,
      ownerId: null,
    });
    resolveAgentRunMcpActor.mockResolvedValue({ platformRole: "member" });
    readAgentRunByContextId.mockResolvedValue(RUN);
    readAgentRunById.mockResolvedValue(RUN);
    readRunStepToolPolicy.mockResolvedValue({ source: slimParentOasFile() });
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
        "v3 bare / missing": allMissing,
        "v3 bare / present": allMissing,
        "v3 bare / altered": allMissing,
        "v3 without colon / missing": allMissing,
        "v3 without colon / present": allMissing,
        "v3 without colon / altered": allMissing,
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
              if (proof === "v3 bare") headers.set(header, "v3");
              if (proof === "v3 without colon") headers.set(header, headers.get(header)!.replace(":", ""));
              const data = await signed.json();
              if (record === "missing") delete data.contextRecord;
              if (record === "altered") data.contextRecord = altered;
              const body = JSON.stringify({ ...data, parentPackageName });
              const post = step === "resolve" ? resolve : finalize;
              return post(new Request(signed.url, { method: "POST", headers, body }));
            };

            mountRoot.mockClear();
            readRunStepToolPolicy.mockClear();
            let token: string | undefined;
            if (kind === "finalize" && outcome[0] === 200) {
              const resolved = await send("resolve");
              token = (await resolved.json()).allocationToken;
            }
            const response = await send(kind, token);
            results[key] = [response.status, (await response.json()).error ?? "ok"];
            const flowReads = mountRoot.mock.calls.length + readRunStepToolPolicy.mock.calls.length;
            if ((embedded || record !== "missing" || parentRunId !== RUN.id) && flowReads) {
              unexpectedReads.push(key);
            }
          }
        }
      }
      expect({ results, unexpectedReads }).toEqual({ results: expected, unexpectedReads: [] });
    });

    it("verifies the loader's first embedded call and requires its record", async () => {
      const row = records.rows.find(row => row.name === "two embedded slots");
      if (!row || !("firstCall" in row) || !row.firstCall) throw new Error("Missing firstCall");
      const { method, path, headers, body } = row.firstCall;
      const url = new URL(path, "http://localhost");
      expect([url.pathname, url.search]).toEqual(["/api/context-resolve", ""]);
      // The route module answers a method only by the export of its name.
      const route = await import("@/app/api/context-resolve/route") as unknown as
        Record<string, typeof resolve | undefined>;
      const handler = route[method];
      expect(handler, method).toBeDefined();
      // The loader sends a call 300 seconds before its expiry; the server takes at most 600.
      const clock = vi.spyOn(Date, "now").mockReturnValue((records.expiry - 300) * 1000);
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", records.key);
      // Sent as the loader sent it: nothing is added here.
      const send = (data: unknown, sent: Record<string, string> = headers) =>
        handler!(new Request(url, {
          method,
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
      const row = records.rows.find(row => row.name === "parent supplies one of three")!;
      const refs = row.flow.$referenced_components;
      if (!("leaf" in refs) || !refs.leaf) throw new Error("Missing embedded agent");
      const dir = join(MOUNT_ROOT, "example-org", "leaf", "cinatra");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "oas.json"), JSON.stringify(refs.leaf));
      const slots = refs.leaf.metadata.cinatra.contextSlots;
      expect(slots.map(s => s.slotId)).toEqual(["a", "b", "c"]);
      resolveContextSlot.mockReturnValue(candidates(2, slots[0].acceptedArtifactExtensions[0]));
      const clock = vi.spyOn(Date, "now").mockReturnValue(records.expiry * 1000);
      vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", records.key);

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
            "x-cinatra-a2a-context-id": records.contextId,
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

    it("reads no assigned context for the slots of an embedded agent", async () => {
      readAssigned.mockImplementation(async () => [{ slotId: SLOT, artifactId: "3" }]);
      const { planAllocationForGate, __clearContextAllocationGateCache } = await import("../context-allocation-gate");
      __clearContextAllocationGateCache();
      try {
        readAssigned.mockClear();
        const response = await resolve(signedRequest("resolve", ""));
        expect(response.status).toBe(200);
        const { plannedRefs, allocationToken } = await response.json();
        expect(plannedRefs.map((ref: { artifactId: string }) => ref.artifactId)).toEqual(["0", "1", "2"]);
        expect((await finalize(signedRequest("finalize", "", allocationToken))).status).toBe(200);
        expect(readAssigned).not.toHaveBeenCalled();
        // The same package and the same slots, read from the installed flow: what was assigned comes first,
        // and the gate planned for one of the two does not answer the other.
        const input = {
          actor: {} as never, runId: RUN.id, trustedSlotPackageName: CHILD_PKG, projectId: undefined,
          assignmentScope: { snapshot: null, durableOrgId: RUN.orgId },
        };
        const installed = await planAllocationForGate(input);
        expect(readAssigned).toHaveBeenCalled();
        const { readAgentContextSlotsFromOas } = await import("@cinatra-ai/extensions/agent-context-slots-reader");
        readAssigned.mockClear();
        const embedded = await planAllocationForGate({
          ...input,
          verifiedSlots: readAgentContextSlotsFromOas({ metadata: { cinatra: { contextSlots: [{ ...slot, maxItems: 9 }] } } }),
        });
        expect(readAssigned).not.toHaveBeenCalled();
        expect(embedded.token).not.toBe(installed.token);
      } finally {
        readAssigned.mockImplementation(async () => []);
        __clearContextAllocationGateCache();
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
      readRunStepToolPolicy.mockRejectedValue(new Error("unexpected stored flow read"));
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
      server.listen(0, "localhost");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing TCP address");
        const send = async (kind: "resolve" | "finalize", token?: string) => {
          const signed = signedRequest(kind, "", token, slots);
          const body = await signed.text();
          expect(JSON.parse(body).contextRecord.length).toBeGreaterThan(16 * 1024);
          return fetch(`http://localhost:${address.port}/api/context-${kind}`, {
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

    it("never falls back to the run package for an empty contextRecord", async () => {
      await expect(deriveContextRouteContext(req(attestedHeaders({
        "x-cinatra-run-token": "raw-token",
      })), { ...composedBody(), parentPackageName: PARENT_PKG, contextRecord: "" }, "resolve"))
        .rejects.toMatchObject({ status: 403, code: "attestation_missing" });
    });
});

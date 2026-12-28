import fixture from "../../../../docker/wayflow/tests/fixtures/context_run_flow.json";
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
vi.mock("@cinatra-ai/mcp-server/obo-ceiling", () => ({
  deriveOboCeilingChain: () => null,
  oboCeilingContains: () => false,
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({ sub: "user-1", organizationId: "org-1" }),
}));
vi.mock("../context-mcp", () => ({ getInstalledExtensionDescriptors: () => [] }));
vi.mock("../context-resolver", () => ({ resolveContextSlot: () => [] }));

const { loadTrustedSlot, deriveContextRouteContext } = await import("../context-route-io");
const { ContextRouteError } = await import("../context-route-support");
const { computeContextAttestationV2 } = await import("../context-attestation");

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
  oboCeiling: null,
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
  return deriveContextRouteContext(req, { parentRunId: "", parentPackageName, slotId }, kind);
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

  /** The mounted flow: the root starts `child` through `run`; the marked step `marker` of `child` starts the context flow. */
  function mountedFlow() {
    const flow = structuredClone(fixture.stored) as Component as Flow;
    const root = flow.$referenced_components;
    const child = root.left as Flow;
    const refs = child.$referenced_components;
    return { flow, root, child, refs, run: root["run-left"], marker: refs.context_detail };
  }
  type Parts = ReturnType<typeof mountedFlow>;
  const ref = (key: string) => ({ $component_ref: key });
  const step = (id: string, subflow: unknown, packageName?: string): Component => ({
    component_type: "FlowNode", id, subflow, metadata: { cinatra: packageName ? { packageName } : {} },
  });
  const name = (component: Component, packageName?: string) => {
    component.metadata = { cinatra: packageName ? { packageName } : {} };
  };
  const rekey = (refs: Record<string, Component>, from: string, to: string) => {
    refs[to] = refs[from];
    delete refs[from];
  };

  const move = (key: string, from: Record<string, Component>, to: Record<string, Component>) => {
    to[key] = from[key];
    delete from[key];
  };
  const signed = ["ctx-detail-resolve_context", "ctx-detail-finalize_interactive"];

  type Kind = "resolve" | "finalize";
  const onBothRoutes = <T,>(rows: Record<string, T>) =>
    Object.entries(rows).flatMap(([form, row]) => (["resolve", "finalize"] as const).map((kind): [string, Kind, T] => [form, kind, row]));
  const ask = async (kind: Kind, flow: Component, packageName = CHILD_PKG) => {
    readRunStepToolPolicy.mockResolvedValue({ source: JSON.stringify(flow) });
    return call(kind, "detail", packageName).then((r) => r.trustedSlotPackageName, (e: { code?: string }) => e.code ?? e);
  };

  it.each(onBothRoutes<(parts: Parts) => void>({
    "the context flow in place": ({ marker, refs }) => {
      marker.subflow = refs[contextKey];
      delete refs[contextKey];
    },
    "the context flow under another key": ({ marker, refs }) => {
      rekey(refs, contextKey, "renamed");
      marker.subflow = ref("renamed");
    },
    "the context flow without an id": ({ refs }) => {
      delete refs[contextKey].id;
    },
    "the context flow by a bare id": ({ marker }) => {
      marker.subflow = contextKey;
    },
    "the marked step in place": ({ child, marker, refs }) => {
      child.nodes = child.nodes.map((node) => (node.$component_ref === marker.id ? marker : node));
      delete refs.context_detail;
    },
    "the embedded flow in place": ({ root, run, child }) => {
      run.subflow = child;
      delete root.left;
    },
    "the embedded flow under another key": ({ root, run }) => {
      rekey(root, "left", "renamed");
      run.subflow = ref("renamed");
    },
    "an embedded flow with the id of the step that starts it": ({ child, run }) => {
      child.id = run.id;
    },
    "a name on the embedded flow only": ({ run }) => name(run),
    "a name on the calling step only": ({ child }) => name(child),
    "the marked step and the context flow defined in the root's dictionary": ({ root, refs }) => {
      move("context_detail", refs, root);
      move(contextKey, refs, root);
    },
    "only the marked step defined in the root's dictionary": ({ root, refs }) => move("context_detail", refs, root),
    "only the context flow defined in the root's dictionary": ({ root, refs }) => move(contextKey, refs, root),
    "the signed steps defined in the root's dictionary": ({ root, refs }) => {
      const steps = (refs[contextKey] as Flow).$referenced_components;
      for (const id of signed) move(id, steps, root);
    },
    "two steps of one name that start the embedded flow": ({ root }) => {
      root.again = step("again", ref("left"), CHILD_PKG);
    },
  }))("accepts %s on %s", async (_form, kind, edit) => {
    const parts = mountedFlow();
    edit(parts);
    expect(await ask(kind, parts.flow)).toBe(CHILD_PKG);
  });

  const unrecognized = "attestation_node_unrecognized";
  it.each(onBothRoutes<[string, (parts: Parts) => void]>({
    "a context flow that an unmarked step starts too": [unrecognized, ({ refs }) => {
      refs.again = step("again", ref(contextKey));
    }],
    "a context flow that a step of the parent starts too": [unrecognized, ({ root }) => {
      root.again = step("again", ref(contextKey), CHILD_PKG);
    }],
    "a context flow that two marked steps start": [unrecognized, ({ refs, marker }) => {
      refs.again = { ...marker, id: "again" };
    }],
    "a context flow that another kind of step holds too": [unrecognized, ({ refs }) => {
      refs.again = { component_type: "ParallelFlowNode", id: "again", subflows: [ref(contextKey)] };
    }],
    "a marked step that names no flow": [unrecognized, ({ marker }) => {
      marker.subflow = ref("missing");
    }],
    "a marked step that holds no flow": [unrecognized, ({ marker }) => {
      marker.subflow = { component_type: "FlowNode" };
    }],
    "a step without a marker": [unrecognized, ({ marker }) => name(marker)],
    "a second step with the signed id": [unrecognized, ({ root }) => {
      root.again = { component_type: "ApiNode", id: "ctx-detail-resolve_context" };
      root.last = { component_type: "ApiNode", id: "ctx-detail-finalize_interactive" };
    }],
    "an embedded flow whose step names another package": ["package_mismatch", ({ run }) => name(run, other)],
    "an embedded flow in place whose step names another package": ["package_mismatch", ({ root, run, child }) => {
      run.subflow = child;
      delete root.left;
      name(run, other);
    }],
    "an embedded flow that two packages start": ["package_mismatch", ({ root, child }) => {
      name(child);
      root.again = step("again", ref("left"), other);
    }],
    "an embedded flow whose id another package's step names": ["package_mismatch", ({ root, run, child }) => {
      name(child);
      rekey(root, "left", "renamed");
      run.subflow = ref("renamed");
      root.again = step("again", ref("left"), other);
    }],
    "an embedded flow without a name": ["package_mismatch", ({ run, child }) => {
      name(run);
      name(child);
    }],
    "a marked step that the root lists": ["package_mismatch", ({ flow, root, child, refs }) => {
      child.nodes = child.nodes.filter((node) => node.$component_ref !== "context_detail");
      flow.nodes.push(ref("context_detail"));
      move("context_detail", refs, root);
      move(contextKey, refs, root);
    }],
    "a marked step that the root lists too": ["package_mismatch", ({ flow, root, refs }) => {
      flow.nodes.push(ref("context_detail"));
      move("context_detail", refs, root);
      move(contextKey, refs, root);
    }],
    "a marked step that no flow lists": [unrecognized, ({ child }) => {
      child.nodes = child.nodes.filter((node) => node.$component_ref !== "context_detail");
    }],
    "a signed step that the embedded flow lists too": [unrecognized, ({ child, refs }) => {
      const steps = (refs[contextKey] as Flow).$referenced_components;
      for (const id of signed) {
        move(id, steps, refs);
        child.nodes.push(ref(id));
      }
    }],
    "a signed step that no flow lists": [unrecognized, ({ refs }) => {
      const context = refs[contextKey] as Flow;
      context.nodes = context.nodes.filter((node) => !signed.includes(String(node.$component_ref)));
    }],
  }))("refuses %s on %s", async (_form, kind, [code, edit]) => {
    const parts = mountedFlow();
    expect(await ask(kind, parts.flow)).toBe(CHILD_PKG);
    edit(parts);
    expect(await ask(kind, parts.flow)).toBe(code);
    expect(await ask(kind, parts.flow, other)).toBe(code);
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

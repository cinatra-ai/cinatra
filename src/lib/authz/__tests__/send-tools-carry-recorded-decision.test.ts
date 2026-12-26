/**
 * Outward-effect tools on an agent run's frame (cinatra#3745).
 *
 * A tool call that sends a message, publishes a post or a package, or answers
 * a person's pending gate on that person's behalf is served, on an agent run's
 * frame, only together with the person's recorded decision for the run's
 * action; without one the boundary answers with the named reason
 * `outward_effect_requires_recorded_decision`, whatever the caller's role, the
 * tool's classification status or a carve-out.
 *
 * These cases drive the real `enforceMcpBoundary` and the real predicate. Only
 * the audit writer, the classification reader, the extension-registry reader
 * and (for one case) the carve-out reader are test doubles; every double is
 * restored after each case.
 *
 * WHERE THE EXTENSION TOOLS COME FROM (cinatra#5325, stage 2). This file names
 * no extension tool. It reads the tools of the installed extensions as the
 * host loads them, the way the tool-name border test reads them
 * (src/lib/__tests__/extension-border-tool-names.test.ts): the boot wiring of
 * src/instrumentation.node.ts (its `@/lib/register-*` imports) runs, the boot
 * loader `loadStaticBundleExtensions` activates every extension of the
 * generated manifest (src/lib/generated/extensions.server.ts), and each
 * `ctx.mcp.registerTool` registration is read from the host registry
 * (`listExtensionMcpTools`); the product's loader `loadConnectorMcpModules`
 * builds every connector MCP module of the same manifest, and each
 * `registerTool(name, config, ...)` call is recorded. A tool declares an
 * outward effect when the host's one reader of the declaration,
 * `readDeclaredOutward` (packages/mcp-server/src/capability-plan.ts), reads the
 * registration's `outward` as present: the same reading the host's capability
 * plan hands the boundary as `declaresOutward`. Every such tool must get the
 * named reason on an agent run's frame. The inventory file is read only for
 * core's own tools.
 *
 * THE TOOLS THE BOUNDARY ONCE HELD BY NAME (cinatra#6473). The boundary holds no
 * list of tool names: a tool is held because its registration states that it acts
 * outward. The thirteen tools it once named are core's own (CORE_MEMBERS) and the
 * extension tools of the recorded list beside this file
 * (send-tools-held-by-name.recorded.json, which only shrinks against the base
 * branch, scripts/audit/lib/floor-base-guard.mjs). Each of them must state it at
 * its registration, read from the host's own capture of its registration pass
 * (`buildHostSelfPrimitiveHandlers`, src/lib/mcp-server.ts, whose planned entries
 * the in-process call road hands the boundary); one that states it no longer
 * fails here by its name. The cases call the boundary with what that entry
 * carries, so they hold the boundary's answer for each of them: held without a
 * decision, admitted once on one, refused where no decision covers the tool.
 *
 * STATED LIMITS (not read): tools of an extension version other than the
 * pinned one; tools of external MCP toolboxes and of published agents; a
 * declaration that only a request context or an agent run's pinned version
 * would produce.
 */
import "server-only";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));
import { z } from "zod";

import { readDeclaredOutward, type PlannedPrimitive } from "@cinatra-ai/mcp-server/capability-plan";
import * as auditModule from "../audit";
import * as augmentModule from "../inventory-augment";
import * as carveOutModule from "../carve-out";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as hostContextModule from "@/lib/extension-host-context";
import * as boundary from "../mcp-boundary";
import inventory from "@/lib/authz/__generated__/inventory.json";

// The boot loader's two lifecycle reads answer "every bundled record is live",
// as in the tool-name border test; nothing else of the loader is replaced.
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const TEST_FILE = "src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts";
const HELD_BY_NAME_FILE = "src/lib/authz/__tests__/send-tools-held-by-name.recorded.json";

const { enforceMcpBoundary } = boundary;

const REASON = "outward_effect_requires_recorded_decision";

// Core's own tools that the boundary once held by name, each a primitive of the authorization inventory.
const CORE_MEMBERS = [
  // Messages.
  "permissions_members_invite",
  // Publishing.
  "agent_registry_publish",
  "agent_source_publish",
  "artifact_source_publish",
  "skill_source_publish",
  // Publishing: an agent package through a creation request.
  "agent_creation_request_propose",
  "agent_creation_request_decide",
  "agent_creation_request_retry_publish",
  // An answer to a person's pending gate in a run.
  "agent_run_resume",
  // A person's decision on an approval at its source.
  "approvals_decide",
] as const;

type HeldByNameList = { note?: string; entries: { name: string; issue: string }[] };

/** The recorded list of extension tools the boundary once held by name; throws when the text is not one. */
function parseHeldByName(text: string): HeldByNameList {
  const doc = JSON.parse(text) as HeldByNameList;
  if (!doc || !Array.isArray(doc.entries)) throw new Error(`${HELD_BY_NAME_FILE}: \`entries\` is not an array`);
  for (const e of doc.entries) {
    if (typeof e?.name !== "string" || e.name.length === 0 || typeof e?.issue !== "string" || e.issue.length === 0) {
      throw new Error(`${HELD_BY_NAME_FILE}: every entry needs a \`name\` and an \`issue\``);
    }
  }
  return doc;
}

const HELD_BY_NAME_LIST = parseHeldByName(readFileSync(path.join(REPO_ROOT, HELD_BY_NAME_FILE), "utf8"));
const HELD_BY_NAME: readonly string[] = HELD_BY_NAME_LIST.entries.map((e) => e.name);
/** The extension that registers each recorded tool; a tool the file does not name (or no file) has no known owner and is always tested. */
const OWNER_FILE = "scripts/audit/send-tools-held-by-name.packages.json";
const OWNERS: Readonly<Record<string, string | undefined>> = existsSync(path.join(REPO_ROOT, OWNER_FILE))
  ? (JSON.parse(readFileSync(path.join(REPO_ROOT, OWNER_FILE), "utf8")) as { packages: Record<string, string> }).packages
  : {};
/** The recorded tools whose own extension is on disk: another extension that is missing takes none of them away. */
const heldByNameOnDisk = (missing: readonly string[]) => HELD_BY_NAME.filter((name) => !missing.includes(OWNERS[name] ?? ""));

const runMemberCtx = () => ({ orgId: "org-1", userId: "user-1", runId: "run-1" });
const runAdminCtx = () => ({
  orgId: "org-1",
  userId: "admin-1",
  platformRole: "platform_admin" as const,
  runId: "run-1",
});
const personMemberCtx = () => ({ orgId: "org-1", userId: "user-1" });

// ---------------------------------------------------------------------------
// The reading of the installed extensions' tools.
// ---------------------------------------------------------------------------

type InstalledTool = { name: string; declaresOutward: boolean };

type FloorGuard = {
  compareFloorWithBase: (o: Record<string, unknown>) => { status: string; ok: boolean; ref?: string; lines: string[] };
  readFileAtBase: (repoRoot: string, ref: string, file: string) => { ok: boolean; text?: string; reason?: string };
};
const floorGuard = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/floor-base-guard.mjs")).href)) as unknown as FloorGuard;

/** The pinned extensions (both pin files) whose manifest is not on disk, and how many are. */
const PINS = await (async () => {
  const { loadDevExtensionPins } = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
    loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
  };
  const { missingPinnedExtensions } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as {
    missingPinnedExtensions: (names: string[], hasManifest: (scope: string, name: string) => boolean) => string[];
  };
  const pinned = [...loadDevExtensionPins(REPO_ROOT).keys()];
  const missing = missingPinnedExtensions(pinned, (scope, name) => existsSync(path.join(REPO_ROOT, "extensions", scope, name, "package.json")));
  return { pinned: pinned.length, names: pinned, missing };
})();
const PINNED_ON_DISK = PINS.pinned - PINS.missing.length;

/** A server that records each `registerTool(name, config, ...)` call and accepts every other call. */
function recordingServer(onTool: (name: string, config: unknown) => void): never {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "registerTool") return (name: string, config: unknown) => void onTool(name, config);
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  ) as never;
}

/** The tools in the host registry and of the connector MCP modules, each with whether its registration declares an outward effect. */
async function readRegisteredExtensionTools(): Promise<InstalledTool[]> {
  const tools: InstalledTool[] = extensionRegistryModule
    .listExtensionMcpTools()
    .map((t) => ({ name: t.name, declaresOutward: readDeclaredOutward(t) !== null }));
  const { loadConnectorMcpModules } = await import("@/lib/connector-mcp-registration.server");
  const modules = await loadConnectorMcpModules({ resolveActor: async () => ({ userId: undefined, orgId: undefined }) });
  for (const mod of modules) {
    await (mod as { registerCapabilities: (server: never) => unknown }).registerCapabilities(
      recordingServer((name, config) => tools.push({ name, declaresOutward: readDeclaredOutward(config) !== null })),
    );
  }
  return tools;
}

/** Boot as the host boots (the boot wiring, then the boot loader), then read the registered tools. */
async function readInstalledTools(): Promise<InstalledTool[]> {
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const failed = (await loadStaticBundleExtensions()).filter((r) => r.status === "failed");
  expect(failed.map((r) => r.packageName), "every installed extension activates").toEqual([]);
  return readRegisteredExtensionTools();
}

/** The tools the boundary once held by name that this tree registers: an extension tool whenever its own extension is on disk. */
const FORMER_MEMBERS: readonly string[] = [...CORE_MEMBERS, ...heldByNameOnDisk(PINS.missing)];

// Of these, the tools no decision of a person covers on a run's frame.
const REFUSED_WHATEVER_IS_DECIDED: ReadonlySet<string> = new Set([
  "agent_run_resume",
  "approvals_decide",
  "agent_creation_request_decide",
  "permissions_members_invite",
]);

/** The boot loader activates each extension once per run. */
let installedToolsRead: Promise<InstalledTool[]> | undefined;
const installedTools = () => (installedToolsRead ??= readInstalledTools());

/** The planned entries of the host's own capture of its registration pass, after the boot. */
let hostPlansRead: Promise<ReadonlyMap<string, { planned: PlannedPrimitive }>> | undefined;
const hostPlans = () => (hostPlansRead ??= installedTools().then(async () =>
  (await import("@/lib/mcp-server")).buildHostSelfPrimitiveHandlers()));

/** What a caller of the boundary hands it for `name`, read from the tool's planned entry as the call roads read it. */
async function hostCallOf(name: string) {
  const planned = (await hostPlans()).get(name)?.planned;
  if (!planned) return expect.fail(`the host's registration pass registers no tool "${name}"`);
  return { primitiveName: name, declaresOutward: planned.declaredOutward !== null, dispatchTarget: planned.dispatchTarget };
}

describe("outward-effect tools on an agent run's frame", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let classificationSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;
  let classificationOverride: augmentModule.PrimitiveClassification | undefined;

  beforeEach(() => {
    classificationOverride = undefined;
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    
    classificationSpy = vi
      .spyOn(augmentModule, "lookupPrimitiveClassification")
      .mockImplementation((name: string) => {
        if (classificationOverride) return classificationOverride;
        return realLookup(name);
      });
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    classificationSpy.mockRestore();
    extensionSpy.mockRestore();
    vi.restoreAllMocks();
  });

  describe("a tool that sends or publishes, called on an agent run's frame, is served together with a recorded decision", () => {
    it.each(FORMER_MEMBERS)("answers %s with the named reason for an organisation member's run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: primitiveName,
          decision: "denied",
          runId: "run-1",
          metadata: expect.objectContaining({ reason: REASON }),
        }),
      );
    });

    it.each(FORMER_MEMBERS)("answers %s with the named reason for a platform administrator's run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: runAdminCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: "platform_admin" }) }),
      );
    });

    it.each(FORMER_MEMBERS)("answers %s with the named reason when its classification status is unenforced", async (primitiveName) => {
      classificationOverride = { resourceType: "agent_run", action: "execute", status: "unenforced" };
      const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
    });

    it.each(FORMER_MEMBERS)("answers %s with the named reason when a carve-out is present for it", async (primitiveName) => {
      const carveSpy = vi.spyOn(carveOutModule, "findCarveOut").mockImplementation((ref) =>
        ref.primitiveName === primitiveName
          ? {
              primitiveName,
              resourceType: "agent_run",
              action: "execute",
              boundary: ref.boundary,
              reason: "test fixture",
              risk: "low",
              owningTeam: "test",
              reviewedAt: "2026-09-28",
              reviewerId: "test",
            }
          : undefined,
      );
      try {
        const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: runMemberCtx(), delegatedRestricted: false });
        expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
        expect(auditSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ metadata: expect.objectContaining({ carveOut: true }) }),
        );
      } finally {
        carveSpy.mockRestore();
      }
    });

    it.each(FORMER_MEMBERS)("answers %s with the named reason when the run carries a scope ceiling", async (primitiveName) => {
      const d = await enforceMcpBoundary({
        ...(await hostCallOf(primitiveName)),
        ctx: { ...runMemberCtx(), oboCeiling: [{ tier: "user", id: "user-1" }, { tier: "organization", id: "org-1" }] },
        delegatedRestricted: false,
      });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
    });
  });

  describe("the registration alone says that a tool acts outward (cinatra#6473)", () => {
    // An outward-effect tool is an MCP primitive: only rows on the mcp road count (cinatra#4895).
    const inventoryNames = new Set(
      (inventory as { primitives: Array<{ primitiveName: string; road?: string }> }).primitives
        .filter((p) => p.road === "mcp")
        .map((p) => p.primitiveName),
    );

    // red-first-expect: states at its registration that it acts outward
    it.each(FORMER_MEMBERS)("%s states at its registration that it acts outward", async (name) => {
      const { declaresOutward } = await hostCallOf(name);
      expect(declaresOutward, `${name} states at its registration that it acts outward`).toBe(true);
    }, 300_000);

    it.each(FORMER_MEMBERS)("%s is not held by its name: without the statement the boundary's other rules decide", async (primitiveName) => {
      const { dispatchTarget } = await hostCallOf(primitiveName);
      const d = await enforceMcpBoundary({ primitiveName, dispatchTarget, declaresOutward: false, ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: true });
    }, 300_000);

    it("the passthrough route's reading of a tool's registration (readStatesOutward) answers the same", async () => {
      await installedTools();
      const { readStatesOutward } = await import("@/lib/extension-self-mcp");
      const answers = await Promise.all(FORMER_MEMBERS.map((name) => readStatesOutward(name)));
      expect(FORMER_MEMBERS.filter((_, i) => !answers[i])).toEqual([]);
      expect(await readStatesOutward("agent_run_get")).toBe(false);
      expect(await readStatesOutward("example_unregistered_tool")).toBe(false);
    }, 300_000);

    it.each(CORE_MEMBERS)("%s is a core primitive of the authorization inventory", (name) => {
      expect(inventoryNames.has(name)).toBe(true);
    });

    it("the optional step check refuses each tool that states it acts outward, on a model step and on a passthrough step, also when both classifications say it reads", async () => {
      await installedTools();
      const { checkOptionalSteps, readOptionalStepToolReadingsFor } = await import("../../../../packages/agents/src/validate-oas-runtime-invariants");
      const optional = { tolerates: ["could_not_run"], defaults: {} };
      const flowOf = (step: Record<string, unknown>) => ({
        component_type: "Flow", id: "flow", name: "flow", start_node: { $component_ref: "start" },
        nodes: ["start", "step", "end"].map((id) => ({ $component_ref: id })),
        control_flow_connections: [["start", "step"], ["step", "end"]].map(([from, to]) => ({
          component_type: "ControlFlowEdge", name: `${from}_${to}`, from_node: { $component_ref: from }, to_node: { $component_ref: to } })),
        data_flow_connections: [],
        $referenced_components: {
          start: { component_type: "StartNode", id: "start", name: "start" },
          step: { component_type: "ApiNode", id: "step", name: "step", http_method: "POST", ...step },
          end: { component_type: "EndNode", id: "end", name: "end" },
        },
      });
      const passthroughStep = (tool: string) => flowOf({ url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool },
        metadata: { cinatra: { riskClass: "read_only", optional } } });
      const modelStep = (tool: string) => flowOf({ url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {},
        metadata: { cinatra: { riskClass: "read_only", optional, tools: [tool] } } });
      const real = (await readOptionalStepToolReadingsFor(passthroughStep("artifact_content_read")))!;
      const allRead = { ...real, modelToolAction: () => "read", passthroughToolAction: () => "read" };
      // The control: the same flows with a tool that states nothing pass.
      expect(checkOptionalSteps(passthroughStep("artifact_content_read"), real)).toMatchObject({ ok: true });
      expect(checkOptionalSteps(modelStep("objects_get"), real)).toMatchObject({ ok: true });
      const outward = [...(await hostPlans()).values()].map((t) => t.planned).filter((plan) => plan.declaredOutward !== null).map((plan) => plan.name);
      expect(outward.length).toBeGreaterThanOrEqual(FORMER_MEMBERS.length);
      for (const name of outward) {
        for (const doc of [passthroughStep(name), modelStep(name)]) {
          expect(checkOptionalSteps(doc, real), name).toMatchObject({ ok: false });
          expect(checkOptionalSteps(doc, allRead), name).toMatchObject({ ok: false, error: expect.stringContaining("OPTIONAL_NOT_READ_ONLY") });
        }
      }
    }, 300_000);

    // The inventory's rows of the passthrough road are the route's whole allow list (scripts/build-authz-inventory.mjs reads it).
    it("of the tools the passthrough route admits, only the author run's proposal states that it acts outward", async () => {
      const plans = await hostPlans();
      const admitted = (inventory as { primitives: Array<{ primitiveName: string; road?: string }> }).primitives
        .filter((p) => p.road === "passthrough").map((p) => p.primitiveName);
      // A new sending tool on this road must be added here; the route uses its release up before it runs, or its handler
      // does when it carries the mark (passthrough-outward-call-uses-decision-once-5196.test.ts drives both).
      expect(admitted.filter((name) => (plans.get(name)?.planned.declaredOutward ?? null) !== null)).toEqual(["agent_creation_request_propose"]);
      for (const name of ["dashboards_create", "objects_save", "trigger_config_set"]) {
        expect(admitted).toContain(name);
        expect(plans.has(name), `${name} is a tool of the registration pass`).toBe(true);
      }
    }, 300_000);

    it("applies to a statement on a frame with a run id, and to no call outside that", () => {
      expect(boundary.needsRecordedDecision(runMemberCtx(), true)).toBe(true);
      expect(boundary.needsRecordedDecision(personMemberCtx(), true)).toBe(false);
      expect(boundary.needsRecordedDecision(undefined, true)).toBe(false);
      expect(boundary.needsRecordedDecision(runMemberCtx(), false)).toBe(false);
    });
  });

  describe("the boundary's answer for each tool it once held by name, with what the tool's registration carries", () => {
    const JOB_FRAME = Symbol.for("@cinatra-ai/host:package-job-worker-frame");
    const frames = globalThis as unknown as Record<symbol, unknown>;
    let frameBefore: unknown;
    let consumed: string[];

    beforeEach(() => {
      frameBefore = frames[JOB_FRAME];
      consumed = [];
      // The person's released decision: the step proof and the owner check pass, and the decision is used up once.
      vi.spyOn(hostContextModule, "checkOutwardRunAction").mockImplementation(((call: { toolName: string }) => ({ toolName: call.toolName })) as never);
      vi.spyOn(hostContextModule, "consumeOutwardRunAction").mockImplementation((async (checked: { toolName: string }) => {
        consumed.push(checked.toolName);
        return { consumptionKey: "publish_decision:decision-1", stepId: "step-1" };
      }) as never);
      vi.spyOn(hostContextModule, "assertJobCarriedDecision").mockResolvedValue(undefined as never);
    });
    afterEach(() => {
      frames[JOB_FRAME] = frameBefore;
    });
    const onJobOf = (publishDecisionId: string | null) => {
      frames[JOB_FRAME] = { getStore: () => ({ agentRun: { runId: "run-1", orgId: "org-1", publishDecisionId } }) };
    };

    it.each(FORMER_MEMBERS)("%s on a run's frame under the person's released decision: admitted once, or refused when no decision covers it", async (name) => {
      const call = await hostCallOf(name);
      const d = await enforceMcpBoundary({ ...call, outwardOwner: call.dispatchTarget, ctx: runMemberCtx(), delegatedRestricted: false });
      if (REFUSED_WHATEVER_IS_DECIDED.has(name)) {
        expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
        expect(consumed).toEqual([]);
      } else {
        expect(d).toEqual({ allowed: true });
        expect(consumed).toEqual([name]);
      }
    }, 300_000);

    it.each(FORMER_MEMBERS)("%s in a package job queued from a run: refused without the run's decision, and with it admitted unless no decision covers it", async (name) => {
      const call = await hostCallOf(name);
      const never = REFUSED_WHATEVER_IS_DECIDED.has(name);
      onJobOf(null);
      expect(await enforceMcpBoundary({ ...call, ctx: personMemberCtx(), delegatedRestricted: false }))
        .toEqual({ allowed: false, reason: `${REASON}:${never ? "job_tool_never_admitted" : "job_decision_missing"}`, shouldBlock: true });
      onJobOf("decision-1");
      expect(await enforceMcpBoundary({ ...call, ctx: personMemberCtx(), delegatedRestricted: false }))
        .toEqual(never ? { allowed: false, reason: `${REASON}:job_tool_never_admitted`, shouldBlock: true } : { allowed: true });
    }, 300_000);
  });

  it("a second call on a decision the store has used up is refused with the store's code", async () => {
    const { RunStepToolPolicyRefusal } = await import("@cinatra-ai/agents/store");
    const used = new Set<string>();
    vi.spyOn(hostContextModule, "checkOutwardRunAction").mockImplementation(((call: { toolName: string }) => ({ toolName: call.toolName })) as never);
    vi.spyOn(hostContextModule, "consumeOutwardRunAction").mockImplementation((async () => {
      if (used.has("decision-1")) throw new RunStepToolPolicyRefusal("action_person_decision_already_consumed" as never);
      used.add("decision-1");
      return { consumptionKey: "publish_decision:decision-1", stepId: "step-1" };
    }) as never);
    const call = await hostCallOf("agent_registry_publish");
    const once = () => enforceMcpBoundary({ ...call, outwardOwner: call.dispatchTarget, ctx: runMemberCtx(), delegatedRestricted: false });
    expect(await once()).toEqual({ allowed: true });
    expect(await once()).toEqual({ allowed: false, reason: `${REASON}:action_person_decision_already_consumed`, shouldBlock: true });
  }, 300_000);

  describe("a tool that states nothing, and a call on a frame that carries no run, keep today's decision", () => {
    it.each(["crm_account_get", "dashboards_list"])("keeps the decision for %s on an agent run's frame", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: true });
    });

    it.each(FORMER_MEMBERS)("keeps the decision for %s on a person's own frame without a run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: personMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: true });
    });

    it.each(FORMER_MEMBERS)("keeps the decision for %s on the delegated-chat perimeter without a run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ ...(await hostCallOf(primitiveName)), ctx: personMemberCtx(), delegatedRestricted: true });
      expect(d).toEqual({ allowed: true });
    });
  });

  describe("the tools that take their own road keep today's decision on an agent run's frame", () => {
    const frames = [
      ["an organisation member's run", runMemberCtx],
      ["a platform administrator's run", runAdminCtx],
    ] as const;

    it.each(frames)(
      "drupal_node_publish keeps its decision on %s: the tool evaluates a person's review decision on the record it changes",
      async (_label, ctx) => {
        const d = await enforceMcpBoundary({ primitiveName: "drupal_node_publish", ctx: ctx(), delegatedRestricted: false });
        expect(d).toEqual({ allowed: true });
      },
    );

    it.each(frames)(
      "wordpress_site_tool_call keeps its decision on %s: the connector's own invoker decides by the ability it calls",
      async (_label, ctx) => {
        const d = await enforceMcpBoundary({ primitiveName: "wordpress_site_tool_call", ctx: ctx(), delegatedRestricted: false });
        expect(d).toEqual({ allowed: true });
      },
    );

    it.each(frames)(
      "dashboards_publish keeps its decision on %s: a revision inside the organisation",
      async (_label, ctx) => {
        const d = await enforceMcpBoundary({ primitiveName: "dashboards_publish", ctx: ctx(), delegatedRestricted: false });
        expect(d).toEqual({ allowed: true });
      },
    );

    it("a tool that states nothing, such as an external tool server's tool, keeps its decision on an agent run's frame", async () => {
      const d = await enforceMcpBoundary({
        primitiveName: "remote_server_send_message",
        ctx: runMemberCtx(),
        delegatedRestricted: false,
      });
      expect(d).toEqual({ allowed: false, reason: "unclassified_primitive", shouldBlock: true });
    });
  });

  describe("every installed extension tool that declares an outward effect is held on an agent run's frame", () => {
    const EXAMPLE_PACKAGE = "@example-org/outward-connector";
    const EXAMPLE_TOOL = "example_org_message_send";

    /** The run frames on which a held tool gets the named reason, with the classification status of each. */
    const RUN_FRAMES = [
      ["an organisation member's run", runMemberCtx, "enforced"],
      ["a platform administrator's run", runAdminCtx, "enforced"],
      ["a run with a scope ceiling", () => ({ ...runMemberCtx(), oboCeiling: [{ tier: "user" as const, id: "user-1" }, { tier: "organization" as const, id: "org-1" }] }), "enforced"],
      ["an organisation member's run with an unenforced classification", runMemberCtx, "unenforced"],
    ] as const;

    /** Each tool that declares an outward effect and does not get the named reason on a run frame,
     *  when the boundary is handed `handOver(tool)` as `declaresOutward` (by default the declaration). */
    async function unheldOnRunFrames(
      tools: readonly InstalledTool[],
      handOver: (tool: InstalledTool) => boolean = (tool) => tool.declaresOutward,
    ): Promise<string[]> {
      const unheld: string[] = [];
      try {
        for (const tool of tools.filter((t) => t.declaresOutward)) {
          for (const [label, ctx, status] of RUN_FRAMES) {
            classificationOverride = { resourceType: "agent_run", action: "execute", status };
            const d = await enforceMcpBoundary({
              primitiveName: tool.name,
              ctx: ctx(),
              delegatedRestricted: false,
              declaresOutward: handOver(tool),
            });
            if (d.allowed || d.reason !== REASON) unheld.push(`${tool.name} on ${label}: ${JSON.stringify(d)}`);
          }
        }
      } finally {
        classificationOverride = undefined;
      }
      return unheld;
    }

    it("reads the tools the installed extensions register", async () => {
      const tools = await installedTools();
      if (PINNED_ON_DISK > 0) expect(tools.length, "the installed extensions register tools (the reading is not empty)").toBeGreaterThan(0);
    }, 300_000);

    it("gives every installed extension tool that declares an outward effect the named reason on a run's frame", async () => {
      const tools = await installedTools();
      expect(await unheldOnRunFrames(tools), "an extension tool that declares an outward effect is served on a run's frame without the person's recorded decision").toEqual([]);
    }, 300_000);

    it("reads an example-org connector tool's own declaration, holds it, and reports it when its declaration does not reach the boundary", async () => {
      await installedTools();
      extensionRegistryModule.registerExtensionMcpTool(EXAMPLE_PACKAGE, {
        name: EXAMPLE_TOOL,
        inputSchema: z.object({}),
        outward: {},
        handler: async () => ({}),
      });
      try {
        const tools = (await readRegisteredExtensionTools()).filter((t) => t.name === EXAMPLE_TOOL);
        expect(tools).toEqual([{ name: EXAMPLE_TOOL, declaresOutward: true }]);
        expect(await unheldOnRunFrames(tools)).toEqual([]);
        expect(await unheldOnRunFrames(tools, () => false)).toEqual(
          RUN_FRAMES.map(([label]) => expect.stringContaining(`${EXAMPLE_TOOL} on ${label}: `)),
        );
      } finally {
        extensionRegistryModule.removeExtensionMcpToolsForPackage(EXAMPLE_PACKAGE);
      }
    }, 300_000);
  });

  it("the list the audit checks read names exactly the tools held here (cinatra#6473)", async () => {
    const { OUTWARD_EFFECT_TOOL_NAMES } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/outward-effect-tool-names.mjs")).href)) as { OUTWARD_EFFECT_TOOL_NAMES: ReadonlySet<string> };
    expect([...OUTWARD_EFFECT_TOOL_NAMES].sort()).toEqual([...CORE_MEMBERS, ...HELD_BY_NAME].sort());
  });

  describe("the recorded extension tools", () => {
    it("each belongs to a pinned extension, and only the tools of an extension that is not on disk are left out", () => {
      expect(PINS.pinned, "the pin files name extensions").toBeGreaterThan(0);
      expect(Object.keys(OWNERS).sort(), `${OWNER_FILE} names the owner of each recorded tool, and of no other`).toEqual([...HELD_BY_NAME].sort());
      for (const name of HELD_BY_NAME) {
        const owner = OWNERS[name]!;
        expect(PINS.names, `${name}: its package is pinned`).toContain(owner);
        expect(heldByNameOnDisk([owner, "@example-org/other"])).toEqual(HELD_BY_NAME.filter((n) => OWNERS[n] !== owner));
      }
      expect(heldByNameOnDisk(["@example-org/other"])).toEqual(HELD_BY_NAME);
    });

    it("each tool of the recorded list is registered by the extension that owns it, when that extension is on disk", async () => {
      await installedTools();
      const { GENERATED_CONNECTOR_MCP_MODULES, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
      const notRegistered: string[] = [];
      for (const name of heldByNameOnDisk(PINS.missing)) {
        const owner = OWNERS[name];
        const names = new Set(extensionRegistryModule.listExtensionMcpTools().filter((t) => t.packageName === owner).map((t) => t.name));
        const sourceDir = Object.values(STATIC_EXTENSION_MANIFEST).find((m) => m.packageName === owner)?.sourceDir;
        const connector = sourceDir ? GENERATED_CONNECTOR_MCP_MODULES[path.posix.basename(sourceDir)] : undefined;
        if (connector) {
          const factory = (await connector.load() as Record<string, unknown>)[connector.factory] as (o: object) => { registerCapabilities: (server: never) => unknown };
          await factory({ resolveActor: async () => ({ userId: undefined, orgId: undefined }) }).registerCapabilities(recordingServer((tool) => names.add(tool)));
        }
        if (!names.has(name)) notRegistered.push(`${owner}: ${name}`);
      }
      expect(notRegistered, `the extension no longer registers the tool: remove its entry from ${HELD_BY_NAME_FILE} and ${OWNER_FILE}`).toEqual([]);
    }, 300_000);

    it("the recorded list does not grow against the base branch", () => {
      const result = floorGuard.compareFloorWithBase({
        gate: "send-tools-held-by-name",
        floorPath: HELD_BY_NAME_FILE,
        headFloor: HELD_BY_NAME_LIST,
        parse: (text: string) => parseHeldByName(text),
        grown: (base: HeldByNameList, head: HeldByNameList) => {
          const known = new Set(base.entries.map((e) => e.name));
          return head.entries.filter((e) => !known.has(e.name)).map((e) => e.name).sort();
        },
        repoRoot: REPO_ROOT,
      });
      // The change that adds the list: its base holds no list and a test that does not read one.
      if (result.status === "unreadable" && result.ref) {
        const list = floorGuard.readFileAtBase(REPO_ROOT, result.ref, HELD_BY_NAME_FILE);
        const test = floorGuard.readFileAtBase(REPO_ROOT, result.ref, TEST_FILE);
        if (!list.ok && !/did not resolve/.test(list.reason ?? "") && test.ok && !test.text?.includes(path.basename(HELD_BY_NAME_FILE))) {
          // Here the base cannot be compared, and that is the whole of what is true: it holds no list, and its copy of this test names none.
          expect(result.status).toBe("unreadable");
          expect(list.reason, "the base holds no copy of the recorded list").toBe(`${HELD_BY_NAME_FILE} is not on the base "${result.ref}"`);
          expect(test.text, "the base's copy of this test does not read the list").not.toContain(path.basename(HELD_BY_NAME_FILE));
          expect(HELD_BY_NAME.length, "the list this change adds holds names").toBeGreaterThan(0);
          return;
        }
      }
      expect(result.ok, result.lines.join("\n")).toBe(true);
    });
  });
});

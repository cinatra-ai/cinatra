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
 * TOOLS HELD BY NAME. The boundary module still names some extension tools in
 * its set (cinatra#4515), because the installed version of their package does
 * not declare an outward effect yet. They stand in the recorded list beside
 * this file (send-tools-held-by-name.recorded.json), which only shrinks against
 * the base branch (scripts/audit/lib/floor-base-guard.mjs). With every pinned
 * extension on disk, each name of the list must be a tool an installed
 * extension registers.
 *
 * STATED LIMITS (not read): tools of an extension version other than the
 * pinned one; tools of external MCP toolboxes and of published agents; a
 * declaration that only a request context or an agent run's pinned version
 * would produce.
 */
import "server-only";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));
import { z } from "zod";

import { readDeclaredOutward } from "@cinatra-ai/mcp-server/capability-plan";
import * as auditModule from "../audit";
import * as augmentModule from "../inventory-augment";
import * as carveOutModule from "../carve-out";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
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

// The campaign send tools that change state. The core package that once
// defined them is deleted (cinatra#4856); the names stay in the boundary set.
const TRIGGER_EMAIL_SEND_MEMBERS = [
  "email_outreach_send_test_start",
  "email_outreach_send_initial_start",
  "email_outreach_send_initial_cancel",
  "email_outreach_system_jobs_initial_send_run",
  "email_outreach_system_process_due_follow_ups",
] as const;

// Core's own members of the set, each a primitive of the authorization inventory.
const CORE_MEMBERS = [
  // Messages.
  "email_test_delivery_run_send",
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

/** The recorded list of extension tools the boundary set holds by name; throws when the text is not one. */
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

const EXPECTED_MEMBERS: readonly string[] = [...TRIGGER_EMAIL_SEND_MEMBERS, ...CORE_MEMBERS, ...HELD_BY_NAME];

// Names this set leaves to later decisions; each keeps its current decision.
const KEPT_OUTSIDE_THE_SET = [
  "drupal_node_publish",
  "wordpress_site_tool_call",
  "dashboards_publish",
  "email_outreach_send_initial_status",
] as const;

// A classification for the members the host inventory does not list (the
// campaign send tools), so every member reaches the rule under test.
const FIXTURE_CLASSIFICATION = { resourceType: "agent_run", action: "execute", status: "enforced" } as const;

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
  return { pinned: pinned.length, missing };
})();
const MISSING_PINNED: readonly string[] = PINS.pinned > 0 ? PINS.missing : ["(the pin files name no extension)"];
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

/** The boot loader activates each extension once per run. */
let installedToolsRead: Promise<InstalledTool[]> | undefined;
const installedTools = () => (installedToolsRead ??= readInstalledTools());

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
        const real = realLookup(name);
        if (real) return real;
        return (TRIGGER_EMAIL_SEND_MEMBERS as readonly string[]).includes(name)
          ? { ...FIXTURE_CLASSIFICATION }
          : undefined;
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
    it.each(EXPECTED_MEMBERS)("answers %s with the named reason for an organisation member's run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: runMemberCtx(), delegatedRestricted: false });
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

    it.each(EXPECTED_MEMBERS)("answers %s with the named reason for a platform administrator's run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: runAdminCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: "platform_admin" }) }),
      );
    });

    it.each(EXPECTED_MEMBERS)("answers %s with the named reason when its classification status is unenforced", async (primitiveName) => {
      classificationOverride = { resourceType: "agent_run", action: "execute", status: "unenforced" };
      const d = await enforceMcpBoundary({ primitiveName, ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
    });

    it.each(EXPECTED_MEMBERS)("answers %s with the named reason when a carve-out is present for it", async (primitiveName) => {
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
        const d = await enforceMcpBoundary({ primitiveName, ctx: runMemberCtx(), delegatedRestricted: false });
        expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
        expect(auditSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ metadata: expect.objectContaining({ carveOut: true }) }),
        );
      } finally {
        carveSpy.mockRestore();
      }
    });

    it.each(EXPECTED_MEMBERS)("answers %s with the named reason when the run carries a scope ceiling", async (primitiveName) => {
      const d = await enforceMcpBoundary({
        primitiveName,
        ctx: { ...runMemberCtx(), oboCeiling: [{ tier: "user", id: "user-1" }, { tier: "organization", id: "org-1" }] },
        delegatedRestricted: false,
      });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
    });
  });

  describe("every tool of the outward-effect set is named in the boundary module", () => {
    // An outward-effect tool is an MCP primitive: only rows on the mcp road count (cinatra#4895).
    const inventoryNames = new Set(
      (inventory as { primitives: Array<{ primitiveName: string; road?: string }> }).primitives
        .filter((p) => p.road === "mcp")
        .map((p) => p.primitiveName),
    );

    it("holds exactly the listed members", () => {
      expect([...boundary.OUTWARD_EFFECT_TOOL_NAMES].sort()).toEqual([...EXPECTED_MEMBERS].sort());
    });

    it("holds the campaign send tools, though the core package that defined them is gone (cinatra#4856)", () => {
      const removedPackage = fileURLToPath(new URL("../../../../packages/trigger-email-send/", import.meta.url));
      expect(existsSync(`${removedPackage}package.json`)).toBe(false);
      expect(existsSync(`${removedPackage}src/mcp/metadata.ts`)).toBe(false);
      for (const name of TRIGGER_EMAIL_SEND_MEMBERS) expect(boundary.OUTWARD_EFFECT_TOOL_NAMES.has(name)).toBe(true);
    });

    it.each(CORE_MEMBERS)("holds %s, a core primitive of the authorization inventory", (name) => {
      expect(boundary.OUTWARD_EFFECT_TOOL_NAMES.has(name)).toBe(true);
      expect(inventoryNames.has(name)).toBe(true);
    });

    it.each(KEPT_OUTSIDE_THE_SET)("leaves %s outside the set", (name) => {
      expect(boundary.OUTWARD_EFFECT_TOOL_NAMES.has(name)).toBe(false);
      expect(boundary.needsRecordedDecision(name, runMemberCtx())).toBe(false);
    });

    it("applies to a member on a frame with a run id, and to no call outside that", () => {
      expect(boundary.needsRecordedDecision("agent_registry_publish", runMemberCtx())).toBe(true);
      expect(boundary.needsRecordedDecision("agent_registry_publish", personMemberCtx())).toBe(false);
      expect(boundary.needsRecordedDecision("agent_registry_publish", undefined)).toBe(false);
      expect(boundary.needsRecordedDecision("remote_server_send_message", runMemberCtx())).toBe(false);
    });
  });

  describe("a tool outside the set, and a call on a frame that carries no run, keep today's decision", () => {
    it.each(["crm_account_get", "dashboards_list"])("keeps the decision for %s on an agent run's frame", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: runMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: true });
    });

    it.each(EXPECTED_MEMBERS)("keeps the decision for %s on a person's own frame without a run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: personMemberCtx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: true });
    });

    it.each(EXPECTED_MEMBERS)("keeps the decision for %s on the delegated-chat perimeter without a run", async (primitiveName) => {
      const d = await enforceMcpBoundary({ primitiveName, ctx: personMemberCtx(), delegatedRestricted: true });
      expect(d).toEqual({ allowed: true });
    });
  });

  describe("the tools this leg keeps outside the set keep today's decision on an agent run's frame", () => {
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

    it("a tool name outside the set, such as an external tool server's tool, keeps its decision on an agent run's frame", async () => {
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

  describe("the extension tools the boundary set holds by name stand in the recorded list", () => {
    it("holds each name of the recorded list by name on a run's frame", () => {
      for (const name of HELD_BY_NAME) {
        expect(boundary.OUTWARD_EFFECT_TOOL_NAMES.has(name), name).toBe(true);
        expect(boundary.needsRecordedDecision(name, runMemberCtx()), name).toBe(true);
      }
    });

    it.skipIf(MISSING_PINNED.length > 0)(
      "with every pinned extension on disk, each name of the recorded list is a tool an installed extension registers",
      async () => {
        const registered = new Set((await installedTools()).map((t) => t.name));
        expect(HELD_BY_NAME.filter((name) => !registered.has(name)), `no installed extension registers the tool: remove it from ${HELD_BY_NAME_FILE}`).toEqual([]);
      },
      300_000,
    );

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

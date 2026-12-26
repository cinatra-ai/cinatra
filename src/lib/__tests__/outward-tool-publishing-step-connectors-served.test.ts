// THE CONNECTOR STAGE READS WHAT THE HOST SERVES, ON MADE-UP MODULES (cinatra#6422, second stage; epic cinatra#5056).
//
// The reading of scripts/audit/outward-tool-publishing-step-connectors-gate.mjs runs the host's own registration pass
// (`registerAllCapabilities`, src/lib/mcp-server.ts; the helper is helpers/served-connector-tool-statements.ts), so the host's
// own rules decide what is served. This file proves the two rules the reading must follow, on made-up connector modules and
// made-up registry registrations (the real pinned tree is read by outward-tool-publishing-step-connectors.test.ts):
//   1. A connector module may register a tool only for a signed-in actor: the host hands the module its trusted actor
//      resolver. The reading joins the registrations of every condition, so such a tool is read.
//   2. A registry registration under a name a module already claimed is skipped by the host: only the registration that is
//      served counts. A module's served `outward: "none"` tool is not outward because a shadowed registration says so, and a
//      module's served outward tool stays outward whatever a shadowed registration says.
import { describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { CONDITIONS, joined, readServedByCondition, type Actor } from "./helpers/served-connector-tool-statements";

const ACTOR_PKG = "@example-org/actor-connector";
const MODULE_PKG = "@example-org/module-connector";
const REGISTRY_PKG = "@example-org/registry-package";
const run = vi.hoisted(() => ({ actor: null as Actor, owner: undefined as string | undefined }));

vi.mock("@/lib/extension-host-actor", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveExtensionActorSummary: async () => run.actor,
}));

type Server = { registerTool: (name: string, config: unknown, handler: unknown) => void };
const handler = async () => ({});
const input = { inputSchema: z.object({}) };
const owned = (owner: string, register: (server: Server) => Promise<void> | void) => ({
  registerCapabilities: async (server: Server) => {
    run.owner = owner;
    try {
      await register(server);
    } finally {
      run.owner = undefined;
    }
  },
});

// The host hands every module factory the trusted actor resolver: these made-up modules consume it as a connector does.
vi.mock("@/lib/connector-mcp-registration.server", () => ({
  loadConnectorPrimitiveHandlers: async () => ({}),
  loadConnectorMcpModules: async (options?: { resolveActor?: () => Promise<{ userId?: string }> }) => [
    owned(ACTOR_PKG, async (server) => {
      const actor = await options?.resolveActor?.();
      if (actor?.userId) server.registerTool("example_actor_publish", { description: "x", outward: {} }, handler);
      server.registerTool("example_actor_read", { description: "x", outward: "none" }, handler);
    }),
    owned(MODULE_PKG, (server) => {
      server.registerTool("example_shadowed", { description: "x", outward: "none" }, handler);
      server.registerTool("example_served_outward", { description: "x", outward: {} }, handler);
    }),
  ],
}));

async function loadGate() {
  try {
    return (await import(pathToFileURL(path.join(__dirname, "..", "..", "..", "scripts/audit/outward-tool-publishing-step-connectors-gate.mjs")).href)) as {
      connectorOutwardTools: (reading: { extension: unknown[] }, core: ReadonlySet<string>) => Map<string, string[]>;
    };
  } catch (err) {
    expect.fail(`the outward tool publishing step check (connector stage) does not load: ${(err as Error)?.message ?? err}`);
  }
}

describe("the reading follows what the host serves", () => {
  it("joins the conditions of the actor resolver, and counts only the registration the host serves under a name", async () => {
    const gate = await loadGate();
    const boot = (await import("node:fs")).readFileSync(path.join(__dirname, "..", "..", "instrumentation.node.ts"), "utf8");
    for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    // Registry registrations: one under a name the module above serves as "none" (skipped by the host), one under a name the
    // module serves as outward (skipped), one under a name nothing else claims (replayed, so served).
    registerExtensionMcpTool(REGISTRY_PKG, { name: "example_shadowed", ...input, outward: {}, handler });
    registerExtensionMcpTool(REGISTRY_PKG, { name: "example_served_outward", ...input, outward: "none", handler });
    registerExtensionMcpTool(REGISTRY_PKG, { name: "example_replay_only", ...input, outward: {}, handler });
    try {
      const per = await readServedByCondition({ setActor: (a) => void (run.actor = a), moduleOwner: () => run.owner });
      const names = (label: string) => (per[label] ?? []).filter((t) => t.statement === "acts-outward").map((t) => t.name).sort();

      // 1. The actor-dependent registration is absent without an actor and present with one; the union holds it.
      expect(CONDITIONS.map((c) => c.label)).toEqual(Object.keys(per));
      expect(names("no actor")).toEqual(["example_replay_only", "example_served_outward"]);
      expect(names("a signed-in user without an organisation")).toEqual(["example_actor_publish", "example_replay_only", "example_served_outward"]);
      expect(names("a signed-in user in an organisation")).toEqual(["example_actor_publish", "example_replay_only", "example_served_outward"]);

      // 2. The shadowed registry registration is not served: the tool is the module's own and states "none"; the module's served
      // outward tool stays outward although the shadowed registration states "none".
      const all = joined(per);
      const states = (name: string) => [...new Set(all.filter((t) => t.name === name).map((t) => `${t.owner}: ${t.statement}`))];
      expect(states("example_shadowed")).toEqual([`${MODULE_PKG}: none`]);
      expect(states("example_served_outward")).toEqual([`${MODULE_PKG}: acts-outward`]);
      expect(states("example_replay_only")).toEqual([`${REGISTRY_PKG}: acts-outward`]);
      expect(states("example_actor_publish")).toEqual([`${ACTOR_PKG}: acts-outward`]);

      // What the rule judges: the shadowed name does not become outward; the served ones are, with their owners.
      expect([...gate.connectorOutwardTools({ extension: all }, new Set()).entries()].sort()).toEqual([
        ["example_actor_publish", [ACTOR_PKG]],
        ["example_replay_only", [REGISTRY_PKG]],
        ["example_served_outward", [MODULE_PKG]],
      ]);
    } finally {
      removeExtensionMcpToolsForPackage(REGISTRY_PKG);
    }
  }, 300_000);
});

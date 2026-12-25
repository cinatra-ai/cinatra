// A STEP THAT NAMES A TOOL A CONNECTOR STATES AS OUTWARD IS A PUBLISHING STEP (cinatra#6422,
// second stage; epic cinatra#5056).
//
// The test of record of scripts/audit/outward-tool-publishing-step-connectors-gate.mjs: the
// rule, the recorded list and the stated limits are written there. This file READS what the
// host serves and hands it to the rule. It boots the host's own registration in-process, as the
// check of cinatra#6423 does (src/lib/__tests__/extension-tools-state-outward.test.ts) and the
// tool-name border test do. A static reading of the connectors' files cannot see every
// registration: they register their tools in a loop over a handler map and spread the
// statement from a constant chosen by the tool's name, so only the registration the code
// really makes is read.
//   1. The boot wiring of src/instrumentation.node.ts (its `@/lib/register-*` imports) runs,
//      then the boot loader `loadStaticBundleExtensions` activates every extension of the
//      generated manifest: each `ctx.mcp.registerTool` registration enters the host registry.
//   2. The host's registration pass `registerAllCapabilities` (src/lib/mcp-server.ts) runs
//      against a recording server, so ITS precedence decides which registration is served (a
//      registry registration under a name a module already claimed is skipped). It runs once
//      for each condition of the host's trusted actor resolver (no actor; a signed-in user
//      without an organisation; a signed-in user in an organisation) and the registrations are
//      joined: a connector module may register a tool only for a signed-in actor.
//   3. Each served registration's statement is read by the host's one reader of the field,
//      `readOutwardStatement` (packages/mcp-server/src/capability-plan.ts). The owner of a
//      module's registration is the package whose manifest record has that module's folder;
//      the owner of a replayed registration is the package its provenance stamp names.
// A pack pinned only for development that is not on disk (the tree pruned to the required
// extensions) is not read; a pack of the required lock that is not on disk fails.
// Alone: `pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { CONDITIONS, joined, readServedByCondition, type Actor, type ReadTool } from "./helpers/served-connector-tool-statements";

// The boot loader's two lifecycle reads answer "every bundled record is live", as in the
// tool-name border test; nothing else of the loader is replaced.
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

// The host's trusted actor resolver answers with the condition under test; nothing else of it is replaced.
// `owners[i]` is the package of the i-th module the host's own loader returns, `owner` the one now registering.
const run = vi.hoisted(() => ({ actor: null as Actor, owners: [] as string[], owner: undefined as string | undefined }));
vi.mock("@/lib/extension-host-actor", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveExtensionActorSummary: async () => run.actor,
}));
// The host's own loader runs; each module it returns is wrapped so the reading knows which package is registering.
vi.mock("@/lib/connector-mcp-registration.server", async (importOriginal) => {
  const real = await importOriginal<{
    loadConnectorMcpModules: (o?: unknown) => Promise<{ registerCapabilities: (s: unknown) => unknown }[]>;
  }>();
  return {
    ...real,
    loadConnectorMcpModules: async (options?: unknown) =>
      (await real.loadConnectorMcpModules(options)).map((mod, i) => ({
        registerCapabilities: async (server: unknown) => {
          run.owner = run.owners[i];
          try {
            return await mod.registerCapabilities(server);
          } finally {
            run.owner = undefined;
          }
        },
      })),
  };
});

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";

type Reading = { extension: ReadTool[] };
type Judgement = { ok: boolean; lines: string[]; counts: Record<string, number> | null; found?: Map<string, string>; notRead?: string[] };
type Gate = {
  connectorOutwardTools: (reading: Reading, coreNames: ReadonlySet<string>) => Map<string, string[]>;
  runCheck: (o?: { repoRoot?: string; env?: NodeJS.ProcessEnv; reading?: Reading }) => Promise<Judgement>;
  REPO_ROOT: string;
};
type CoreReader = { readCoreOutwardTools: (root: string) => { outward: Set<string> } };
type RoadGate = { runCheck: (o: { repoRoot: string; env: NodeJS.ProcessEnv; addedTools: string[] }) => Judgement };

/** The rule, loaded inside each test, so a tree without it fails the test (and names the module). */
async function loadGate(): Promise<Gate> {
  try {
    return (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/outward-tool-publishing-step-connectors-gate.mjs")).href)) as unknown as Gate;
  } catch (err) {
    expect.fail(`the outward tool publishing step check (connector stage) does not load: ${(err as Error)?.message ?? err}`);
  }
}

/** The pinned packs (both pin files) that are not on disk, and the required ones among them. */
const PINS = await (async () => {
  const { loadDevExtensionPins } = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
    loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
  };
  const { missingPinnedExtensions } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as {
    missingPinnedExtensions: (names: string[], hasManifest: (scope: string, name: string) => boolean) => string[];
  };
  const pinned = [...loadDevExtensionPins(REPO_ROOT).keys()];
  const missing = missingPinnedExtensions(pinned, (scope, name) => existsSync(path.join(REPO_ROOT, "extensions", scope, name, "package.json")));
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")) as { packages?: { packageName?: string }[] };
  const required = new Set((lock.packages ?? []).map((p) => p.packageName));
  return { pinned: pinned.length, missing, missingRequired: missing.filter((n) => required.has(n)) };
})();

/** The package that owns a connector MCP module: the manifest record with an MCP module in the module's folder. */
function moduleOwner(slug: string, manifest: Record<string, { packageName: string; sourceDir: string | null; hasMcpModule?: boolean }>): string {
  const owners = Object.values(manifest).filter((r) => r.hasMcpModule && typeof r.sourceDir === "string" && path.posix.basename(r.sourceDir) === slug);
  if (owners.length !== 1) throw new Error(`the connector MCP module "${slug}" belongs to ${owners.length} manifest records; the reading needs exactly one`);
  return owners[0].packageName;
}

/** Boot as the host boots, then read what the host serves, per condition of the actor resolver. */
async function readAll(): Promise<Record<string, ReadTool[]>> {
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const failed = (await loadStaticBundleExtensions()).filter((r) => r.status === "failed");
  expect(failed.map((r) => r.packageName), "every installed extension activates").toEqual([]);

  // The package of each module the host's loader returns, in its order (a module whose optional pack is absent is skipped by
  // the loader, so it is skipped here).
  const { GENERATED_CONNECTOR_MCP_MODULES, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard");
  run.owners = [];
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const owner = moduleOwner(slug, STATIC_EXTENSION_MANIFEST as never);
    const ns = await entry.load();
    if (isDegradedExtensionLoad(ns)) {
      if (PINS.missing.includes(owner) && !PINS.missingRequired.includes(owner)) continue;
      throw new Error(`"${slug}": the pinned module did not load (${ns.reason})`);
    }
    run.owners.push(owner);
  }
  return readServedByCondition({ setActor: (a) => void (run.actor = a), moduleOwner: () => run.owner });
}

/** The boot loader activates each extension once per run. */
let readingRead: Promise<Record<string, ReadTool[]>> | undefined;
const byCondition = () => (readingRead ??= readAll());
const reading = async (): Promise<Reading> => ({ extension: joined(await byCondition()) });

describe("a step that names a tool a pinned connector states as outward is a publishing step (cinatra#6422, connector stage)", () => {
  it("has every pack of the required lock on disk", () => {
    expect(PINS.pinned, "the pin files name extensions").toBeGreaterThan(0);
    expect(PINS.missingRequired, `a pack of ${REQUIRED_LOCK} is not on disk: clone the extensions back first`).toEqual([]);
  });

  // red-first-expect: core-outward-tools.mjs
  it("reads the connectors' statements: the pinned connectors state some tools as outward, and core states none of those itself", async () => {
    const gate = await loadGate();
    const r = await reading();
    expect(r.extension.length, "the pinned extensions register tools (the reading is not empty)").toBeGreaterThan(0);
    const core = ((await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/core-outward-tools.mjs")).href)) as unknown as CoreReader).readCoreOutwardTools(REPO_ROOT).outward;
    // A tool a connector registers only for some actor shows as a difference between the conditions; none does at the pins.
    const per = await byCondition();
    const names = (label: string) => new Set((per[label] ?? []).map((t) => `${t.owner}: ${t.name}`));
    const everything = new Set(joined(per).map((t) => `${t.owner}: ${t.name}`));
    const byActor = [...everything].filter((n) => CONDITIONS.some((c) => !names(c.label).has(n))).sort();
    console.log(`[outward-tool-publishing-step-connectors] ${everything.size} served extension tool(s) over ${CONDITIONS.length} condition(s); ${byActor.length} register only under some: ${byActor.join(", ") || "none"}`);
    const tools = gate.connectorOutwardTools(r, core);
    // The full tree: the connectors state tools as outward, so a reading that finds none is broken. The tree pruned
    // to the required extensions holds no such connector.
    if (PINS.missing.length === 0) expect(tools.size, "the connectors state tools as outward (the reading finds some)").toBeGreaterThan(0);
    for (const name of tools.keys()) expect(core.has(name), `${name} is judged by the first stage`).toBe(false);
  }, 300_000);

  it("every step of a pinned agent that names such a tool is a publishing step or under one, or recorded with its issue (and, on a pull request's run, the list is held against the base)", async () => {
    const gate = await loadGate();
    const r = await gate.runCheck({ repoRoot: REPO_ROOT, env: process.env, reading: await reading() });
    const out = r.lines.join("\n");
    console.log(out);
    expect(r.ok, out).toBe(true);
    expect(r.counts?.agentsRead, out).toBeGreaterThan(0);
    expect(r.counts?.found, out).toBe(r.counts?.recorded);
    if ((r.notRead ?? []).length > 0) {
      // The required-only tree: every pack not read is pinned only for development and is reported as not read.
      const required = new Set(JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages.map((p: { packageName: string }) => p.packageName));
      expect((r.notRead ?? []).filter((n) => required.has(n)), out).toEqual([]);
    }
  }, 600_000);

  it("no call in core reaches such a tool without the one decision road (the check of cinatra#6424, over the connectors' tools)", async () => {
    const road = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/outward-call-decision-road-gate.mjs")).href)) as unknown as RoadGate;
    const connectorTools = [...new Set((await reading()).extension.filter((t) => t.statement === "acts-outward").map((t) => t.name))];
    const r = road.runCheck({ repoRoot: REPO_ROOT, env: process.env, addedTools: connectorTools });
    const out = r.lines.join("\n");
    console.log(out);
    expect(r.ok, out).toBe(true);
    expect(r.counts?.outwardTools, out).toBeGreaterThanOrEqual(connectorTools.length);
  }, 600_000);
});

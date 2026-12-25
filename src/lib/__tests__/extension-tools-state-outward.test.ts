// EVERY TOOL STATES WHETHER IT ACTS OUTWARD (cinatra#6423, first stage; epic cinatra#5056).
//
// The test of record of scripts/audit/tools-state-outward-gate.mjs: the rule, the
// recorded list and the stated limits are written there. This file READS: it boots the
// host's own registration in-process, as the tool-name border test
// (src/lib/__tests__/extension-border-tool-names.test.ts) and the outward census test
// (src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts) do, and hands the
// reading to the rule. A static reading of the extensions' files cannot see every
// registration: the pinned connectors register their tools in a loop over a handler
// map and spread the statement from a constant chosen by the tool's name, so only the
// registration the code really makes is read.
//   1. The boot wiring of src/instrumentation.node.ts (its `@/lib/register-*` imports)
//      runs, then the boot loader `loadStaticBundleExtensions` activates every extension
//      of the generated manifest: each `ctx.mcp.registerTool` registration is read from
//      the host registry (`listExtensionMcpTools`), owned by the package the host
//      recorded for it.
//   2. Each connector MCP module of the generated manifest
//      (`GENERATED_CONNECTOR_MCP_MODULES`) is built as the host builds it, and each
//      `registerTool(name, config, ...)` call is recorded, owned by the package whose
//      manifest record (`STATIC_EXTENSION_MANIFEST`) has that module's folder.
//   3. Each registration's statement is read by the host's one reader of the field,
//      `readOutwardStatement` (packages/mcp-server/src/capability-plan.ts): the same
//      reading the host's capability plan uses ("acts-outward", "none", "unstated").
//   4. Core's own tools: the host's MCP registration pass (`registerAllCapabilities`)
//      runs against a recording server. A registration is an extension's when a
//      connector MCP module makes it or when the host stamped it with an extension's
//      identity (the replay of the host registry); every other one is core's, also
//      when an extension registered the same name, which the pass then skips.
// A pack pinned only for development that is not on disk (the tree pruned to the
// required extensions) is not read; a pack of the required lock that is not on disk
// fails. Alone: `pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/extension-tools-state-outward.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { readOutwardStatement, readPrimitiveProvenance } from "@cinatra-ai/mcp-server/capability-plan";
import * as connectorModules from "@/lib/connector-mcp-registration.server";

// The boot loader's two lifecycle reads answer "every bundled record is live", as in
// the tool-name border test; nothing else of the loader is replaced.
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";

type Statement = "acts-outward" | "none" | "unstated";
/** One registration of an extension's tool: its owning package, its name and what it states. */
type ReadTool = { owner: string; name: string; statement: Statement };
/** What the reading returns: the extensions' registrations, and the statement of each of core's with its name (same order). */
type Reading = { extension: ReadTool[]; core: Statement[]; coreNames: string[] };
type OutwardStatusList = { items: string[]; core: number };
type Judgement = { ok: boolean; lines: string[]; counts: Record<string, number>; fresh: string[]; stale: string[] };
type Gate = {
  ISSUE: string;
  parseList: (text: string) => OutwardStatusList;
  listGrowth: (base: OutwardStatusList, head: OutwardStatusList) => string[];
  judge: (reading: Pick<Reading, "extension" | "core">, list: OutwardStatusList, notRead?: readonly string[]) => Judgement;
  readList: (repoRoot?: string) => OutwardStatusList;
  compareListWithBase: (o?: { repoRoot?: string }) => { ok: boolean; lines: string[] };
};

/** The rule, loaded inside each test, so a tree without it fails the test (and names the module). */
async function loadGate(): Promise<Gate> {
  try {
    return (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/tools-state-outward-gate.mjs")).href)) as unknown as Gate;
  } catch (err) {
    expect.fail(`the tools-state-outward check does not load: ${(err as Error)?.message ?? err}`);
  }
}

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

/** The registrations one connector MCP module makes, owned by `owner`. */
async function readModuleTools(owner: string, mod: { registerCapabilities: (server: never) => unknown }): Promise<ReadTool[]> {
  const tools: ReadTool[] = [];
  await mod.registerCapabilities(recordingServer((name, config) => tools.push({ owner, name, statement: readOutwardStatement(config).statement })));
  return tools;
}

/** The registrations in the host registry (`ctx.mcp.registerTool`), each owned by the package the host recorded. */
async function readRegistryTools(): Promise<ReadTool[]> {
  const { listExtensionMcpTools } = await import("@/lib/extension-mcp-registry");
  return listExtensionMcpTools().map((t) => ({ owner: t.packageName, name: t.name, statement: readOutwardStatement(t).statement }));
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

/** Boot as the host boots, then read every registration and its statement. */
async function readAll(): Promise<Reading> {
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const failed = (await loadStaticBundleExtensions()).filter((r) => r.status === "failed");
  expect(failed.map((r) => r.packageName), "every installed extension activates").toEqual([]);

  const extension = await readRegistryTools();
  const { GENERATED_CONNECTOR_MCP_MODULES, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard");
  const hostOptions = { resolveActor: async () => ({ userId: undefined as string | undefined, orgId: undefined as string | undefined }) };
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const owner = moduleOwner(slug, STATIC_EXTENSION_MANIFEST as never);
    const ns = await entry.load();
    if (isDegradedExtensionLoad(ns)) {
      if (PINS.missing.includes(owner) && !PINS.missingRequired.includes(owner)) continue;
      throw new Error(`"${slug}": the pinned module did not load (${ns.reason})`);
    }
    const factory = (ns as Record<string, unknown>)[entry.factory];
    if (typeof factory !== "function") throw new Error(`"${slug}": "${entry.factory}" is not an exported function`);
    extension.push(...(await readModuleTools(owner, factory(hostOptions) as { registerCapabilities: (s: never) => unknown })));
  }

  return { extension, ...(await readCoreTools()) };
}

type ConnectorModules = Awaited<ReturnType<typeof connectorModules.loadConnectorMcpModules>>;

/** The registrations of the host's own pass that are core's, by who makes each one, never by its name. `added`: made-up connector modules. */
async function readCoreTools(added: ConnectorModules = []): Promise<{ core: Statement[]; coreNames: string[] }> {
  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  const core: Statement[] = [];
  const coreNames: string[] = [];
  let inConnectorModule = false;
  const load = connectorModules.loadConnectorMcpModules;
  const spy = vi.spyOn(connectorModules, "loadConnectorMcpModules").mockImplementation(async (options) =>
    [...(await load(options)), ...added].map((mod) => ({
      registerCapabilities: async (server) => {
        inConnectorModule = true;
        try {
          await mod.registerCapabilities(server);
        } finally {
          inConnectorModule = false;
        }
      },
    })));
  try {
    await registerAllCapabilities(
      recordingServer((name, config) => {
        if (inConnectorModule || readPrimitiveProvenance(config).kind !== "absent") return;
        core.push(readOutwardStatement(config).statement);
        coreNames.push(name);
      }),
    );
    expect(spy, "the pass builds the connector MCP modules through the loader that is read here").toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
  return { core, coreNames };
}

/** The boot loader activates each extension once per run. */
let readingRead: Promise<Reading> | undefined;
const reading = () => (readingRead ??= readAll());

// ---------------------------------------------------------------------------
// The check over today's pins.
// ---------------------------------------------------------------------------

describe("every tool registration of a pinned extension states whether it acts outward (cinatra#6423)", () => {
  it("has every pack of the required lock on disk", () => {
    expect(PINS.pinned, "the pin files name extensions").toBeGreaterThan(0);
    expect(PINS.missingRequired, `a pack of ${REQUIRED_LOCK} is not on disk: clone the extensions back first`).toEqual([]);
  });

  it("finds no tool that states nothing beyond the recorded list, and no recorded tool that states it now", async () => {
    const gate = await loadGate();
    const r = await reading();
    expect(r.extension.length, "the pinned extensions register tools (the reading is not empty)").toBeGreaterThan(0);
    expect(r.core.length, "core registers tools (the reading is not empty)").toBeGreaterThan(0);
    const result = gate.judge(r, gate.readList(REPO_ROOT), PINS.missing);
    console.log(result.lines.join("\n"));
    expect(result.ok, result.lines.join("\n")).toBe(true);
  }, 300_000);

  it("reads a core tool as core's when an extension registers its name too, and an extension's tool never as core's", async () => {
    const { coreNames: before } = await reading();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const PKG = "@example-org/same-name-connector";
    const shared = before[0]!;
    for (const name of [shared, "example_org_same_name_other"]) {
      registerExtensionMcpTool(PKG, { name, inputSchema: z.object({}), handler: async () => ({}) });
    }
    try {
      const madeUpModule = {
        registerCapabilities: (server: { registerTool: (n: string, c: unknown, h: unknown) => void }) => {
          for (const name of [shared, "example_org_same_name_module"]) server.registerTool(name, { description: name }, async () => ({}));
        },
      };
      const { coreNames } = await readCoreTools([madeUpModule as never]);
      expect(coreNames).toEqual(before);
      expect(coreNames).toContain(shared);
    } finally {
      removeExtensionMcpToolsForPackage(PKG);
    }
  }, 300_000);

  /** Core's tools whose real registration states that they act outward. */
  const coreOutward = async () => {
    const r = await reading();
    return new Set(r.coreNames.filter((_, i) => r.core[i] === "acts-outward"));
  };
  const audit = async <T>(file: string): Promise<T> => {
    try {
      return (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit", file)).href)) as T;
    } catch (err) {
      return expect.fail(`${file} does not load: ${(err as Error)?.message ?? err}`);
    }
  };

  // red-first-expect: lib/core-outward-tools.mjs does not load
  it("the checks' reader of core's outward tools (scripts/audit/lib/core-outward-tools.mjs) reads as outward only core tools whose real registration states it", async () => {
    const reader = await audit<{ readCoreOutwardTools: (root: string) => { outward: Set<string>; unresolved: Set<string> } }>("lib/core-outward-tools.mjs");
    const registered = await coreOutward();
    expect(registered.size).toBeGreaterThan(0);
    const { outward, unresolved } = reader.readCoreOutwardTools(REPO_ROOT);
    const notSeen = [...registered].filter((name) => !outward.has(name)).sort();
    console.log(`[core-outward-tools] ${registered.size} core tool(s) state it at registration; read from the source ${outward.size}, unresolved there ${unresolved.size}; judged by the registration pass only: ${notSeen.join(", ") || "none"}`);
    expect([...outward].filter((name) => !registered.has(name)), "read as outward from the source, but the registration does not state it").toEqual([]);
  }, 300_000);

  it("the checks that read core's source also pass over the names the real registration pass yields", async () => {
    type Judged = { ok: boolean; lines: string[]; counts: { outwardTools: number } | null };
    const outwardNames = await coreOutward();
    const o = { repoRoot: REPO_ROOT, env: process.env };
    const steps = await audit<{ runCheck: (o: object) => Promise<Judged> }>("outward-tool-publishing-step-gate.mjs");
    const inputs = await audit<{ runCheck: (o: object) => Promise<Judged> }>("input-step-before-outward-step-gate.mjs");
    const road = await audit<{ runCheck: (o: object) => Judged }>("outward-call-decision-road-gate.mjs");
    for (const r of [await steps.runCheck({ ...o, outwardNames }), await inputs.runCheck({ ...o, outwardNames }), road.runCheck({ ...o, addedTools: [...outwardNames] })]) {
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts?.outwardTools, r.lines.join("\n")).toBeGreaterThanOrEqual(outwardNames.size);
    }
  }, 600_000);

  it("the recorded list does not grow against the base branch", async () => {
    const gate = await loadGate();
    const result = gate.compareListWithBase({ repoRoot: REPO_ROOT });
    expect(result.ok, result.lines.join("\n")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The rule, on made-up tools.
// ---------------------------------------------------------------------------

describe("the rule on made-up tools", () => {
  const PKG = "@example-org/outward-status-connector";
  const ISSUE = "cinatra#6423";
  const tool = (name: string, statement: Statement, owner = PKG): ReadTool => ({ owner, name, statement });
  const emptyList: OutwardStatusList = { items: [], core: 0 };

  it("reads a made-up extension's registrations in the host registry, names the one that states nothing with its extension, and passes the two that state it", async () => {
    const gate = await loadGate();
    await reading();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const handler = async () => ({});
    registerExtensionMcpTool(PKG, { name: "example_org_status_silent", inputSchema: z.object({}), handler });
    registerExtensionMcpTool(PKG, { name: "example_org_status_sends", inputSchema: z.object({}), outward: {}, handler });
    registerExtensionMcpTool(PKG, { name: "example_org_status_reads", inputSchema: z.object({}), outward: "none", handler });
    try {
      const mine = (await readRegistryTools()).filter((t) => t.owner === PKG).sort((a, b) => a.name.localeCompare(b.name));
      expect(mine).toEqual([tool("example_org_status_reads", "none"), tool("example_org_status_sends", "acts-outward"), tool("example_org_status_silent", "unstated")]);
      const result = gate.judge({ extension: mine, core: [] }, emptyList);
      expect(result.ok).toBe(false);
      expect(result.fresh).toEqual([`${PKG}: example_org_status_silent`]);
      expect(result.lines.join("\n")).toContain(`  + ${PKG}: example_org_status_silent`);
    } finally {
      removeExtensionMcpToolsForPackage(PKG);
    }
  }, 300_000);

  it("reads a made-up connector MCP module's registrations the same way", async () => {
    const gate = await loadGate();
    const mod = {
      registerCapabilities: (server: { registerTool: (n: string, c: unknown, h: unknown) => void }) => {
        for (const [name, extra] of [["example_org_mod_silent", {}], ["example_org_mod_sends", { outward: { subject: { artifactId: "a", representationRevisionId: "r" } } }], ["example_org_mod_reads", { outward: "none" }]] as const) {
          server.registerTool(name, { description: name, ...extra }, async () => ({}));
        }
      },
    };
    const tools = await readModuleTools(PKG, mod as never);
    expect(tools).toEqual([tool("example_org_mod_silent", "unstated"), tool("example_org_mod_sends", "acts-outward"), tool("example_org_mod_reads", "none")]);
    expect(gate.judge({ extension: tools, core: [] }, emptyList).fresh).toEqual([`${PKG}: example_org_mod_silent`]);
  });

  it("passes a tool that states it acts outward and a tool that states it does not", async () => {
    const gate = await loadGate();
    expect(gate.judge({ extension: [tool("a_sends", "acts-outward"), tool("a_reads", "none")], core: [] }, emptyList).ok).toBe(true);
  });

  it("fails a tool registered on both extension roads when one of its registrations states nothing", async () => {
    const gate = await loadGate();
    const result = gate.judge({ extension: [tool("a_both", "none"), tool("a_both", "unstated")], core: [] }, emptyList);
    expect(result.fresh).toEqual([`${PKG}: a_both`]);
    expect(result.counts.extensionTools).toBe(1);
  });

  it("reads `false` and other near misses of \"none\" as acting outward, never as nothing stated", () => {
    for (const outward of [false, "None", " none", true, "yes"]) expect(readOutwardStatement({ outward }).statement).toBe("acts-outward");
    expect(readOutwardStatement({ outward: undefined }).statement).toBe("unstated");
    expect(readOutwardStatement({ outward: null }).statement).toBe("unstated");
  });

  it("passes a recorded tool that states nothing, and fails it once it states, until its entry is removed", async () => {
    const gate = await loadGate();
    const list: OutwardStatusList = { items: [`${PKG}: a_silent`], core: 0 };
    expect(gate.judge({ extension: [tool("a_silent", "unstated")], core: [] }, list).ok).toBe(true);
    const stated = gate.judge({ extension: [tool("a_silent", "none")], core: [] }, list);
    expect(stated.ok).toBe(false);
    expect(stated.stale).toEqual([`${PKG}: a_silent`]);
    expect(stated.lines.join("\n")).toContain("(states it now)");
    expect(gate.judge({ extension: [tool("a_silent", "none")], core: [] }, emptyList).ok).toBe(true);
  });

  it("fails a recorded entry whose tool is gone until it is removed", async () => {
    const gate = await loadGate();
    const list: OutwardStatusList = { items: [`${PKG}: a_gone`], core: 0 };
    const result = gate.judge({ extension: [], core: [] }, list);
    expect(result.ok).toBe(false);
    expect(result.stale).toEqual([`${PKG}: a_gone`]);
    expect(result.lines.join("\n")).toContain("(no longer registered)");
  });

  it("does not judge the recorded items of a pack that is not on disk", async () => {
    const gate = await loadGate();
    const list: OutwardStatusList = { items: [`${PKG}: a_silent`], core: 0 };
    expect(gate.judge({ extension: [], core: [] }, list, [PKG]).ok).toBe(true);
    expect(gate.judge({ extension: [], core: [] }, list, ["@example-org/other"]).ok).toBe(false);
  });

  it("holds core's count of registrations that state nothing equal to the recorded count", async () => {
    const gate = await loadGate();
    const list: OutwardStatusList = { items: [], core: 2 };
    expect(gate.judge({ extension: [], core: ["unstated", "unstated", "none"] }, list).ok).toBe(true);
    expect(gate.judge({ extension: [], core: ["unstated", "unstated", "unstated"] }, list).lines.join("\n")).toContain("the list records 2");
    expect(gate.judge({ extension: [], core: ["unstated", "acts-outward"] }, list).lines.join("\n")).toContain("lower \"core.unstated\"");
  });

  it("parses only a sorted list of distinct items, each with an issue, and core's count with its issue", async () => {
    const gate = await loadGate();
    const text = (unstated: unknown, core: unknown = { unstated: 0, issue: ISSUE }) => JSON.stringify({ unstated, core });
    expect(gate.parseList(text([{ item: "@a/b: t1", issue: ISSUE }, { item: "@a/b: t2", issue: ISSUE }]))).toEqual({ items: ["@a/b: t1", "@a/b: t2"], core: 0 });
    expect(() => gate.parseList(text([{ item: "@a/b: t2", issue: ISSUE }, { item: "@a/b: t1", issue: ISSUE }]))).toThrow(/not sorted/);
    expect(() => gate.parseList(text([{ item: "@a/b: t1", issue: ISSUE }, { item: "@a/b: t1", issue: ISSUE }]))).toThrow(/twice/);
    expect(() => gate.parseList(text([{ item: "@a/b: t1" }]))).toThrow(/names no issue/);
    expect(() => gate.parseList(text([{ item: "t1", issue: ISSUE }]))).toThrow(/names no item/);
    expect(() => gate.parseList(text([], { unstated: -1, issue: ISSUE }))).toThrow(/whole number/);
    expect(() => gate.parseList(text([], { unstated: 1 }))).toThrow(/names no issue/);
  });

  it("counts a new item and a higher core count as growth against the base", async () => {
    const gate = await loadGate();
    const base: OutwardStatusList = { items: ["@a/b: t1"], core: 3 };
    expect(gate.listGrowth(base, { items: ["@a/b: t1"], core: 3 })).toEqual([]);
    expect(gate.listGrowth(base, { items: [], core: 1 })).toEqual([]);
    expect(gate.listGrowth(base, { items: ["@a/b: t1", "@a/b: t2"], core: 4 })).toEqual(["@a/b: t2 (the base does not hold it)", "core: 4 unstated (the base records 3)"]);
  });
});

// EVERY MCP TOOL DECLARES THE FIVE MARKINGS (cinatra#6423; epic cinatra#5056).
//
// The test of record of scripts/audit/tool-markings-gate.mjs: the rule, the recorded list
// and the stated limits are written there and in scripts/audit/tool-markings-gate.md. This
// file READS: it boots the host's own registration in-process, as the tool-name border test
// (src/lib/__tests__/extension-border-tool-names.test.ts) does, and hands the reading to the
// rule. A static reading of the extensions' files cannot see every registration: the pinned
// connectors register their tools in a loop over a handler map, so only the registration the
// code really makes is read.
//   1. The boot wiring of src/instrumentation.node.ts (its `@/lib/register-*` imports) runs,
//      then the boot loader `loadStaticBundleExtensions` activates every extension of the
//      generated manifest: each `ctx.mcp.registerTool` registration is read from the host
//      registry (`listExtensionMcpTools`), owned by the package the host recorded for it.
//   2. Each connector MCP module of the generated manifest (`GENERATED_CONNECTOR_MCP_MODULES`)
//      is built as the host builds it, and each `registerTool(name, config, ...)` call is
//      recorded, owned by the package whose manifest record (`STATIC_EXTENSION_MANIFEST`) has
//      that module's folder. The host hands each module its trusted actor resolver, and a
//      module may register a tool only for a signed-in person or with markings that depend
//      on the person: each module is built and read once for every condition of that
//      resolver (`CONDITIONS` of the connector census helper: no actor, a signed-in user
//      without an organisation, a signed-in user in an organisation), and the registrations
//      of all conditions are joined.
//   3. Core's own tools: the host's MCP registration pass (`registerAllCapabilities`) runs
//      against a recording server with no connector MCP module and no extension registration,
//      so every registration it makes is core's, owned by the root package.
//   4. Core's two forms the pass does not give a recording server: the tool of each published
//      agent (`registerPublishedAgentTools`, read with three made-up published agents in place
//      of the instance's store) and the built-ins the runtime server registers after the pass
//      (read from the built server's own registrations).
// Each registration's `annotations` is read by the rule's `readMarkings`. A pack pinned only
// for development that is not on disk (the tree pruned to the required extensions) is not
// read; a pack of the required lock that is not on disk fails.
// Alone: `pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/tool-markings-gate.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { BUILTIN_TOOL_MODEL_FACING_NAMES, READ_ONLY_STEP_BUILTIN_TOOLS, restrictStepToolOffers, withoutBuiltinToolNames } from "../../../packages/llm/src/index";
import { CONDITIONS } from "./helpers/served-connector-tool-statements";

// The boot loader's two lifecycle reads answer "every bundled record is live", as in the
// tool-name border test; nothing else of the loader is replaced.
// The root config maps this package to one of its small modules, without the cut of the built-in names.
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withoutBuiltinToolNames: (names: string[]) => withoutBuiltinToolNames(names),
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

// The two extension roads of the registration pass can be closed, so that core's registrations
// are read in a pass of their own.
const corePass = vi.hoisted(() => ({ alone: false }));
vi.mock("@/lib/extension-mcp-registry", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/extension-mcp-registry")>();
  return { ...real, listExtensionMcpTools: () => (corePass.alone ? [] : real.listExtensionMcpTools()) };
});
vi.mock("@/lib/connector-mcp-registration.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/connector-mcp-registration.server")>();
  return {
    ...real,
    loadConnectorMcpModules: async (...args: Parameters<typeof real.loadConnectorMcpModules>) =>
      corePass.alone ? [] : real.loadConnectorMcpModules(...args),
  };
});

// The published agents of an instance live in its database: three made-up ones stand for
// them, so the registration each published agent gets is read.
vi.mock("../../../packages/agents/src/store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPublishedAgentTemplates: async () => [
    { id: "made-up-1", packageName: "@example-org/first-agent", name: "First made-up agent", description: null, packageVersion: "1.0.0", origin: null },
    { id: "made-up-2", packageName: "@example-org/second-agent", name: "", description: "A made-up agent without a name.", packageVersion: "1.0.0", origin: null },
    { id: "made-up-3", packageName: "@example-org/third-agent", name: "   ", description: "A made-up agent with a blank name.", packageVersion: "1.0.0", origin: null },
  ],
}));

const PUBLISHED_AGENT_TOOLS = ["example-org_first-agent", "example-org_second-agent", "example-org_third-agent"];
const BUILTIN_TOOLS = ["system_screen_lookup"];

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const CORE_OWNER = (JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { name: string }).name;

/** One registration: its owning package, its name and the config it was registered with. */
type ReadTool = { owner: string; name: string; config: unknown };
type MarkingsList = { items: string[] };
type Judgement = {
  ok: boolean;
  lines: string[];
  counts: Record<string, number>;
  fresh: string[];
  stale: string[];
  readsAndWrites: string[];
  varies: string[];
};
type Gate = {
  ISSUE: string;
  MARKINGS: readonly string[];
  snapshotMarkings: (config: unknown) => unknown;
  readMarkings: (config: unknown) => { missing: string[]; readsAndWrites: boolean };
  parseList: (text: string) => MarkingsList;
  listGrowth: (base: MarkingsList, head: MarkingsList) => string[];
  judge: (reading: readonly ReadTool[], list: MarkingsList, notRead?: readonly string[]) => Judgement;
  readList: (repoRoot?: string) => MarkingsList;
  compareListWithBase: (o?: { repoRoot?: string; env?: Record<string, string> }) => { ok: boolean; lines: string[] };
};

/** The rule, loaded inside each test, so a tree without it fails the test (and names the module). */
async function loadGate(): Promise<Gate> {
  try {
    return (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/tool-markings-gate.mjs")).href)) as unknown as Gate;
  } catch (err) {
    expect.fail(`the tool-markings check does not load: ${(err as Error)?.message ?? err}`);
  }
}

/** A server that records each `registerTool(name, config, ...)` call and accepts every other call. */
function recordingServer(snapshotMarkings: Gate["snapshotMarkings"], onTool: (name: string, config: unknown) => void): never {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "registerTool") return (name: string, config: unknown) => void onTool(name, snapshotMarkings(config));
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  ) as never;
}

/** The registrations one connector MCP module makes, owned by `owner`. */
async function readModuleTools(owner: string, mod: { registerCapabilities: (server: never) => unknown }): Promise<ReadTool[]> {
  const tools: ReadTool[] = [];
  const gate = await loadGate();
  await mod.registerCapabilities(recordingServer(gate.snapshotMarkings, (name, config) => tools.push({ owner, name, config })));
  return tools;
}

/** What `src/lib/mcp-server.ts` hands a connector MCP module factory: the host's trusted actor resolver. */
type ModuleHostOptions = { resolveActor: () => Promise<{ userId: string | undefined; orgId: string | undefined }> };
type ModuleFactory = (hostOptions: ModuleHostOptions) => { registerCapabilities: (server: never) => unknown };

/**
 * Build and read one connector MCP module once per condition of the host's trusted actor resolver, answered as
 * `src/lib/mcp-server.ts` maps it (`userId`, `orgId`), owned by `owner`; the registrations of all conditions are joined.
 */
async function readModuleToolsAcrossActors(owner: string, factory: ModuleFactory): Promise<ReadTool[]> {
  const tools: ReadTool[] = [];
  for (const { actor } of CONDITIONS) {
    const hostOptions: ModuleHostOptions = { resolveActor: async () => ({ userId: actor?.userId ?? undefined, orgId: actor?.organizationId ?? undefined }) };
    tools.push(...(await readModuleTools(owner, factory(hostOptions))));
  }
  return tools;
}

/** The registrations in the host registry (`ctx.mcp.registerTool`), each owned by the package the host recorded. */
async function readRegistryTools(): Promise<ReadTool[]> {
  const { listExtensionMcpTools } = await import("@/lib/extension-mcp-registry");
  return listExtensionMcpTools().map((t) => ({ owner: t.packageName, name: t.name, config: t }));
}

/** The pinned packs (both pin files) that are not on disk, and the required ones among them. */
const PINS = await (async () => {
  const { loadDevExtensionPins } = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
    loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
  };
  const { pinnedExtensionsNotOnDisk } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as {
    pinnedExtensionsNotOnDisk: (repoRoot: string, names: string[]) => string[];
  };
  const pinned = [...loadDevExtensionPins(REPO_ROOT).keys()];
  const missing = pinnedExtensionsNotOnDisk(REPO_ROOT, pinned);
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

/**
 * Core's registrations, read apart from every extension's: the host's registration pass with no
 * connector MCP module and no extension registration, the tool of each published agent and the
 * runtime server's built-ins. Each of them is core's, whatever its name.
 */
async function readCoreTools(): Promise<ReadTool[]> {
  const gate = await loadGate();
  const tools: ReadTool[] = [];
  const server = () => recordingServer(gate.snapshotMarkings, (name, config) => tools.push({ owner: CORE_OWNER, name, config }));

  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  corePass.alone = true;
  try {
    await registerAllCapabilities(server());
  } finally {
    corePass.alone = false;
  }

  const { registerPublishedAgentTools } = await import("../../../packages/agents/src/mcp/agent-tools-registry");
  await registerPublishedAgentTools(server(), { getLiveAgentPackageNames: async () => null });

  // A runtime server built without any registration holds its built-ins only.
  const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
  const runtime = await createMcpRuntimeServer({ name: "tool-markings-reading", version: "0.0.0", toolPolicyMode: "unrestricted" });
  const builtins = (runtime as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
  for (const [name, config] of Object.entries(builtins)) tools.push({ owner: CORE_OWNER, name, config });
  return tools;
}

/** Every registration of a booted host: the extensions' on their two roads, then core's. */
async function readRegistrations(): Promise<{ tools: ReadTool[]; core: number }> {
  const tools = await readRegistryTools();
  const { GENERATED_CONNECTOR_MCP_MODULES, STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard");
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const owner = moduleOwner(slug, STATIC_EXTENSION_MANIFEST as never);
    const ns = await entry.load();
    if (isDegradedExtensionLoad(ns)) {
      if (PINS.missing.includes(owner) && !PINS.missingRequired.includes(owner)) continue;
      throw new Error(`"${slug}": the pinned module did not load (${ns.reason})`);
    }
    const factory = (ns as Record<string, unknown>)[entry.factory];
    if (typeof factory !== "function") throw new Error(`"${slug}": "${entry.factory}" is not an exported function`);
    tools.push(...(await readModuleToolsAcrossActors(owner, factory as ModuleFactory)));
  }

  const core = await readCoreTools();
  return { tools: [...tools, ...core], core: core.length };
}

/** Boot as the host boots, then read every registration and its config. */
async function readAll(): Promise<{ tools: ReadTool[]; core: number }> {
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const failed = (await loadStaticBundleExtensions()).filter((r) => r.status === "failed");
  expect(failed.map((r) => r.packageName), "every installed extension activates").toEqual([]);

  return readRegistrations();
}

/** The markings core declares for one of its tools; an extension's tool of the same name is not read. */
const coreDeclares = (tools: readonly ReadTool[], name: string) =>
  (tools.find((t) => t.owner === CORE_OWNER && t.name === name)?.config as { annotations?: unknown } | undefined)?.annotations;

/** The boot loader activates each extension once per run. */
let readingRead: Promise<{ tools: ReadTool[]; core: number }> | undefined;
const reading = () => (readingRead ??= readAll());

// ---------------------------------------------------------------------------
// The check over today's pins and core.
// ---------------------------------------------------------------------------

describe("every MCP tool registration declares the five markings (cinatra#6423)", () => {
  it("has every pack of the required lock on disk", () => {
    expect(PINS.pinned, "the pin files name extensions").toBeGreaterThan(0);
    expect(PINS.missingRequired, `a pack of ${REQUIRED_LOCK} is not on disk: clone the extensions back first`).toEqual([]);
  });

  it("finds no tool without the markings beyond the recorded list, no tool marked as both a read and a write, and no recorded tool that declares them now", async () => {
    const gate = await loadGate();
    const r = await reading();
    expect(r.tools.length - r.core, "the pinned extensions register tools (the reading is not empty)").toBeGreaterThan(0);
    expect(r.core, "core registers tools (the reading is not empty)").toBeGreaterThan(0);
    const result = gate.judge(r.tools, gate.readList(REPO_ROOT), PINS.missing);
    console.log(result.lines.join("\n"));
    expect(result.ok, result.lines.join("\n")).toBe(true);
  }, 300_000);

  // red-first-expect: listAgentRunServedReadOnlyToolNames is not a function
  it("offers an agent run only marked reads that neither act outward nor share a built-in name", async () => {
    const booted = await reading();
    const { listAgentRunServedReadOnlyToolNames, registerAllCapabilities } = await import("@/lib/mcp-server");
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const { readOutwardStatement } = await import("@cinatra-ai/mcp-server/capability-plan");
    // No run row to read here: an empty id gives every extension tool at its default version.
    const verifiedAgentRunId = "";
    // Today no installed tool is marked as reading and states that it acts outward, so a made-up pack brings one.
    const pack = "@example-org/offer-connector";
    const read = { inputSchema: z.object({}), annotations: { readOnlyHint: true }, handler: async () => ({}) };
    registerExtensionMcpTool(pack, { ...read, name: "example_org_looks_up" });
    registerExtensionMcpTool(pack, { ...read, name: "example_org_sends", outward: {} });
    // A marked read under every name that a built-in has for the model.
    const builtinNames = new Set(Object.values(BUILTIN_TOOL_MODEL_FACING_NAMES).flat());
    for (const name of builtinNames) registerExtensionMcpTool(pack, { ...read, name });
    try {
      const offered = await listAgentRunServedReadOnlyToolNames(verifiedAgentRunId);

      // The same run's registrations, recorded apart from the plan that the offer is made from.
      const { snapshotMarkings } = await loadGate();
      const recorded = new Map<string, unknown[]>();
      const record = (name: string, config: unknown) => recorded.set(name, [...(recorded.get(name) ?? []), config]);
      await registerAllCapabilities(
        recordingServer((config) => Object.assign({ statement: readOutwardStatement(config).statement }, snapshotMarkings(config)), record),
        { verifiedAgentRunId },
      );
      // The runtime server brings its own tools beside the registration pass.
      for (const { owner, name, config } of booted.tools) if (owner === CORE_OWNER && BUILTIN_TOOLS.includes(name)) record(name, config);
      const reads = [...recorded].filter(([name, configs]) => !builtinNames.has(name) && configs.every((config) => {
        const { annotations, statement } = config as { annotations?: { readOnlyHint?: unknown }; statement?: string };
        return annotations?.readOnlyHint === true && statement !== "acts-outward";
      }));
      expect(offered).toEqual(reads.map(([name]) => name).sort());
      // Both sides hold reads of core and of an extension, and the recording holds each kind that must stay out.
      expect(offered).toEqual(expect.arrayContaining(["artifact_representation_get", "example_org_looks_up"]));
      for (const left of ["objects_save", "objects_delete", "artifacts_tombstone", "example_org_sends", ...builtinNames]) {
        expect([...recorded.keys()], left).toContain(left);
        expect(offered).not.toContain(left);
      }
      // With this offer the skill reader and the web search stay beside Cinatra's own server; what runs code or touches files goes.
      const own = { type: "mcp", serverLabel: "cinatra", serverUrl: "https://cinatra.example.invalid/api/mcp", allowedTools: [...recorded.keys()] };
      const builtins = (["shell", "container_skills", "web_search", "sandbox_execution"] as const).map((type) => ({ type, skills: [] }));
      const kept = restrictStepToolOffers([...builtins, own] as never, {
        kind: "declared", tools: offered, builtinTools: READ_ONLY_STEP_BUILTIN_TOOLS, ownServer: (server) => server === (own as never),
      });
      expect(kept).toEqual([builtins[0], builtins[2], { ...own, allowedTools: own.allowedTools.filter((name) => offered.includes(name)) }]);
    } finally {
      removeExtensionMcpToolsForPackage(pack);
    }
  }, 300_000);

  it("reads the tool of each published agent and the runtime server's built-ins, and every one declares the five markings", async () => {
    const gate = await loadGate();
    const r = await reading();
    for (const name of [...PUBLISHED_AGENT_TOOLS, ...BUILTIN_TOOLS]) {
      const registrations = r.tools.filter((t) => t.owner === CORE_OWNER && t.name === name);
      expect(registrations.length, `${name} is read`).toBeGreaterThan(0);
      for (const t of registrations) expect(gate.readMarkings(t.config).missing, name).toEqual([]);
    }
    // The values: a published agent's tool starts a run of the agent, whose steps can
    // change stored data and call other systems; the screen lookup only reads.
    const declared = (name: string) => coreDeclares(r.tools, name);
    const agentRun = (title: string) => ({ title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(declared("example-org_first-agent")).toStrictEqual(agentRun("First made-up agent"));
    expect(declared("example-org_second-agent")).toStrictEqual(agentRun("example-org_second-agent"));
    expect(declared("example-org_third-agent")).toStrictEqual(agentRun("example-org_third-agent"));
    expect(declared("system_screen_lookup")).toStrictEqual({ title: "Screen lookup", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  }, 300_000);

  it("the recorded list holds no tool of core", async () => {
    const gate = await loadGate();
    expect(gate.readList(REPO_ROOT).items.filter((i) => i.startsWith(`${CORE_OWNER}: `))).toEqual([]);
  });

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
  const PKG = "@example-org/markings-connector";
  const ISSUE = "cinatra#6423";
  const reads = { title: "Read a record", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const writes = { title: "Write a record", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const tool = (name: string, annotations?: unknown, owner = PKG): ReadTool => ({ owner, name, config: annotations === undefined ? { description: name } : { description: name, annotations } });
  const emptyList: MarkingsList = { items: [] };

  it("fails a made-up tool that misses one of the five markings, for each marking, and names what it misses", async () => {
    const gate = await loadGate();
    expect(gate.MARKINGS).toEqual(["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]);
    for (const marking of gate.MARKINGS) {
      const annotations: Record<string, unknown> = { ...reads };
      delete annotations[marking];
      const result = gate.judge([tool("example_org_misses", annotations)], emptyList);
      expect(result.ok, marking).toBe(false);
      expect(result.fresh).toEqual([`${PKG}: example_org_misses`]);
      expect(result.lines.join("\n")).toContain(`  + ${PKG}: example_org_misses (misses ${marking})`);
    }
  });

  it("fails a made-up tool without annotations, and one whose markings have the wrong form", async () => {
    const gate = await loadGate();
    expect(gate.readMarkings({ description: "x" }).missing).toEqual([...gate.MARKINGS]);
    expect(gate.readMarkings({ annotations: null }).missing).toEqual([...gate.MARKINGS]);
    expect(gate.readMarkings(undefined).missing).toEqual([...gate.MARKINGS]);
    expect(gate.readMarkings({ annotations: { ...reads, title: "  " } }).missing).toEqual(["title"]);
    expect(gate.readMarkings({ annotations: { ...reads, readOnlyHint: "true", openWorldHint: 1 } }).missing).toEqual(["readOnlyHint", "openWorldHint"]);
    const unreadable = { get annotations(): unknown { throw new Error("unreadable"); } };
    expect(gate.readMarkings(unreadable).missing).toEqual([...gate.MARKINGS]);
  });

  it("passes a made-up tool with all five markings that reads, and one that writes", async () => {
    const gate = await loadGate();
    const result = gate.judge([tool("example_org_reads", reads), tool("example_org_writes", writes)], emptyList);
    expect(result.ok, result.lines.join("\n")).toBe(true);
    expect(result.counts).toMatchObject({ tools: 2, marked: 2, unmarked: 0 });
  });

  it("fails a made-up tool marked as both a read and a write, even when the list holds it", async () => {
    const gate = await loadGate();
    const both = { ...reads, destructiveHint: true };
    const result = gate.judge([tool("example_org_both", both)], emptyList);
    expect(result.ok).toBe(false);
    expect(result.readsAndWrites).toEqual([`${PKG}: example_org_both`]);
    expect(result.lines.join("\n")).toContain(`  ! ${PKG}: example_org_both`);
    // Partly marked and listed: the list does not cover a read that is also a write.
    const partly = { readOnlyHint: true, destructiveHint: true };
    const listed = gate.judge([tool("example_org_both", partly)], { items: [`${PKG}: example_org_both`] });
    expect(listed.ok).toBe(false);
    expect(listed.fresh).toEqual([]);
    expect(listed.readsAndWrites).toEqual([`${PKG}: example_org_both`]);
  });

  it("takes only a base that lists neither the check nor its list as their introduction", async () => {
    const gate = await loadGate();
    const root = mkdtempSync(path.join(tmpdir(), "markings-list-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" });
    const files = ["scripts/audit/tool-markings-gate.mjs", "scripts/audit/tool-markings-gate.recorded.json"];
    const write_ = (items: string[]) => {
      mkdirSync(path.join(root, "scripts", "audit"), { recursive: true });
      writeFileSync(path.join(root, files[0]), "// the check\n");
      writeFileSync(path.join(root, files[1]), JSON.stringify({ unmarked: items.map((item) => ({ item, issue: "cinatra#6471" })) }));
    };
    const compare = () => gate.compareListWithBase({ repoRoot: root, env: { TOOL_MARKINGS_BASE: "HEAD" } });
    try {
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "before the check");
      write_(["@a/b: t1"]);
      expect(compare().ok, "the change that introduces the check").toBe(true);
      git("add", "-A");
      git("commit", "-q", "-m", "the check");
      write_(["@a/b: t1", "@a/b: t2"]);
      expect(compare().ok).toBe(false);
      // The base's tree holds both files but their content cannot be read: that is no first introduction.
      write_(["@a/b: t1"]);
      for (const file of files) {
        const blob = String(git("rev-parse", `HEAD:${file}`)).trim();
        rmSync(path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
      }
      const unreadable = compare();
      expect(unreadable.ok, unreadable.lines.join("\n")).toBe(false);
      expect(unreadable.lines.join("\n")).toContain("cannot be compared with the base");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a made-up extension's markings in the host registry, so a ctx.mcp.registerTool registration keeps its annotations", async () => {
    const gate = await loadGate();
    await reading();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const handler = async () => ({});
    registerExtensionMcpTool(PKG, { name: "example_org_registry_silent", inputSchema: z.object({}), handler });
    registerExtensionMcpTool(PKG, { name: "example_org_registry_reads", inputSchema: z.object({}), annotations: reads, handler });
    try {
      const mine = (await readRegistryTools()).filter((t) => t.owner === PKG);
      const result = gate.judge(mine, emptyList);
      expect(result.fresh).toEqual([`${PKG}: example_org_registry_silent`]);
      expect(result.counts).toMatchObject({ tools: 2, marked: 1 });
    } finally {
      removeExtensionMcpToolsForPackage(PKG);
    }
  }, 300_000);

  it("reads core's tools apart, so an extension's tool under a core tool's name neither hides core's nor stands for it", async () => {
    const gate = await loadGate();
    const before = await reading();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    // One name the registration pass claims, one the runtime server claims after it, and one of the extension's own.
    const names = ["agent_compile", "system_screen_lookup"];
    for (const name of [...names, "example_org_core_pass"]) {
      registerExtensionMcpTool(PKG, { name, inputSchema: z.object({}), annotations: writes, handler: async () => ({}) });
    }
    try {
      const after = await readRegistrations();
      expect(after.core, "no extension tool is counted as core's").toBe(before.core);
      for (const name of names) {
        expect(coreDeclares(after.tools, name), name).toStrictEqual(coreDeclares(before.tools, name));
        expect(coreDeclares(after.tools, name), name).toMatchObject({ readOnlyHint: true });
        expect(after.tools.some((t) => t.owner === PKG && t.name === name), `${name} is read as the extension's too`).toBe(true);
      }
    } finally {
      removeExtensionMcpToolsForPackage(PKG);
    }
  }, 300_000);

  it("reads a made-up connector MCP module's registrations the same way", async () => {
    const gate = await loadGate();
    const mod = {
      registerCapabilities: (server: { registerTool: (n: string, c: unknown, h: unknown) => void }) => {
        server.registerTool("example_org_mod_silent", { description: "silent" }, async () => ({}));
        server.registerTool("example_org_mod_writes", { description: "writes", annotations: writes }, async () => ({}));
      },
    };
    const tools = await readModuleTools(PKG, mod as never);
    expect(gate.judge(tools, emptyList).fresh).toEqual([`${PKG}: example_org_mod_silent`]);
  });

  it("reads a made-up connector module under each actor condition, so a tool it registers only for a signed-in person is judged", async () => {
    const gate = await loadGate();
    const factory: ModuleFactory = (host) => ({
      registerCapabilities: async (server: never) => {
        const s = server as { registerTool: (n: string, c: unknown, h: unknown) => void };
        s.registerTool("example_org_always", { description: "always", annotations: reads }, async () => ({}));
        if ((await host.resolveActor()).userId) s.registerTool("example_org_signed_in_only", { description: "signed in" }, async () => ({}));
      },
    });
    const tools = await readModuleToolsAcrossActors(PKG, factory);
    expect(new Set(tools.map((t) => t.name))).toEqual(new Set(["example_org_always", "example_org_signed_in_only"]));
    const result = gate.judge(tools, emptyList);
    expect(result.ok).toBe(false);
    expect(result.fresh).toEqual([`${PKG}: example_org_signed_in_only`]);
  });

  it.each(["replaces", "mutates"])("keeps each registration's markings when a made-up module %s a shared config's annotations", async (mode) => {
    const gate = await loadGate();
    expect(gate.snapshotMarkings, "the check must export snapshotMarkings").toBeTypeOf("function");
    const config = { annotations: { ...writes } };
    const factory: ModuleFactory = (host) => ({
      registerCapabilities: async (server: never) => {
        const s = server as { registerTool: (n: string, c: unknown, h: unknown) => void };
        const markings = (await host.resolveActor()).userId ? reads : writes;
        if (mode === "replaces") config.annotations = { ...markings };
        else Object.assign(config.annotations, markings);
        s.registerTool("example_org_shared", config, async () => ({}));
      },
    });
    const tools = await readModuleToolsAcrossActors(PKG, factory);
    expect(tools.map((t) => t.config)).toEqual(CONDITIONS.map(({ actor }) => ({ annotations: actor?.userId ? reads : writes })));
    const result = gate.judge(tools, emptyList);
    expect(result.ok).toBe(false);
    expect(result.varies).toEqual([`${PKG}: example_org_shared`]);
  });

  it("fails a made-up tool whose markings differ between actor conditions, even when each registration declares all five", async () => {
    const gate = await loadGate();
    const factory: ModuleFactory = (host) => ({
      registerCapabilities: async (server: never) => {
        const signedIn = Boolean((await host.resolveActor()).userId);
        (server as { registerTool: (n: string, c: unknown, h: unknown) => void }).registerTool(
          "example_org_varies", { description: "varies", annotations: signedIn ? writes : reads }, async () => ({}));
      },
    });
    const result = gate.judge(await readModuleToolsAcrossActors(PKG, factory), emptyList);
    expect(result.ok).toBe(false);
    expect(result.fresh).toEqual([]);
    expect(result.varies).toEqual([`${PKG}: example_org_varies`]);
    expect(result.lines.join("\n")).toContain(`  ~ ${PKG}: example_org_varies`);
    // The same markings on every registration pass; a listed tool whose registrations differ still fails.
    expect(gate.judge([tool("example_org_same", reads), tool("example_org_same", { ...reads })], emptyList).ok).toBe(true);
    const listed = gate.judge([tool("example_org_part", { title: "Part" }), tool("example_org_part")], { items: [`${PKG}: example_org_part`] });
    expect(listed.varies).toEqual([`${PKG}: example_org_part`]);
    expect(listed.ok).toBe(false);
  });

  it("fails a tool registered twice when one of its registrations misses a marking", async () => {
    const gate = await loadGate();
    const result = gate.judge([tool("example_org_twice", reads), tool("example_org_twice")], emptyList);
    expect(result.fresh).toEqual([`${PKG}: example_org_twice`]);
    expect(result.counts.tools).toBe(1);
  });

  it("passes a recorded tool without markings, and fails it once it declares them, until its entry is removed", async () => {
    const gate = await loadGate();
    const list: MarkingsList = { items: [`${PKG}: example_org_silent`] };
    expect(gate.judge([tool("example_org_silent")], list).ok).toBe(true);
    const marked = gate.judge([tool("example_org_silent", reads)], list);
    expect(marked.ok).toBe(false);
    expect(marked.stale).toEqual([`${PKG}: example_org_silent`]);
    expect(marked.lines.join("\n")).toContain("(declares them now)");
    expect(gate.judge([tool("example_org_silent", reads)], emptyList).ok).toBe(true);
  });

  it("fails a new tool without markings at once, beside recorded ones", async () => {
    const gate = await loadGate();
    const list: MarkingsList = { items: [`${PKG}: example_org_old`] };
    const result = gate.judge([tool("example_org_old"), tool("example_org_new")], list);
    expect(result.ok).toBe(false);
    expect(result.fresh).toEqual([`${PKG}: example_org_new`]);
  });

  it("fails a recorded entry whose tool is gone until it is removed", async () => {
    const gate = await loadGate();
    const result = gate.judge([], { items: [`${PKG}: example_org_gone`] });
    expect(result.ok).toBe(false);
    expect(result.stale).toEqual([`${PKG}: example_org_gone`]);
    expect(result.lines.join("\n")).toContain("(no longer registered)");
  });

  it("does not judge the recorded items of a pack that is not on disk", async () => {
    const gate = await loadGate();
    const list: MarkingsList = { items: [`${PKG}: example_org_silent`] };
    expect(gate.judge([], list, [PKG]).ok).toBe(true);
    expect(gate.judge([], list, ["@example-org/other"]).ok).toBe(false);
  });

  it("parses only a sorted list of distinct items, each with an issue", async () => {
    const gate = await loadGate();
    const text = (unmarked: unknown) => JSON.stringify({ unmarked });
    expect(gate.parseList(text([{ item: "@a/b: t1", issue: ISSUE }, { item: "@a/b: t2", issue: ISSUE }]))).toEqual({ items: ["@a/b: t1", "@a/b: t2"] });
    expect(() => gate.parseList(text([{ item: "@a/b: t2", issue: ISSUE }, { item: "@a/b: t1", issue: ISSUE }]))).toThrow(/not sorted/);
    expect(() => gate.parseList(text([{ item: "@a/b: t1", issue: ISSUE }, { item: "@a/b: t1", issue: ISSUE }]))).toThrow(/twice/);
    expect(() => gate.parseList(text([{ item: "@a/b: t1" }]))).toThrow(/names no issue/);
    expect(() => gate.parseList(text([{ item: "t1", issue: ISSUE }]))).toThrow(/names no item/);
    expect(() => gate.parseList(JSON.stringify({ unstated: [] }))).toThrow(/no array "unmarked"/);
  });

  it("counts a new item as growth against the base, and a removed one as none", async () => {
    const gate = await loadGate();
    const base: MarkingsList = { items: ["@a/b: t1"] };
    expect(gate.listGrowth(base, { items: ["@a/b: t1"] })).toEqual([]);
    expect(gate.listGrowth(base, { items: [] })).toEqual([]);
    expect(gate.listGrowth(base, { items: ["@a/b: t1", "@a/b: t2"] })).toEqual(["@a/b: t2 (the base does not hold it)"]);
  });
});

// ---------------------------------------------------------------------------
// The recorded values of the pinned connectors' tools (cinatra#7223).
// ---------------------------------------------------------------------------

type Values = { entries: Array<Record<string, unknown>> };
type ValuesJudgement = { ok: boolean; lines: string[]; added: string[]; changed: string[]; gone: string[] };
type ValuesGate = {
  VALUES_REL: string;
  parseValues: (text: string) => Values;
  readValues: (repoRoot?: string) => Values;
  judgeValues: (reading: readonly ReadTool[], values: Values, o: { coreOwner: string; notRead?: readonly string[] }) => ValuesJudgement;
  loosenedWithoutReason: (base: Values, head: Values) => string[];
  compareValuesWithBase: (o?: { repoRoot?: string; env?: Record<string, string> }) => { ok: boolean; lines: string[] };
};
/** The check with its recorded values, loaded inside each test, so a tree without them fails the test by an assertion. */
async function loadValuesGate(): Promise<ValuesGate> {
  const gate = (await loadGate()) as unknown as ValuesGate;
  expect(typeof gate.judgeValues, "the tool-markings check compares the recorded values").toBe("function");
  return gate;
}

describe("the recorded values of the pinned connectors' tools (cinatra#7223)", () => {
  const PKG = "@example-org/values-connector";
  const ITEM = `${PKG}: example_org_record`;
  const core = { coreOwner: CORE_OWNER };
  const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const reason = "The new version of this tool only lists stored records.";
  const tool = (hints?: Record<string, unknown>, name = "example_org_record", owner = PKG): ReadTool => ({
    owner,
    name,
    config: { description: name, ...(hints ? { annotations: { title: "Record", ...hints } } : {}) },
  });
  const list = (...entries: Array<Record<string, unknown>>): Values => ({ entries });

  it("holds every pinned connector tool that declares markings, each with the values it declares", async () => {
    const gate = await loadValuesGate();
    const r = await reading();
    const result = gate.judgeValues(r.tools, gate.readValues(REPO_ROOT), { ...core, notRead: PINS.missing });
    expect(result.ok, result.lines.join("\n")).toBe(true);
  }, 300_000);

  it("has no value that turned less careful against the base branch without a reason", async () => {
    const gate = await loadValuesGate();
    const result = gate.compareValuesWithBase({ repoRoot: REPO_ROOT });
    expect(result.ok, result.lines.join("\n")).toBe(true);
  });

  it("fails a made-up tool that changes from write to read, and passes the new value only with a reason", async () => {
    const gate = await loadValuesGate();
    const before = list({ item: ITEM, ...write });
    const moved = gate.judgeValues([tool(read)], before, core);
    expect(moved.ok).toBe(false);
    expect(moved.changed).toEqual([ITEM]);
    expect(moved.lines).toContain(`  ~ ${ITEM}: readOnlyHint was false, is true`);
    expect(moved.lines).toContain(`  ~ ${ITEM}: destructiveHint was true, is false`);
    // The line to paste asks for the reason: pasted as it is, the list does not parse.
    const pasted = moved.lines.find((l) => l.includes('"item"')) ?? "";
    expect(pasted).toContain('"reason":""');
    expect(() => gate.parseValues(`{"values":[${pasted.trim().replace(/,$/, "")}]}`)).toThrow(/not a sentence/);

    const after = list({ item: ITEM, ...read });
    expect(gate.judgeValues([tool(read)], after, core).ok).toBe(true);
    expect(gate.loosenedWithoutReason(before, after)).toEqual([`${ITEM}: readOnlyHint was false, is true; destructiveHint was true, is false`]);
    expect(gate.loosenedWithoutReason(before, list({ item: ITEM, ...read, reason }))).toEqual([]);
    // A reason carried over from the base is not a reason for this change, also with other blanks.
    for (const carried of [reason, ` ${reason} `, reason.replace(" ", "  ")]) {
      expect(gate.loosenedWithoutReason(list({ item: ITEM, ...write, reason }), list({ item: ITEM, ...read, reason: carried }))).toHaveLength(1);
    }
  });

  it("asks a reason when an outside system becomes inside, and none for the careful direction or idempotentHint", async () => {
    const gate = await loadValuesGate();
    const inside = { ...write, openWorldHint: false };
    expect(gate.loosenedWithoutReason(list({ item: ITEM, ...write }), list({ item: ITEM, ...inside }))).toEqual([`${ITEM}: openWorldHint was true, is false`]);
    expect(gate.loosenedWithoutReason(list({ item: ITEM, ...inside }), list({ item: ITEM, ...write }))).toEqual([]);
    expect(gate.loosenedWithoutReason(list({ item: ITEM, ...write }), list({ item: ITEM, ...write, idempotentHint: true }))).toEqual([]);
    // An undeclared hint counts with the careful value.
    expect(gate.loosenedWithoutReason(list({ item: ITEM, idempotentHint: true }), list({ item: ITEM, readOnlyHint: true }))).toEqual([`${ITEM}: readOnlyHint was not declared, is true`]);
    expect(gate.loosenedWithoutReason(list({ item: ITEM, ...read }), list({ item: ITEM, readOnlyHint: true }))).toEqual([]);
  });

  it("fails a made-up tool that changes from read to write until the list holds the new value", async () => {
    const gate = await loadValuesGate();
    const before = list({ item: ITEM, ...read });
    const moved = gate.judgeValues([tool(write)], before, core);
    expect(moved.changed).toEqual([ITEM]);
    expect(moved.lines.join("\n")).not.toContain('"reason"');
    const after = list({ item: ITEM, ...write });
    expect(gate.judgeValues([tool(write)], after, core).ok).toBe(true);
    expect(gate.loosenedWithoutReason(before, after)).toEqual([]);
  });

  it("fails a tool that is not in the list, and an entry without a tool, and prints the line to paste", async () => {
    const gate = await loadValuesGate();
    const added = gate.judgeValues([tool(read)], list(), core);
    expect(added.ok).toBe(false);
    expect(added.added).toEqual([ITEM]);
    expect(added.lines).toContain(`    ${JSON.stringify({ item: ITEM, ...read })},`);
    for (const gone of [[], [tool()]]) {
      const result = gate.judgeValues(gone, list({ item: ITEM, ...read }), core);
      expect(result.ok).toBe(false);
      expect(result.gone).toEqual([ITEM]);
    }
    // A pack that is not on disk is not judged; core's own tools and a tool without markings need no entry.
    expect(gate.judgeValues([], list({ item: ITEM, ...read }), { ...core, notRead: [PKG] }).ok).toBe(true);
    expect(gate.judgeValues([tool(write, "example_org_core", CORE_OWNER), tool()], list(), core).ok).toBe(true);
    // Pins that drop the last tool with markings leave an empty list, which is a list.
    expect(gate.parseValues(JSON.stringify({ values: [] })).entries).toEqual([]);
    expect(gate.judgeValues([tool()], list(), core).ok).toBe(true);
  });

  it("holds a tool that declares only one hint, so that hint cannot change unseen", async () => {
    const gate = await loadValuesGate();
    expect(gate.judgeValues([tool({ readOnlyHint: false })], list(), core).added).toEqual([ITEM]);
    const moved = gate.judgeValues([tool({ readOnlyHint: true })], list({ item: ITEM, readOnlyHint: false }), core);
    expect(moved.changed).toEqual([ITEM]);
  });

  it("parses only a sorted list of distinct items with their hints and, where given, a reason that is a sentence", async () => {
    const gate = await loadValuesGate();
    const text = (values: unknown) => JSON.stringify({ values });
    expect(gate.parseValues(text([{ item: "@a/b: t1", readOnlyHint: true, reason }])).entries).toHaveLength(1);
    expect(() => gate.parseValues(text([{ item: "@a/b: t2", readOnlyHint: true }, { item: "@a/b: t1", readOnlyHint: true }]))).toThrow(/not sorted/);
    expect(() => gate.parseValues(text([{ item: "@a/b: t1", readOnlyHint: true }, { item: "@a/b: t1", readOnlyHint: true }]))).toThrow(/twice/);
    expect(() => gate.parseValues(text([{ item: "t1", readOnlyHint: true }]))).toThrow(/names no item/);
    expect(() => gate.parseValues(text([{ item: "@a/b: t1" }]))).toThrow(/at least one/);
    expect(() => gate.parseValues(text([{ item: "@a/b: t1", readOnlyHint: "true" }]))).toThrow(/true or false/);
    expect(() => gate.parseValues(text([{ item: "@a/b: t1", readOnlyHint: true, readonlyHint: true }]))).toThrow(/unknown key/);
    expect(() => gate.parseValues(text([{ item: "@a/b: t1", readOnlyHint: true, reason: "Fine." }]))).toThrow(/not a sentence/);
    expect(() => gate.parseValues(JSON.stringify({ unmarked: [] }))).toThrow(/no array "values"/);
  });

  it("compares the list with the base's copy of it on a pull request's run", async () => {
    const gate = await loadValuesGate();
    const root = mkdtempSync(path.join(tmpdir(), "markings-values-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" });
    const write_ = (value: Values) => {
      mkdirSync(path.dirname(path.join(root, gate.VALUES_REL)), { recursive: true });
      writeFileSync(path.join(root, gate.VALUES_REL), JSON.stringify({ values: value.entries }));
    };
    const compare = () => gate.compareValuesWithBase({ repoRoot: root, env: { TOOL_MARKINGS_BASE: "HEAD" } });
    try {
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "before the list");
      write_(list({ item: ITEM, ...write }));
      expect(compare().ok, "the change that introduces the list").toBe(true);
      git("add", "-A");
      git("commit", "-q", "-m", "the list");
      write_(list({ item: ITEM, ...read }));
      const loosened = compare();
      expect(loosened.ok).toBe(false);
      expect(loosened.lines.join("\n")).toContain(`  + ${ITEM}: readOnlyHint was false, is true`);
      write_(list({ item: ITEM, ...read, reason }));
      expect(compare().ok).toBe(true);
      // The base's tree holds the list but its content cannot be read: that is no first introduction.
      // The list at head keeps its reason, so the unreadable base is the one cause.
      const blob = String(git("rev-parse", `HEAD:${gate.VALUES_REL}`)).trim();
      rmSync(path.join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
      const unreadable = compare();
      expect(unreadable.ok, unreadable.lines.join("\n")).toBe(false);
      expect(unreadable.lines.join("\n")).toContain(`${gate.VALUES_REL} cannot be compared with the base`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

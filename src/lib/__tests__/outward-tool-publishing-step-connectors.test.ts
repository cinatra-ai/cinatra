// A STEP THAT NAMES A TOOL A CONNECTOR STATES AS OUTWARD IS A PUBLISHING STEP (cinatra#6422,
// second stage; epic cinatra#5056).
//
// The test of record of scripts/audit/outward-tool-publishing-step-connectors-gate.mjs: the
// rule, the recorded list and the stated limits are written there. This file READS the
// connectors' statements and hands them to the rule: it boots the host's own registration
// in-process, as the check of cinatra#6423 does (src/lib/__tests__/extension-tools-state-outward.test.ts)
// and the tool-name border test do. A static reading of the connectors' files cannot see
// every registration: they register their tools in a loop over a handler map and spread the
// statement from a constant chosen by the tool's name, so only the registration the code
// really makes is read.
//   1. The boot wiring of src/instrumentation.node.ts (its `@/lib/register-*` imports) runs,
//      then the boot loader `loadStaticBundleExtensions` activates every extension of the
//      generated manifest: each `ctx.mcp.registerTool` registration is read from the host
//      registry (`listExtensionMcpTools`), owned by the package the host recorded for it.
//   2. Each connector MCP module of the generated manifest (`GENERATED_CONNECTOR_MCP_MODULES`)
//      is built as the host builds it, and each `registerTool(name, config, ...)` call is
//      recorded, owned by the package whose manifest record (`STATIC_EXTENSION_MANIFEST`) has
//      that module's folder.
//   3. Each registration's statement is read by the host's one reader of the field,
//      `readOutwardStatement` (packages/mcp-server/src/capability-plan.ts).
// A pack pinned only for development that is not on disk (the tree pruned to the required
// extensions) is not read; a pack of the required lock that is not on disk fails.
// Alone: `pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts`.
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { readOutwardStatement } from "@cinatra-ai/mcp-server/capability-plan";

// The boot loader's two lifecycle reads answer "every bundled record is live", as in the
// tool-name border test; nothing else of the loader is replaced.
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";

type Statement = "acts-outward" | "none" | "unstated";
type ReadTool = { owner: string; name: string; statement: Statement };
type Reading = { extension: ReadTool[] };
type Judgement = { ok: boolean; lines: string[]; counts: Record<string, number> | null; found?: Map<string, string>; notRead?: string[] };
type Gate = {
  connectorOutwardTools: (reading: Reading, coreNames: ReadonlySet<string>) => Map<string, string[]>;
  runCheck: (o?: { repoRoot?: string; env?: NodeJS.ProcessEnv; reading?: Reading }) => Promise<Judgement>;
  REPO_ROOT: string;
};
type StepGate = { readOutwardSet: (root: string) => Set<string> };

/** The rule, loaded inside each test, so a tree without it fails the test (and names the module). */
async function loadGate(): Promise<Gate> {
  try {
    return (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/outward-tool-publishing-step-connectors-gate.mjs")).href)) as unknown as Gate;
  } catch (err) {
    expect.fail(`the outward tool publishing step check (connector stage) does not load: ${(err as Error)?.message ?? err}`);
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

/** Boot as the host boots, then read every registration of a pinned extension and its statement. */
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
  return { extension };
}

/** The boot loader activates each extension once per run. */
let readingRead: Promise<Reading> | undefined;
const reading = () => (readingRead ??= readAll());

describe("a step that names a tool a pinned connector states as outward is a publishing step (cinatra#6422, connector stage)", () => {
  it("has every pack of the required lock on disk", () => {
    expect(PINS.pinned, "the pin files name extensions").toBeGreaterThan(0);
    expect(PINS.missingRequired, `a pack of ${REQUIRED_LOCK} is not on disk: clone the extensions back first`).toEqual([]);
  });

  it("reads the connectors' statements: the pinned connectors state some tools as outward, and core's set names none of those", async () => {
    const gate = await loadGate();
    const r = await reading();
    expect(r.extension.length, "the pinned extensions register tools (the reading is not empty)").toBeGreaterThan(0);
    const core = ((await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/outward-tool-publishing-step-gate.mjs")).href)) as unknown as StepGate).readOutwardSet(REPO_ROOT);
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
});

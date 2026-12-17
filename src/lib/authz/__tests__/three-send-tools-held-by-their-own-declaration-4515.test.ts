/**
 * The three send tools of the pinned connectors are held by their own outward
 * statement (cinatra#4515).
 *
 * `email_send`, `gmail_email_send` and `linkedin_post_publish` no longer stand
 * in the boundary's name set (OUTWARD_EFFECT_TOOL_NAMES): the pinned version of
 * each connector declares `outward` on the tool's registration, and the host
 * holds a declared-outward tool the same way as a name of the set. These cases
 * read each tool as the pinned connector registers it, hand the boundary what
 * the host's reader of the declaration reads, and check that, on an agent run's
 * frame, the call is still served only together with the person's recorded
 * decision.
 */
import "server-only";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readDeclaredOutward } from "@cinatra-ai/mcp-server/capability-plan";
import * as auditModule from "../audit";
import * as augmentModule from "../inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as boundary from "../mcp-boundary";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const REASON = "outward_effect_requires_recorded_decision";
const THREE = ["email_send", "gmail_email_send", "linkedin_post_publish"] as const;

const runCtx = () => ({ orgId: "org-1", userId: "user-1", runId: "run-1" });

/** The pinned extensions whose manifest is not on disk. */
const MISSING_PINNED = await (async () => {
  const { loadDevExtensionPins } = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
    loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
  };
  const { missingPinnedExtensions } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as {
    missingPinnedExtensions: (names: string[], hasManifest: (scope: string, name: string) => boolean) => string[];
  };
  const pinned = [...loadDevExtensionPins(REPO_ROOT).keys()];
  const missing = missingPinnedExtensions(pinned, (scope, name) => existsSync(path.join(REPO_ROOT, "extensions", scope, name, "package.json")));
  return pinned.length > 0 ? missing : ["(the pin files name no extension)"];
})();

type InstalledTool = { name: string; declaresOutward: boolean };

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

/** Boot as the host boots, then read each registered tool with whether its registration declares outward. */
async function readInstalledTools(): Promise<InstalledTool[]> {
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const failed = (await loadStaticBundleExtensions()).filter((r) => r.status === "failed");
  expect(failed.map((r) => r.packageName), "every installed extension activates").toEqual([]);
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

describe("the three send tools are held by their own outward statement", () => {
  beforeEach(() => {
    const realLookup = augmentModule.lookupPrimitiveClassification;
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation(
      (name: string) => realLookup(name) ?? { resourceType: "agent_run", action: "execute", status: "enforced" },
    );
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  // red-first-pin: the three names are gone from the set, so this fails on a tree that still names them.
  it.each(THREE)("the boundary's name set no longer names %s", (name) => {
    expect(boundary.OUTWARD_EFFECT_TOOL_NAMES.has(name)).toBe(false);
  });

  it.skipIf(MISSING_PINNED.length > 0)(
    "each of them, as its pinned connector registers it, declares outward and needs a recorded decision on a run's frame",
    async () => {
      const tools = await readInstalledTools();
      for (const name of THREE) {
        const found = tools.filter((t) => t.name === name);
        expect(found.length, `${name} is registered by a pinned connector`).toBeGreaterThan(0);
        for (const tool of found) {
          expect(tool.declaresOutward, `${name} declares outward`).toBe(true);
          expect(boundary.needsRecordedDecision(name, runCtx(), tool.declaresOutward), name).toBe(true);
          const d = await boundary.enforceMcpBoundary({
            primitiveName: name,
            ctx: runCtx(),
            delegatedRestricted: false,
            declaresOutward: tool.declaresOutward,
          });
          expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
        }
      }
    },
    300_000,
  );
});

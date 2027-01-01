// cinatra#7013: Reinstall reads the new package before it removes the installed one. The action,
// the store, the thread and the install pipeline are real. Replaced are the registry, the
// database, the session and the part of the dispatcher around the pipeline.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as tar from "tar";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const thread = vi.hoisted(() => ({ limit: null as null | number, started: 0 }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  function Worker(file: URL, options: never) {
    thread.started += 1;
    return new real.Worker(file, options);
  }
  return { ...real, Worker, default: { ...real, Worker } };
});
vi.mock("../../../packages/extensions/check/src/supervise.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../packages/extensions/check/src/supervise.mjs")>();
  return { ...real, superviseThread: ((prepare, options) => real.superviseThread(prepare, { ...options, timeoutMs: thread.limit ?? options.timeoutMs })) as typeof real.superviseThread };
});

const registry = vi.hoisted(() => ({ install: vi.fn(), uninstall: vi.fn(), update: vi.fn(), uninstallKeepsRecords: vi.fn() }));
vi.mock("../../../packages/extensions/src/index", () => ({ extensionRegistry: registry }));
vi.mock("../../../packages/extensions/src/handler-bootstrap", () => ({}));
// The other installed connectors.
const others = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], own: [] as Record<string, unknown>[] }));
vi.mock("../../../packages/extensions/src/canonical-store", () => ({ readInstalledExtensionsByPackageName: async () => others.own, listInstalledExtensions: async () => others.rows }));
// What the image says a built-in connector of the made-up name states.
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/generated/extensions.server")>()),
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: { "@example-org/made-up-connector": { category: { is: "parcel", label: "Parcel", needsProvider: false } } },
}));
vi.mock("../../../packages/extensions/src/utils", () => ({ resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "0.2.0", typeId: "connector" }) }));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({ user: { id: "admin-1" }, session: {} }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ getAgentPackage: async () => null }));
vi.mock("@cinatra-ai/agents/materialize-agent-package", () => ({ withGlobalExtensionLifecycleLock: (run: () => Promise<unknown>) => run() }));
const served = vi.hoisted(() => ({ deps: {} as never }));
vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>()),
  makeDefaultInstallPipelineDeps: async () => served.deps,
}));

import { reinstallLatestExtensionPackage } from "../../../packages/extensions/src/actions";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";

const NAME = "@example-org/made-up-connector";
const root = mkdtempSync(join(tmpdir(), "reinstall-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Manifest = Record<string, unknown> & { cinatra: Record<string, unknown> };
async function pack(change: (manifest: Manifest) => void = () => {}): Promise<Buffer> {
  const good = join(__dirname, "../../../packages/extensions/check/test-packages/connector-good");
  const at = mkdtempSync(join(root, "source-"));
  for (const entry of readdirSync(good, { recursive: true, withFileTypes: true }).filter((each) => each.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const target = join(at, "package", file.slice(good.length + 1));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(file));
  }
  const manifest = JSON.parse(readFileSync(join(at, "package/package.json"), "utf8")) as Manifest;
  manifest.version = "0.2.0";
  change(manifest);
  writeFileSync(join(at, "package/package.json"), JSON.stringify(manifest));
  await tar.c({ gzip: true, portable: true, cwd: at, file: join(at, "package.tgz") }, ["package"]);
  return readFileSync(join(at, "package.tgz"));
}

/** What is installed, and where its files are. */
let installed: string | null;
let fetched: string[];

/** The registry gives these packages, one after the other; the last one stays. */
function serve(...packages: Buffer[]): void {
  const bytes = () => packages[Math.min(fetched.length, packages.length - 1)];
  served.deps = {
    ...makeTestInstallPipelineDeps(),
    resolveIntegrity: async () => ({ integrity: sriForBytes(bytes()), registryUrl: "https://registry.cinatra.ai" }),
    materialize: async (input: Parameters<typeof materializePackageToStore>[0]) => {
      const now = bytes();
      const placed = await materializePackageToStore(input, { fetchTarball: async () => ({ bytes: now, integrity: sriForBytes(now) }) });
      fetched.push(placed.storeDir);
      return placed;
    },
  } as never;
}

beforeEach(() => {
  Object.assign(thread, { limit: null, started: 0 });
  others.rows = [];
  others.own = [];
  installed = "0.1.0";
  fetched = [];
  registry.uninstall.mockReset().mockImplementation(async () => void (installed = null));
  registry.uninstallKeepsRecords.mockReset().mockResolvedValue(true);
  registry.install.mockReset().mockImplementation(async (_type: string, ref: { version: string }) => {
    await installExtensionFromRegistry({ packageName: NAME, version: ref.version, orgId: null, storeRoot: join(root, "store"), expectedKind: "connector" }, served.deps);
    installed = ref.version;
  });
});

const reinstall = () => reinstallLatestExtensionPackage(NAME, { actorType: "human", userId: "admin-1", source: "ui" });

// red-first-expect: to deeply equal { installed: '0.1.0'
it.each<[string, (manifest: Manifest) => void, null | number, string]>([
  ["is refused", (manifest) => void (manifest.cinatra.fieldRenderers = [{ id: "made-up-step" }]), null, "[roles.hitl-declaration-outside-agent]"],
  ["is not read to the end", () => {}, 1, "the check of its files did not end within 20 seconds."],
])("leaves the installed version when the new package %s", async (_what, change, limit, why) => {
  serve(await pack(change));
  thread.limit = limit;
  const answer = await reinstall();
  expect({ installed, removals: registry.uninstall.mock.calls.length }).toEqual({ installed: "0.1.0", removals: 0 });
  expect(answer.success).toBe(false);
  expect(answer.error).toContain(`refusing to install ${NAME}:`);
  expect(answer.error).toContain(why);
  expect(fetched.map((folder) => existsSync(folder))).toEqual([false]);
});

// red-first-expect: to be 1
it("reads the new package once, before the removal, and installs it", async () => {
  serve(await pack());
  let startedBefore = -1;
  registry.uninstall.mockImplementation(async () => void ([startedBefore, installed] = [thread.started, null]));
  expect(await reinstall()).toEqual({ success: true });
  expect(startedBefore, "threads started before the removal").toBe(1);
  expect({ installed, started: thread.started }).toEqual({ installed: "0.2.0", started: 1 });
  expect(fetched.map((folder) => existsSync(folder))).toEqual([false, true]);
});

// red-first-expect: to deeply equal { started: 2
it("reads what is installed again when the registry gives another content the second time", async () => {
  serve(await pack(), await pack((manifest) => void (manifest.cinatra.fieldRenderers = [{ id: "made-up-step" }])));
  const answer = await reinstall();
  expect({ started: thread.started, error: answer.error }).toEqual({ started: 2, error: expect.stringContaining("[roles.hitl-declaration-outside-agent]") });
});

// cinatra#7137: a category has one category connector, and reinstall asks before it removes.
// red-first-expect: to deeply equal { installed: '0.1.0'
it("leaves the installed version when another connector has the category the new package states", async () => {
  const category = { is: "parcel", label: "Parcel", needsProvider: false };
  others.rows = [{ packageName: "@example-org/other-connector", kind: "connector", status: "active", organizationId: null, connectorConnectionDeclaration: { category } }];
  serve(await pack((manifest) => void (manifest.cinatra.category = category)));
  const answer = await reinstall();
  expect({ installed, removals: registry.uninstall.mock.calls.length }).toEqual({ installed: "0.1.0", removals: 0 });
  expect(answer.error).toContain(`[category.one-connector] package.json: @example-org/other-connector is already the category connector for Parcel`);
});

// red-first-expect: to deeply equal { installed: '0.1.0'
it.each([
  ["the default record, archived,", "archived", true],
  ["a further version, archived,", "archived", false],
  ["the live record, which the removal would archive,", "active", true],
])("removes nothing where %s has a category another connector has", async (_what, status, isDefault) => {
  const category = { is: "parcel", label: "Parcel", needsProvider: false };
  const record = { packageName: NAME, kind: "connector", organizationId: null, source: { type: "verdaccio" }, connectorConnectionDeclaration: { category } };
  others.own = [{ ...record, id: "mine", status, ownerLevel: "platform", isDefault }];
  others.rows = [{ ...record, id: "theirs", packageName: "@example-org/other-connector", status: "active" }];
  serve(await pack());
  const answer = await reinstall();
  expect({ installed, removals: registry.uninstall.mock.calls.length }).toEqual({ installed: "0.1.0", removals: 0 });
  expect(answer.error).toContain("is already the category connector for Parcel");
});

// red-first-expect: to deeply equal { installed: '0.1.0'
it("asks a record of a taken category only where the removal keeps it", async () => {
  const category = { is: "parcel", label: "Parcel", needsProvider: false };
  const record = { packageName: NAME, kind: "connector", organizationId: null, source: { type: "verdaccio" }, connectorConnectionDeclaration: { category } };
  const mine = { ...record, id: "mine", status: "archived", ownerLevel: "platform", isDefault: true };
  others.own = [mine];
  others.rows = [{ ...record, id: "theirs", packageName: "@example-org/other-connector", status: "active" }];
  serve(await pack());
  const refused = await reinstall();
  expect({ installed, removals: registry.uninstall.mock.calls.length }).toEqual({ installed: "0.1.0", removals: 0 });
  expect(refused.error).toContain("is already the category connector for Parcel");
  // This removal deletes the records; a built-in record stays all the same.
  registry.uninstallKeepsRecords.mockResolvedValue(false);
  others.own = [{ ...mine, source: { type: "bundled" } }];
  expect((await reinstall()).error).toContain("is already the category connector for Parcel");
  expect(registry.uninstall).not.toHaveBeenCalled();
  // Nothing of a deleted record comes back.
  others.own = [mine];
  expect(await reinstall()).toEqual({ success: true });
  expect({ installed, removals: registry.uninstall.mock.calls.length }).toEqual({ installed: "0.2.0", removals: 1 });
});

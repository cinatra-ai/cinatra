// cinatra#7013: the direct agent install reads the package as every installation does, and says nothing
// of what the common check finds beyond the refusals. The agent is one tarball that a registry in this process serves. The real
// extractor downloads and unpacks it, and the real manifest contract, the real compiler and
// the real check read its files. The database, the run folder and the reload are replaced.
import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

vi.mock("@/lib/extension-store-payload", () => ({ resolveFinalizedStorePayload: async () => null }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions: async () => [], readInstalledExtensionsByPackageName: async () => [] }));
const createLocal = vi.hoisted(() => vi.fn(async () => ({ templateId: "tpl-fresh", versionId: "ver-fresh" })));
vi.mock("../import-export-actions", () => ({ createLocalAgentTemplateVersion: createLocal }));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: async () => null }));
vi.mock("../agent-template-identity", async () => identityClaimMockFrom((async () => null) as never));
const materialize = vi.hoisted(() => vi.fn(async () => ({ materialized: true, targetDir: "/tmp/agents-fixture/pkg", wasReinstall: false })));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: materialize,
  commitMaterialize: async () => {},
  rollbackMaterialize: async () => {},
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true }) }));

const limit = vi.hoisted(() => ({ ms: null as null | number, started: 0 }));
vi.mock("../../../extensions/check/src/supervise.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../extensions/check/src/supervise.mjs")>();
  return { ...real, superviseThread: ((prepare, options) => real.superviseThread(prepare, { ...options, timeoutMs: limit.ms ?? options.timeoutMs })) as typeof real.superviseThread };
});
// The real thread, counted.
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  function Worker(file: URL, options: never) {
    // The database access of the server has a thread of its own.
    if (!String(file).includes("extension-install-check")) return new real.Worker(file, options);
    limit.started += 1;
    return new real.Worker(file, options);
  }
  return { ...real, Worker, default: { ...real, Worker } };
});

import { captureOutput } from "../../../../src/lib/__tests__/helpers/captured-output";
import { installAgentFromPackage } from "../install-from-package";

const FOLDER = join(__dirname, "../../../extensions/check/test-packages/agent-good");
type Manifest = { name: string; version: string; license?: string };
let served: { manifest: Manifest; bytes: Uint8Array };
let server: Server;
let registryUrl = "";

/** Puts the good agent of the check's test packages in the registry, with more files and another manifest where a test gives them. */
function serve(more: Record<string, string> = {}, change: (manifest: Manifest) => void = () => {}): void {
  const paths = readdirSync(FOLDER, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const files: Record<string, string> = { ...Object.fromEntries(paths.map((path) => [path.slice(FOLDER.length + 1), readFileSync(path, "utf8")])), ...more };
  const manifest = JSON.parse(files["package.json"]) as Manifest;
  change(manifest);
  files["package.json"] = JSON.stringify(manifest);
  // The compiler asks for these, and the check does not.
  files["cinatra/oas.json"] = JSON.stringify({ ...JSON.parse(files["cinatra/oas.json"]), metadata: { cinatra: { type: "leaf" } }, inputs: [], outputs: [] });
  served = { manifest, bytes: buildNpmLayoutTarball(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)])) };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const { manifest, bytes } = served;
    if ((req.url ?? "").endsWith("/made-up.tgz")) return void res.end(Buffer.from(bytes));
    const dist = { tarball: `${registryUrl}/made-up.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: { name: manifest.name, version: manifest.version, dist } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(limit, { ms: null, started: 0 });
});

/** Installs the served agent, shows that it is installed, and gives the result. */
async function install() {
  const { name: packageName, version: packageVersion } = served.manifest;
  const result = await installAgentFromPackage({ packageName, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null });
  expect(result).toMatchObject({ templateId: "tpl-fresh", packageName, packageVersion });
  expect(materialize).toHaveBeenCalledTimes(1);
  expect(createLocal).toHaveBeenCalledTimes(1);
  return result;
}

describe("the direct install of an agent from the registry (cinatra#7013)", () => {
  // red-first-expect: to not have property "checkWarnings"
  it.each([
    ["without a license", {}, true],
    ["with a README of more than 4 MiB", { "README.md": "a".repeat(4 * 1024 * 1024 + 1) }, false],
  ])("installs an agent %s, and says nothing of it", async (_what, more, unlicensed) => {
    serve(more, (manifest) => void (unlicensed && delete manifest.license));
    const output = captureOutput();
    try {
      expect(await install()).not.toHaveProperty("checkWarnings");
      expect(output.all()).not.toMatch(/extension-check|no clean result/);
    } finally {
      output.restore();
    }
  });

  it("installs no agent that was not read to the end, and removes its files", async () => {
    serve();
    limit.ms = 1;
    const { name: packageName, version: packageVersion } = served.manifest;
    const folders = () => readdirSync(tmpdir()).filter((name) => name.startsWith("cinatra-agent"));
    const before = folders();
    const attempt = installAgentFromPackage({ packageName, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null });
    expect(await attempt.then(() => "it installed", (thrown: unknown) => (thrown as Error).message)).toBe(`refusing to install ${packageName}: the check of its files did not end within 20 seconds.`);
    expect(materialize).not.toHaveBeenCalled();
    expect(createLocal).not.toHaveBeenCalled();
    expect(folders().filter((name) => !before.includes(name))).toEqual([]);
  });

  it("reads an agent in one thread", async () => {
    serve();
    await install();
    expect(limit.started).toBe(1);
  });

  it("installs no agent that a rule refuses", async () => {
    serve({ "tools/made-up.py": "" });
    const { name: packageName, version: packageVersion } = served.manifest;
    await expect(installAgentFromPackage({ packageName, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null })).rejects.toThrow("[roles.program-file-in-agent]");
    expect(createLocal).not.toHaveBeenCalled();
  });
});

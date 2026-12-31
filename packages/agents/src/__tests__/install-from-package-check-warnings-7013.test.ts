// cinatra#7013: the direct agent install returns and logs what the common check finds
// beyond the refusals. The agent is one tarball that a registry in this process serves. The real
// extractor downloads and unpacks it, and the real manifest contract, the real compiler and
// the real check read its files. The database, the run folder and the reload are replaced.
import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

vi.mock("@/lib/extension-store-payload", () => ({ resolveFinalizedStorePayload: async () => null }));
const store = vi.hoisted(() => ({ all: vi.fn(async (): Promise<unknown[]> => []), byName: vi.fn(async (): Promise<unknown[]> => []) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ listInstalledExtensions: store.all, readInstalledExtensionsByPackageName: store.byName }));
const createLocal = vi.hoisted(() => vi.fn(async () => ({ templateId: "tpl-fresh", versionId: "ver-fresh" })));
vi.mock("../import-export-actions", () => ({ createLocalAgentTemplateVersion: createLocal }));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: async () => null }));
const claim = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("../agent-template-identity", async () => identityClaimMockFrom(claim as never));
const pin = vi.hoisted(() => vi.fn((): { ok: boolean; reason?: string } => ({ ok: true })));
vi.mock("@cinatra-ai/extensions/required-in-prod", async (importOriginal) => ({ ...(await importOriginal<object>()), checkRequiredExtensionVersionPin: pin }));
const commit = vi.hoisted(() => vi.fn(async () => {}));
const materialize = vi.hoisted(() => vi.fn(async () => ({ materialized: true, targetDir: "/tmp/agents-fixture/pkg", wasReinstall: false })));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: materialize,
  commitMaterialize: commit,
  rollbackMaterialize: async () => {},
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true }) }));

import { captureOutput } from "../../../../src/lib/__tests__/helpers/captured-output";
import { installAgentFromPackage } from "../install-from-package";

const FOLDER = join(__dirname, "../../../extensions/check/test-packages/agent-good");
type Manifest = { name: string; version: string; license?: string };
let served: { manifest: Manifest; bytes: Uint8Array };
let server: Server;
let registryUrl = "";

/** Puts the good agent of the check's test packages in the registry, with more files and another manifest where a test gives them. */
function serve(more: Record<string, string> = {}, change: (manifest: Manifest) => void = () => {}, metadata: object = {}): void {
  const paths = readdirSync(FOLDER, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const files: Record<string, string> = { ...Object.fromEntries(paths.map((path) => [path.slice(FOLDER.length + 1), readFileSync(path, "utf8")])), ...more };
  const manifest = JSON.parse(files["package.json"]) as Manifest;
  change(manifest);
  files["package.json"] = JSON.stringify(manifest);
  // The compiler asks for these, and the check does not.
  files["cinatra/oas.json"] = JSON.stringify({ ...JSON.parse(files["cinatra/oas.json"]), metadata: { cinatra: { type: "leaf", ...metadata } }, inputs: [], outputs: [] });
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
beforeEach(() => vi.clearAllMocks());

/** Installs the served agent, shows that it is installed, and gives what the look for warnings answered. */
async function install(asked = served.manifest.name) {
  const { name: packageName, version: packageVersion } = served.manifest;
  const result = await installAgentFromPackage({ packageName: asked, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null });
  expect(result).toMatchObject({ templateId: "tpl-fresh", packageName, packageVersion });
  expect(materialize).toHaveBeenCalledTimes(1);
  expect(createLocal).toHaveBeenCalledTimes(1);
  return result.checkWarnings;
}

describe("the direct install of an agent from the registry (cinatra#7013)", () => {
  // red-first-expect: expected undefined to match object
  it("installs an agent without a license, and the warning is in the result", async () => {
    serve({}, (manifest) => void delete manifest.license);
    expect(await install()).toMatchObject({ state: "checked", warnings: [{ rule: "manifest.license-missing", severity: "warning", file: "package.json" }] });
  });

  // red-first-expect: expected undefined to deeply equal
  it("installs an agent with a README that is too large to look at, and says that the look could not run", async () => {
    serve({ "README.md": "a".repeat(4 * 1024 * 1024) });
    expect(await install()).toEqual({ state: "could-not-run" });
  });

  describe("in the server log", () => {
    let output: ReturnType<typeof captureOutput>;
    beforeEach(() => {
      output = captureOutput();
    });
    afterEach(() => output.restore());
    const line = (text: string) => `[extension-check] ${served.manifest.name}@${served.manifest.version}: ${text}`;

    // red-first-pin: has no line for an agent without warnings
    it("has no line for an agent without warnings", async () => {
      serve();
      expect(await install()).toEqual({ state: "checked", warnings: [] });
      expect(output.ofTheCheck()).toEqual([]);
    });

    // red-first-expect: expected [] to deeply equal
    it("has the warning about an agent without a license", async () => {
      serve({}, (manifest) => void delete manifest.license);
      await install();
      expect(output.ofTheCheck()).toEqual([line("warning [manifest.license-missing] package.json")]);
    });

    // red-first-expect: expected [] to deeply equal
    it("names the agent that is installed, also where another name was asked for", async () => {
      serve({}, (manifest) => void delete manifest.license);
      await install("@example-org/another-agent");
      expect(output.ofTheCheck()).toEqual([line("warning [manifest.license-missing] package.json")]);
    });

    // red-first-pin: has no warning about an agent that is refused
    it("has no warning about an agent that is refused", async () => {
      serve({ "tools/made-up.py": "" }, (manifest) => void delete manifest.license);
      const { name: packageName, version: packageVersion } = served.manifest;
      const error = await installAgentFromPackage({ packageName, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null }).then(() => null, (thrown: unknown) => thrown);
      expect(String(error)).toContain("[roles.program-file-in-agent]");
      expect(createLocal).not.toHaveBeenCalled();
      expect(output.ofTheCheck()).toEqual([]);
    });

    // red-first-expect: expected [] to deeply equal
    it("says that the look could not run", async () => {
      serve({ "README.md": "a".repeat(4 * 1024 * 1024) });
      expect(await install()).toEqual({ state: "could-not-run" });
      expect(output.ofTheCheck()).toEqual([line("could not run at README.md; this is no clean result")]);
    });

    // Every point after the check at which this road can still refuse, in its order.
    const refuse = async () => {
      throw new Error("made-up refusal");
    };
    const change = (cinatra: Record<string, unknown>) => (manifest: Manifest) => void Object.assign((manifest as unknown as { cinatra: object }).cinatra, cinatra);
    // red-first-expect: expected [] to deeply equal
    it.each<[string, { files?: Record<string, string>; manifest?: (manifest: Manifest) => void; metadata?: object; mock?: () => unknown }, RegExp]>([
      ["the contract of the manifest", { manifest: change({ riskLevel: "made up" }) }, /riskLevel/],
      ["the compiler", { metadata: { publishes: true } }, /PUBLISHES_MISPLACED/],
      ["the claim of the name", { mock: () => claim.mockImplementationOnce(refuse) }, /made-up refusal/],
      ["the version that this application requires", { mock: () => pin.mockReturnValueOnce({ ok: false, reason: "made-up refusal" }) }, /made-up refusal/],
      ["the look for packages that depend on it", { mock: () => (claim.mockResolvedValueOnce({ id: "tpl-held", packageName: served.manifest.name, orgId: null }), store.all.mockImplementationOnce(refuse)) }, /made-up refusal/],
      ["the reading of the dependencies", { manifest: change({ agentDependencies: { "@example-org/made-up-agent": "^1.0.0" } }) }, /cannot depend on itself/],
      ["the look for its installed rows", { mock: () => store.byName.mockImplementationOnce(refuse) }, /made-up refusal/],
      ["the contract of a project template", { files: { "cinatra/project-template.json": "{}" } }, /template/i],
      ["the artifacts it says it makes", { manifest: change({ produces: [{ extensionId: "@example-org/made-up-artifact", objectTypeId: "@example-org/made-up-artifact:made-up" }] }) }, /produces|artifact/i],
      ["the placing of the files", { mock: () => materialize.mockImplementationOnce(refuse) }, /made-up refusal/],
      ["the record of the agent", { mock: () => createLocal.mockImplementationOnce(refuse) }, /made-up refusal/],
      ["the end of the placing", { mock: () => commit.mockImplementationOnce(refuse) }, /made-up refusal/],
    ])("has no line when %s refuses the agent, and has it when nothing does", async (_point, { files, manifest, metadata, mock }, reason) => {
      const unlicensed = (written: Manifest) => void delete written.license;
      serve(files, (written) => {
        unlicensed(written);
        manifest?.(written);
      }, metadata);
      mock?.();
      const { name: packageName, version: packageVersion } = served.manifest;
      const error = await installAgentFromPackage({ packageName, packageVersion }, { registryUrl, packageScope: "@example-org", token: "made-up", uiUrl: null }).then(() => null, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toMatch(reason);
      expect(String(error), "a rule of the check is no later refusal").not.toContain("refusing to install");
      expect(output.ofTheCheck()).toEqual([]);
      vi.clearAllMocks();
      serve({}, unlicensed);
      await install();
      expect(output.ofTheCheck()).toEqual([line("warning [manifest.license-missing] package.json")]);
    });
  });
});

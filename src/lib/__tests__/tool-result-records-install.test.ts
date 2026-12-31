// The install refuses a tool declaration the running host would refuse (cinatra#4859).
// The package is materialized for real and admitted by the real pre-finalize probe;
// every durable seam of the pipeline is inert and recorded.
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { computeRequestedPortsHash } from "@/lib/extension-host-port-grants";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { probeUpdateActivatableBeforeFinalize } from "@/lib/extension-runtime-activate";

const REGISTRY = "https://registry.cinatra.ai";
const VERSION = "0.0.1";
const GOOD = { typeId: "@example/records:sent", resultField: "record" };

let work: string;
beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "cinatra-records-install-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true }).catch(() => undefined);
});

/** A connector whose one tool is declared as given, packed and served as the registry would. */
async function pack(name: string, declaration: Record<string, unknown>) {
  const root = path.join(work, name);
  const src = path.join(root, "src", "package");
  await mkdir(src, { recursive: true });
  const packageName = `@example/${name}-connector`;
  await writeFile(path.join(src, "package.json"), JSON.stringify({
    name: packageName,
    version: VERSION,
    cinatra: { kind: "connector", serverEntry: "./register.mjs", requestedHostPorts: ["mcp"], sdkAbiRange: "^2" },
  }));
  await mkdir(path.join(src, "cinatra"));
  await writeFile(path.join(src, "cinatra", "config.json"), JSON.stringify({ formatVersion: 1, access: { scope: { default: "workspace" } } }));
  await writeFile(path.join(src, "register.mjs"), `export function register(ctx) {
  ctx.mcp.registerTool({ name: "example_send", handler: async () => ({}), ...${JSON.stringify(declaration)} });
}`);
  const file = path.join(root, "pack.tgz");
  await tar.c({ gzip: true, cwd: path.join(root, "src"), file }, ["package"]);
  const bytes = await readFile(file);
  const integrity = sriForBytes(bytes, "sha512");
  const storeRoot = path.join(root, "store");
  const materialize = () =>
    materializePackageToStore(
      { packageName, version: VERSION, expectedIntegrity: integrity, registryUrl: REGISTRY, storeRoot },
      { fetchTarball: async () => ({ bytes, integrity }) },
    );
  return { packageName, storeRoot, integrity, materialize };
}

async function install(name: string, declaration: Record<string, unknown>) {
  const made = await pack(name, declaration);
  const durable: string[] = [];
  const deps = makeTestInstallPipelineDeps({
    resolveIntegrity: async () => ({ integrity: made.integrity, registryUrl: REGISTRY }),
    materialize: made.materialize,
    readRequestedPorts: async () => ["mcp"],
    readGrantForScope: async () => ({
      orgId: null, status: "approved", approvedPorts: ["mcp"], requestedPortsHash: computeRequestedPortsHash(["mcp"]),
    }) as never,
    verifyActivatableBeforeFinalize: probeUpdateActivatableBeforeFinalize,
    beginInstallOp: async () => void durable.push("begin"),
    finalizeInstallOp: async () => void durable.push("finalize"),
  });
  const run = installExtensionFromRegistry(
    { packageName: made.packageName, version: VERSION, orgId: null, installOpId: `op-${name}`, storeRoot: made.storeRoot } as never,
    deps,
  );
  return { run, durable, made };
}

describe("the records a tool states, at install", () => {
  it("installs a connector whose declaration the host takes", async () => {
    const { run, durable } = await install("good", { records: GOOD });
    await expect(run).resolves.toBeDefined();
    expect(durable).toEqual(["begin", "finalize"]);
  });

  it.each([
    ["a tool that states records and is marked read-only", "readonly", { records: GOOD, annotations: { readOnlyHint: true } }, /cannot be marked readOnlyHint/],
    ["a declaration without a result field", "unreadable", { records: { typeId: GOOD.typeId } }, /must name a .typeId. and a .resultField./],
  ])("refuses %s before anything is recorded", async (_title, name, declaration, why) => {
    const { run, durable } = await install(name, declaration);
    // Read as a value, so that a failure here is an assertion of the test itself.
    const outcome = await run.then(() => "installed", (error: Error) => error.message);
    expect(outcome).toMatch(why);
    expect(durable).toEqual([]);
  });

  it("refuses records on a version that is installed beside the default one", async () => {
    const made = await pack("beside", { records: GOOD });
    const mat = await made.materialize();
    const probe = (nonDefaultVersion: boolean) =>
      probeUpdateActivatableBeforeFinalize({
        packageName: made.packageName, orgId: null, storeDir: mat.storeDir, storeRoot: made.storeRoot,
        integrity: mat.integrity, contentHash: mat.contentHash, approvedPorts: ["mcp"], nonDefaultVersion,
      });
    expect(await probe(false)).toMatchObject({ ok: true });
    expect(await probe(true)).toMatchObject({ ok: false, reason: expect.stringContaining("only the default version") });
  });
});

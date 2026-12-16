// cinatra#6094: the package store has no organization in its path, so two
// organizations that install the same bytes share one directory. These tests run
// the install pipeline with the production materializer and deletion over a real
// store on disk: org B has the package, org A's attempt is refused.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as tar from "tar";

const PKG = "@made-up-scope/shared-connector";
const REGISTRY = "https://registry.cinatra.ai";

let tarball: Buffer;
type Row = { status: string; organizationId: string | null; source: unknown };
const rows = vi.hoisted(() => ({ read: async (): Promise<unknown[]> => [] }));

vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstalledExtensionsByPackageName: () => rows.read(),
}));
// The registry download is the only part replaced.
vi.mock("@/lib/extension-package-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-package-store")>();
  return {
    ...actual,
    materializePackageToStore: (input: Parameters<typeof actual.materializePackageToStore>[0]) =>
      actual.materializePackageToStore(input, {
        fetchTarball: async () => ({ bytes: tarball, integrity: input.expectedIntegrity }),
      }),
  };
});

import {
  installExtensionFromRegistry,
  installExtensionFromSuppliedSnapshot,
  makeDefaultInstallPipelineDeps,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import {
  makeDefaultSuppliedInstallPipelineDeps,
  makeTestSuppliedInstallPipelineDeps,
} from "@/lib/extension-install-pipeline-deps";
import { sriForBytes } from "@/lib/extension-package-store-core";

let work: string;
let storeRoot: string;
let n = 0;

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), "shared-store-"));
  mkdirSync(path.join(work, "package"));
  writeFileSync(
    path.join(work, "package", "package.json"),
    JSON.stringify({ name: PKG, version: "1.0.0", cinatra: { kind: "connector" } }),
  );
  await tar.c({ gzip: true, cwd: work, file: path.join(work, "p.tgz") }, ["package"]);
  tarball = readFileSync(path.join(work, "p.tgz"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));
beforeEach(() => {
  storeRoot = path.join(work, `store-${(n += 1)}`);
  rows.read = async () => [];
});

const trusted = { trustedActivationHosts: () => ["registry.cinatra.ai"], allowMarketplaceBootstrapTrust: () => true };
const untrusted = { trustedActivationHosts: () => [], allowMarketplaceBootstrapTrust: () => false };
const failedProbe = {
  ...trusted,
  verifyActivatableBeforeFinalize: async () => ({ supersedes: false, ok: false, reason: "register() threw" }),
};
/** A gate that reports nothing about the directory itself. */
const failedGate = { ...trusted, readDeclaredCompat: async () => ({ sdkAbiRange: "^999" }) };

/** One organization's install over the shared store; returns the directory and the refusal. */
async function install(orgId: string, over: Partial<InstallPipelineDeps>) {
  const real = await makeDefaultInstallPipelineDeps();
  let mat!: Awaited<ReturnType<InstallPipelineDeps["materialize"]>>;
  const error = await installExtensionFromRegistry(
    { packageName: PKG, version: "1.0.0", orgId, storeRoot },
    {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: sriForBytes(tarball, "sha512"), registryUrl: REGISTRY }),
      materialize: async (i) => (mat = await real.materialize(i)),
      gcStoreDir: real.gcStoreDir,
      isStoreDigestInUse: real.isStoreDigestInUse,
      ...over,
    },
  ).then(
    () => null,
    (e: Error) => e,
  );
  return { mat, error };
}

const onDisk = (dir: string) => existsSync(path.join(dir, "package.json")) && existsSync(`${dir}.tgz`);

describe("a refused install and the directory of another organization", () => {
  it.each([
    ["the trust refusal", untrusted],
    ["the activation probe", failedProbe],
    ["another pipeline refusal", failedGate],
  ])("%s keeps the directory org B installed before", async (_name, refusal) => {
    const b = await install("org-b", trusted);
    expect(b.error).toBeNull();
    const a = await install("org-a", refusal);
    expect(a.error).toBeInstanceOf(Error);
    expect(a.mat.storeDir).toBe(b.mat.storeDir);
    expect(onDisk(b.mat.storeDir)).toBe(true);
  });

  it.each([
    ["the trust refusal", untrusted],
    ["the activation probe", failedProbe],
  ])("%s reports the kept directory as kept on purpose, never as leftover to clear", async (_name, refusal) => {
    await install("org-b", trusted);
    const { error } = await install("org-a", refusal);
    expect(error!.message).toContain("kept on purpose because another installation may use it");
    expect(error!.message).not.toMatch(/need clearing|were removed|was GC'd/);
  });

  it.each([
    ["the trust refusal", untrusted],
    ["the activation probe", failedProbe],
  ])("%s still reports a failed cleanup of its own directory as leftover to clear", async (_name, refusal) => {
    const { error } = await install("org-a", {
      ...refusal,
      gcStoreDir: async () => {
        throw new Error("EBUSY");
      },
    });
    expect(error!.message).toContain("still on disk and need clearing");
    expect(error!.message).not.toContain("kept on purpose");
  });

  it.each([
    ["the trust refusal", untrusted, "were removed"],
    ["the activation probe", failedProbe, "was GC'd"],
    ["another pipeline refusal", failedGate, ""],
  ])("%s deletes the directory it placed itself, so no refused digest stays beside a live one", async (_name, refusal, says) => {
    const { mat, error } = await install("org-a", refusal);
    expect(error!.message).toContain(says);
    expect(existsSync(mat.storeDir)).toBe(false);
    expect(existsSync(`${mat.storeDir}.tgz`)).toBe(false);
  });

  it("keeps a directory it placed when org B's live row names the digest by then, or when the rows cannot be read", async () => {
    let digest = "";
    const bInstallsMeanwhile = {
      ...untrusted,
      readRequestedPorts: async (dir: string) => {
        digest = path.basename(dir);
        return [];
      },
    };
    const row = (status: string): Row => ({ status, organizationId: "org-b", source: { activeDigest: digest } });
    rows.read = async () => [row("active")];
    const live = await install("org-a", bInstallsMeanwhile);
    expect(live.error!.message).toContain("kept on purpose");
    expect(onDisk(live.mat.storeDir)).toBe(true);

    rmSync(storeRoot, { recursive: true, force: true });
    rows.read = async () => {
      throw new Error("database unavailable");
    };
    expect(onDisk((await install("org-a", bInstallsMeanwhile)).mat.storeDir)).toBe(true);

    rmSync(storeRoot, { recursive: true, force: true });
    rows.read = async () => [row("archived"), { ...row("active"), source: { activeDigest: "another" } }, { ...row("active"), source: null }];
    expect(existsSync((await install("org-a", bInstallsMeanwhile)).mat.storeDir)).toBe(false);
  });

  it("a supplied package whose content digest does not match keeps org B's directory and deletes its own", async () => {
    const real = await makeDefaultSuppliedInstallPipelineDeps();
    const supplied = (orgId: string) => {
      let dir = "";
      return installExtensionFromSuppliedSnapshot(
        {
          packageName: PKG,
          version: "1.0.0",
          orgId,
          storeRoot,
          supplied: { tarball, provenance: { type: "local", path: "p.tgz", contentDigest: "a".repeat(64) } },
        },
        makeTestSuppliedInstallPipelineDeps({
          materializeSupplied: async (i) => {
            const mat = await real.materializeSupplied(i);
            dir = mat.storeDir;
            return mat;
          },
          gcStoreDir: real.gcStoreDir,
          treeDigest: "b".repeat(64),
        }),
      ).then(
        () => ({ dir, message: "" }),
        (e: Error) => ({ dir, message: e.message }),
      );
    };
    const own = await supplied("org-a");
    expect(own.message).toContain("content digest");
    expect(existsSync(own.dir)).toBe(false);

    const b = await install("org-b", trusted);
    const a = await supplied("org-a");
    expect(a.dir).toBe(b.mat.storeDir);
    expect(onDisk(b.mat.storeDir)).toBe(true);
  });
});

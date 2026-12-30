// A PACKAGE MADE BY THE COMMAND-LINE SCAFFOLD, INSTALLED (cinatra#5580).
//
// `cinatra create-extension` lives in another repository, so nothing here noticed
// when its templates and the install's rules moved apart. This suite makes a
// package of each kind with the real scaffold, packs it with `npm pack`, signs it
// with a key it makes itself, and installs it with `installExtensionFromRegistry`
// and the PRODUCTION pipeline dependencies: every gate and the pre-finalize probe
// are the real ones. Then it takes the first step the kind's own code takes with
// an installed package.
//
// THE SCAFFOLD is read from GitHub at SCAFFOLD_COMMIT, a commit of cinatra-cli's
// main branch: no release is needed, and a template change reaches this suite when
// the commit here is raised. The fetch is the one CI puts the pinned companion
// repositories on disk with (`syncOneRepo`: depth 1, HEAD verified, a transient
// network failure tried three times). When GitHub still does not answer, this file
// fails, as that step does: a skip would report a package as installable that
// nothing looked at.
//
// STOOD IN: the registry (the packed bytes are handed over) and every database
// write or read, the run of a connector's migrations included. The dependency gate
// is the real one, over a snapshot that holds only the package itself. So this suite does
// not prove an install on a running instance.
//
// WHAT INSTALLS: every kind as the scaffold leaves it, once signed. The
// connector's server entry is JavaScript, so it needs no build step, and the
// release builder passes it through. REFUSED BY DESIGN, and asserted with the
// gate's own words, with no durable write: an unsigned connector (under the
// default settings it is not trusted; where unsigned packages are allowed, its
// host port is not granted). Also refused: a package whose required dependency is not
// installed.

import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assertForwardInstallClosureForPackage } from "@cinatra-ai/extensions/dependency-closure";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";
import { objectTypeRegistry } from "@cinatra-ai/objects";
import { registerArtifactExtensionDir } from "@cinatra-ai/objects/register-artifact-extensions";
import { buildAgentTemplateInstallSeed } from "../../../packages/agents/src/build-agent-template-seed";
import { parseAgentPackageManifestForInstall } from "../../../packages/agents/src/verdaccio/package-contract";
import { defaultRepoSyncDeps, syncOneRepo } from "../../../packages/cli/src/dev-repo-sync.mjs";
import { scanSkillExtensions } from "../../../packages/skills/src/extension-skill-resolver";
import { buildServerEntryPack } from "../../../scripts/extensions/build-server-entry.mjs";
import { readAssistantInstallSignalsFromStore } from "@/lib/assistant-declaration-host";
import {
  __resetCapabilityRegistry,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import { resolveInstallAnchor } from "@/lib/extension-install-anchor";
import {
  installExtensionFromRegistry,
  makeDefaultInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { materializePackageToStore } from "@/lib/extension-package-store";
import { sriForBytes, type ExtensionStoreKind } from "@/lib/extension-package-store-core";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";

// The boot loader runs a signed connector's migrations against the database first.
vi.mock("@/lib/extension-migration-host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-migration-host")>()),
  applyMigrationUnionForTrustedRecords: async () => ({ applied: [], refused: [] }),
}));

const SCAFFOLD_REPOSITORY = "https://github.com/cinatra-ai/cinatra-cli.git";
const SCAFFOLD_COMMIT = "fba74a3d66eeacb5c7d92579b2030f7dba60a8a6";
const SCOPE = "example-org";
const REGISTRY = "https://registry.scaffold.test";

const run = promisify(execFile);
const keys = generateExtensionSigningKeyPair();
let work: string;
let scaffoldCli: string;

beforeAll(async () => {
  work = await realpath(await mkdtemp(path.join(tmpdir(), "cinatra-scaffold-install-")));
  scaffoldCli = path.join(work, "cli");
  // A stalled transfer fails instead of blocking the worker.
  vi.stubEnv("GIT_HTTP_LOW_SPEED_LIMIT", "1000");
  vi.stubEnv("GIT_HTTP_LOW_SPEED_TIME", "60");
  syncOneRepo({
    pkgName: "the scaffold",
    url: SCAFFOLD_REPOSITORY,
    branch: "main",
    sha: SCAFFOLD_COMMIT,
    shallow: true,
    dest: scaffoldCli,
    lockSha: undefined,
    force: false,
    deps: defaultRepoSyncDeps(),
    log: console.warn,
  });

  vi.stubEnv("CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS", keys.publicKeyDerB64);
  vi.stubEnv("CINATRA_EXTENSION_REQUIRE_SIGNATURES", "true");
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL", REGISTRY);
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN", "read-token");
  vi.stubEnv("CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE", "scope-based");
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  __resetCapabilityRegistry();
  await rm(work, { recursive: true, force: true });
});

/** `cinatra create-extension <args>`, through the command's own handler. */
async function scaffold(label: string, args: string[]): Promise<string> {
  const parent = path.join(work, label);
  await mkdir(parent);
  const { stdout } = await run(process.execPath, [
    "--input-type=module",
    "-e",
    "const { runCreateExtension } = await import(process.argv[1]); await runCreateExtension(process.argv.slice(2));",
    pathToFileURL(path.join(scaffoldCli, "src/authoring/cli.mjs")).href,
    ...args,
    "--dir",
    parent,
    "--yes",
  ]);
  const created = stdout.match(/^ {2}(\/.*)$/m)?.[1];
  if (!created) throw new Error(`the scaffold named no folder:\n${stdout}`);
  return created;
}

/** Pack the folder and sign the tarball, as a signed publish leaves it. */
async function packSigned(packageDir: string) {
  const { stdout } = await run(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", work],
    { cwd: packageDir },
  );
  const manifest = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  const bytes = await readFile(path.join(work, JSON.parse(stdout)[0].filename));
  const integrity = sriForBytes(bytes, "sha512");
  const name = manifest.name as string;
  const version = manifest.version as string;
  return {
    name,
    version,
    kind: manifest.cinatra.kind as ExtensionStoreKind,
    bytes,
    integrity,
    signature: signExtension({ packageName: name, version, integrity }, keys.privateKeyPkcs8DerB64),
  };
}

type Provenance = Parameters<InstallPipelineDeps["recordProvenance"]>[0];

/**
 * Install through the real pipeline; throws what the pipeline throws. `writes`
 * receives the name of every durable write the pipeline asks for, so a refusal
 * can be checked to have written nothing.
 */
async function install(
  packageDir: string,
  { signed = true, writes = [] }: { signed?: boolean; writes?: string[] } = {},
) {
  const pkg = await packSigned(packageDir);
  const storeRoot = path.join(work, "store", path.basename(path.dirname(packageDir)), path.basename(packageDir));
  let provenance: Provenance | undefined;
  let approvedPorts: string[] | undefined;
  let phase: string | undefined;
  let storeDir = "";
  let edges: Parameters<InstallPipelineDeps["persistDependencyEdges"]>[0]["dependencies"] = [];
  const migrated: string[] = [];
  const record = (seam: string) => async () => {
    writes.push(seam);
  };

  const deps: InstallPipelineDeps = {
    ...(await makeDefaultInstallPipelineDeps()),
    // The registry.
    resolveIntegrity: async () => ({
      integrity: pkg.integrity,
      registryUrl: REGISTRY,
      signature: signed ? pkg.signature : undefined,
    }),
    materialize: async (input) => {
      const materialized = await materializePackageToStore(
        { ...input, plan: input.plan ?? null, expectedClosureHash: input.expectedClosureHash ?? null },
        { fetchTarball: async () => ({ bytes: pkg.bytes, integrity: pkg.integrity }) },
      );
      storeDir = materialized.storeDir;
      return materialized;
    },
    // The database.
    recordProvenance: async (write) => {
      writes.push("recordProvenance");
      provenance = write;
    },
    readActiveDigest: async () => provenance?.digest ?? null,
    persistDependencyEdges: async (input) => {
      writes.push("persistDependencyEdges");
      edges = input.dependencies;
    },
    persistAccessDeclaration: record("persistAccessDeclaration"),
    persistWidgetAuthTokenKeys: record("persistWidgetAuthTokenKeys"),
    persistConnectorConnectionDeclaration: record("persistConnectorConnectionDeclaration"),
    chooseInstallRow: async () => {},
    readCurrentAssistantDeclaration: async () => null,
    persistAssistantDeclaration: record("persistAssistantDeclaration"),
    recordRequestedGrant: record("recordRequestedGrant"),
    approveGrant: async (grant) => {
      writes.push("approveGrant");
      approvedPorts = grant.approvedPorts;
    },
    restoreGrant: record("restoreGrant"),
    recordRequestedOwnershipGrant: record("recordRequestedOwnershipGrant"),
    approveOwnershipGrant: record("approveOwnershipGrant"),
    recordWidgetStreamMetadataGrant: record("recordWidgetStreamMetadataGrant"),
    readGrantForScope: async () => null,
    applyMigrations: async (input) => {
      writes.push("applyMigrations");
      migrated.push(input.packageName);
    },
    beginInstallOp: record("beginInstallOp"),
    advanceInstallOpPhase: async (op) => {
      writes.push("advanceInstallOpPhase");
      phase = op.phase;
    },
    finalizeInstallOp: async () => {
      writes.push("finalizeInstallOp");
      phase = "finalized";
    },
    readInstallOp: async () => null,
    isStoreDirInUse: async () => false,
    assertForwardInstallClosure: async ({ packageName, orgId }) => {
      const self: InstalledExtension = {
        id: "scaffolded",
        packageName,
        ownerLevel: "platform",
        ownerId: null,
        organizationId: orgId,
        kind: pkg.kind,
        status: "active",
        source: { type: "local", path: storeDir, resolvedCommitOrTreeHash: "tree" },
        requiredInProd: false,
        dependencies: edges,
        manifestHash: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      assertForwardInstallClosureForPackage(packageName, [self], { organizationId: orgId });
    },
    admitInstalledChatTools: record("admitInstalledChatTools"),
    activateInProcess: async () => ({ activated: false }),
  };
  await installExtensionFromRegistry(
    { packageName: pkg.name, version: pkg.version, orgId: null, storeRoot, expectedKind: pkg.kind },
    deps,
  );
  expect(phase, `${pkg.name}: the install finalized`).toBe("finalized");

  /** What the boot loader does with the installed package. */
  const load = () =>
    loadRuntimePackageExtensions(storeRoot, {
      resolveInstallAnchor: (packageName) =>
        resolveInstallAnchor(packageName, {
          orgId: null,
          readActiveInstall: async () => ({
            status: "active",
            source: {
              type: "verdaccio",
              version: provenance!.version,
              registryUrl: provenance!.registryUrl,
              integrity: provenance!.integrity,
              contentHash: provenance!.contentHash,
              signature: provenance!.signature ?? undefined,
              activeDigest: provenance!.digest ?? undefined,
            },
          }),
          readGrant: async () =>
            approvedPorts ? { status: "approved", approvedPorts, orgId: null } : null,
          readInstallOp: async () => ({ phase: "finalized", digest: provenance!.digest }),
        }),
    });
  return { ...pkg, storeRoot, storeDir, migrated, load };
}

/** The agent install's own reading of the installed package. */
async function readAgent(installed: Awaited<ReturnType<typeof install>>) {
  const manifest = parseAgentPackageManifestForInstall(
    JSON.parse(await readFile(path.join(installed.storeDir, "package.json"), "utf8")),
    installed.name,
  );
  return buildAgentTemplateInstallSeed({
    extractedTempDir: installed.storeDir,
    packageName: installed.name,
    packageVersion: installed.version,
    manifest,
  });
}

describe("a package made by the scaffold installs through the registry road", () => {
  it.each([
    ["an agent", "agent", [], undefined],
    ["an assistant", "assistant", ["--assistant"], "sample"],
  ])("%s: installs, and its template is built", async (_, label, flags, tag) => {
    const installed = await install(
      await scaffold(label, ["agent", "sample", "--scope", SCOPE, ...flags]),
    );
    const { declaration } = await readAssistantInstallSignalsFromStore(installed.storeDir);
    expect(declaration?.block.preferredTag, "only the assistant declares an assistant").toBe(tag);
    const template = await readAgent(installed);
    expect(template.name).toBe("Sample");
    expect(Object.keys(template.inputSchema.properties as object)).toEqual(["input"]);
  }, 120_000);

  it.each([
    ["an artifact", "artifact", [], undefined],
    ["an artifact with its own renderer", "artifact-ui", ["--with-ui"], "./src/renderers/detail.tsx"],
  ])("%s: installs, and its declared type is registered", async (_, label, flags, renderer) => {
    const installed = await install(
      await scaffold(label, ["artifact", label, "--scope", SCOPE, ...flags]),
    );
    await registerArtifactExtensionDir(installed.storeDir);
    expect(objectTypeRegistry.getTypesForPackage(installed.name)).toEqual([
      `${installed.name}:${label}`,
    ]);
    const { cinatra } = JSON.parse(await readFile(path.join(installed.storeDir, "package.json"), "utf8"));
    expect(cinatra.artifact.ui?.renderers.detail.entry).toBe(renderer);
    if (renderer) await access(path.join(installed.storeDir, renderer));
  }, 120_000);

  // The scaffold makes a skill package only in a first-party scope.
  it("a skill: installs, and the skill scan finds its skill", async () => {
    const installed = await install(await scaffold("skill", ["skill", "sample"]));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", installed.storeRoot);
    const found = (await scanSkillExtensions()).find((entry) => entry.pkgName === installed.name);
    expect(found).toMatchObject({ kind: "skill", slugs: ["sample"] });
  }, 120_000);

  it("a package that requires one that is not installed is refused", async () => {
    const dir = await scaffold("requires", ["artifact", "requires", "--scope", SCOPE]);
    const file = path.join(dir, "package.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    manifest.cinatra.dependencies = [
      {
        packageName: `@${SCOPE}/absent-artifact`,
        kind: "artifact",
        edgeType: "runtime",
        requirement: "required",
        versionConstraint: { kind: "semver-range", range: "*" },
      },
    ];
    await writeFile(file, JSON.stringify(manifest));
    await expect(install(dir)).rejects.toThrow(/requires @example-org\/absent-artifact \(missing\)/);
  }, 120_000);

  it("a connector: installs as the scaffold leaves it, and so does the release builder's pack", async () => {
    const source = await scaffold("connector", ["connector", "sample", "--scope", SCOPE]);
    const built = path.join(work, "connector-built", "package");
    expect((await buildServerEntryPack({ packageDir: source, outDir: built })).mode).toBe("passthrough");

    for (const dir of [source, built]) {
      __resetCapabilityRegistry();
      const writes: string[] = [];
      const installed = await install(dir, { writes });
      expect(writes).toEqual(
        expect.arrayContaining(["beginInstallOp", "recordRequestedGrant", "approveGrant", "applyMigrations", "recordProvenance", "finalizeInstallOp"]),
      );
      expect(installed.migrated).toEqual([installed.name]);
      expect(await installed.load()).toContainEqual({ packageName: installed.name, status: "registered" });
      expect(resolveCapabilityProviders("example-capability").map((p) => p.packageName)).toEqual([
        installed.name,
      ]);
    }
  }, 120_000);

  /** Run `body` with the named trust settings; `undefined` leaves one unset. */
  async function withSettings(settings: Record<string, string | undefined>, body: () => Promise<void>) {
    const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    try {
      await body();
    } finally {
      for (const [name, value] of before) vi.stubEnv(name, value);
    }
  }

  const TRUST_SETTINGS_UNSET = {
    CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS: undefined,
    CINATRA_EXTENSION_REQUIRE_SIGNATURES: undefined,
    CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP: undefined,
  };

  it("an unsigned connector under the default settings: not trusted, nothing written", async () => {
    const source = await scaffold("unsigned", ["connector", "sample", "--scope", SCOPE]);
    await withSettings(TRUST_SETTINGS_UNSET, async () => {
      const writes: string[] = [];
      await expect(install(source, { signed: false, writes })).rejects.toThrow(
        /refused before anything was committed: signature required \(no verified signature, and marketplace-bootstrap trust is disabled\)/,
      );
      expect(writes).toEqual([]);
    });
  }, 120_000);

  // The transition setting trusts an unsigned package but grants it no host
  // port, so its register(ctx) fails the probe before anything is committed.
  it("an unsigned connector where unsigned packages are allowed: fails the probe, nothing written", async () => {
    const source = await scaffold("unsigned-allowed", ["connector", "sample", "--scope", SCOPE]);
    await withSettings(
      { ...TRUST_SETTINGS_UNSET, CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP: "true" },
      async () => {
        const writes: string[] = [];
        await expect(install(source, { signed: false, writes })).rejects.toThrow(
          /could not activate .*host port "capabilities"\.registerProvider accessed but NOT GRANTED/,
        );
        expect(writes).toEqual([]);
      },
    );
  }, 120_000);
});

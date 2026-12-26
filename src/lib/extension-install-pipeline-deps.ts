import "server-only";

// ---------------------------------------------------------------------------
// InstallPipelineDeps CONSTRUCTION — the DI-wiring vertical slice of the
// extension install pipeline. Extracted VERBATIM from
// `extension-install-pipeline.ts` (file-size ratchet; the pipeline file is a
// tracked architecture bottleneck) so the orchestration (`installExtensionFromRegistry`)
// and its type surface stay in the pipeline module while ALL dependency
// construction lives here:
//   - `makeDefaultInstallPipelineDeps` — the production seam writer (real
//     materializer + canonical store + grant/journal stores; gatekept-install
//     broker routing);
//   - `makeTestInstallPipelineDeps` — the fully-wired INERT deps for unit tests.
//   - `withOwnStoreDirDisposal` / `isStoreDirInUse` — the rule for what the
//     `gcStoreDir` dep may delete (cinatra#6094).
// The pipeline module RE-EXPORTS the two factories, so every caller's import path
// (`@/lib/extension-install-pipeline`) is byte-for-byte unchanged. Pure code
// motion: no behaviour change, no signature drift.
//
// The type-only `InstallPipelineDeps` import below is erased at build time, so
// there is NO runtime import cycle (pipeline → deps is the only value edge).
// ---------------------------------------------------------------------------

import path from "node:path";

import { makeOwnershipGrantInstallDeps } from "@/lib/extension-capability-ownership-grants";
import { readConnectorAccessDeclarationFromStore } from "@/lib/connector-access-config-host";
import { readAssistantInstallSignalsFromStore } from "@/lib/assistant-declaration-host";
import { readSkillPackagingSignalsFromStore } from "@/lib/skill-packaging-install-gate";
import {
  isExtensionStoreKind,
  isStoreDigestSegment,
  storeDigestDirV2,
  storeSlugSegments,
} from "@/lib/extension-package-store-core";
import type { InstallPipelineDeps, SuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline";

type Prefetched = import("@cinatra-ai/extensions").ExtensionActivateAnchor["prefetched"];

export async function prefetchRegistryUpdate(packageName: string, version: string): Promise<Prefetched> {
  const { fetchExtensionTarballBytes, resolveExtensionDistIntegrity } = await import("@cinatra-ai/registries");
  const { isGatekeptInstallEnabled, isUnspecifiedVersion, resolveGatekeptInstallConfig } = await import(
    "@/lib/gatekept-install"
  );
  const grant = isGatekeptInstallEnabled() ? await resolveGatekeptInstallConfig(packageName, version) : null;
  const packageVersion = grant ? grant.authorize.resolvedVersion : version;
  if (grant && !isUnspecifiedVersion(version) && version !== packageVersion) {
    throw new Error(`Broker authorized ${packageName}@${packageVersion}, but ${version} was requested`);
  }
  const config = grant ? grant.config : await (await import("@/lib/verdaccio-config")).loadVerdaccioConfigForServer();
  const dist = await resolveExtensionDistIntegrity({ packageName, packageVersion, includeManifest: true }, config);
  if (grant && [dist.resolvedVersion, dist.manifest?.version].some((v) => v != null && v !== packageVersion)) {
    throw new Error(`Registry record does not match the authorized version of ${packageName}@${packageVersion}`);
  }
  const record = grant
    ? {
        ...dist,
        resolvedVersion: packageVersion,
        registryUrl: (await import("@/lib/deployment-registry-config")).getPublicRegistryIdentityUrl(),
      }
    : dist;
  const { verifyRegistryRecord } = await import("@/lib/extension-registry-record");
  const { planExecutionOrder } = await import("@/lib/extension-materialization-plan-core");
  const { MAX_PLAN_TOTAL_TARBALL_BYTES } = await import("@/lib/extension-materialization-plan-executor");
  const { resolvedVersion, plan } = verifyRegistryRecord({ packageName, version: packageVersion }, record);
  const files = new Map<string, import("@/lib/extension-package-store").FetchTarballResult>();
  const root = { name: packageName, version: resolvedVersion, integrity: record.integrity };
  let total = 0;
  for (const node of [root, ...(plan ? planExecutionOrder(plan) : [])]) {
    const { name, version: packageVersion, integrity: expectedIntegrity } = node;
    const key = JSON.stringify([name, packageVersion, expectedIntegrity]);
    if (files.has(key)) continue;
    const file = await fetchExtensionTarballBytes({ packageName: name, packageVersion, expectedIntegrity }, config);
    if (node !== root) total += file.bytes.length;
    if (total > MAX_PLAN_TOTAL_TARBALL_BYTES) {
      throw new Error("Plan tarballs exceed the size limit");
    }
    files.set(key, file);
  }
  return {
    packageName, version, record,
    async fetchTarball(input) {
      const file = files.get(JSON.stringify([input.packageName, input.packageVersion, input.expectedIntegrity]));
      if (!file) throw new Error("Unexpected update tarball");
      return file;
    },
  };
}

/**
 * Wire the production install-pipeline defaults (the seam writer):
 *  - `resolveIntegrity` → `resolveExtensionDistIntegrity` (sha512 SRI root +
 *    additive sha256), authed via `loadVerdaccioConfigForServer()` on the legacy
 *    (flag-OFF) path, or via the broker grant on the gatekept (flag-ON) path —
 *    the latter requires NO server credentials and returns the FINAL registry
 *    identity (not the broker URL) for trust classification;
 *  - `materialize` → `materializePackageToStore` (the SRI-checked materializer);
 *  - `readRequestedPorts` → the manifest's `cinatra.requestedHostPorts`;
 *  - `readDeclaredCompat` → the manifest's `cinatra.sdkAbiRange` (the
 *    HOST-COMPAT GATE's basis);
 *  - `recordProvenance` → `sourceSwitchExtension` (the ONLY sanctioned provenance
 *    writer; persists the REAL integrity + content hash + the new attestedSha256);
 *  - `recordRequestedGrant` / `approveGrant` → the host-port grant store;
 *  - the install-op journal hooks → the install-ops journal store.
 *
 * The LIVE production caller is `runHostExtensionInstallAndActivate` in
 * `src/lib/extension-runtime-activate.ts`: the
 * `extensions_install` dispatch hook resolves the canonical verdaccio row, then
 * calls `makeDefaultInstallPipelineDeps()` + `installExtensionFromRegistry(...)`
 * to drive the REAL-integrity pipeline against the real registry. This factory
 * also exists so the DI defaults are wired + unit-testable.
 */
export async function makeDefaultInstallPipelineDeps(boundRowId?: string, prefetched?: Prefetched): Promise<InstallPipelineDeps> {
  const { resolveExtensionDistIntegrity } = await import("@cinatra-ai/registries");
  const { materializePackageToStore } = await import("@/lib/extension-package-store");
  const [{ readRequestedHostPortsFromStore }, { makeHostPortGrantInstallDeps }] = await Promise.all([import("@/lib/extension-host-port-grants"), import("@/lib/extension-host-port-grant-install-deps")]);
  const { beginInstallOp, advanceInstallOpPhase, finalizeInstallOp, readInstallOp } = await import("@/lib/extension-install-ops");
  const { makeCanonicalRowInstallDeps } = await import("@/lib/extension-install-canonical-row-deps");
  const { isGatekeptInstallEnabled, resolveGatekeptInstallConfig } = await import("@/lib/gatekept-install");

  // Gatekept install: when ON, resolveIntegrity + materialize fetch
  // through the marketplace broker read-proxy (grant as token, broker base as
  // registry). pacote still re-verifies the sha512 SRI over the downloaded
  // bytes on EVERY path. Provenance + trust classification, however, see the
  // FINAL `registry.cinatra.ai` identity (NOT the broker URL) — the broker is
  // only a delivery mechanism.
  //
  // The final registry identity is the deployment's PUBLIC registry URL — a
  // public, credential-free URL (`loadDeploymentRegistryConfig().publicRegistryUrl`;
  // the read credential lives in the separate `publicReadToken` field, never in
  // this URL). Resolving it this way means a gatekept (consumer-only) install
  // NEVER needs server registry credentials. `loadVerdaccioConfigForServer()`
  // (which DOES require server creds) is only loaded LAZILY inside the legacy
  // flag-OFF branches below — so the flag-OFF path is byte-for-byte unchanged
  // and the flag-ON path stays credential-free.
  const { getPublicRegistryIdentityUrl } = await import("@/lib/deployment-registry-config");
  const finalRegistryUrl = getPublicRegistryIdentityUrl();

  // Lazy server-cred loader for the legacy (flag-OFF) direct-read path ONLY.
  // Never invoked when gatekept install is ON.
  const loadServerRegistryConfig = async () => {
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    return loadVerdaccioConfigForServer();
  };

  return {
    resolveIntegrity: async (packageName, version) => {
      if (prefetched) {
        if ("error" in prefetched) throw prefetched.error;
        if (packageName !== prefetched.packageName || version !== prefetched.record.resolvedVersion) {
          throw new Error("Unexpected update package or version");
        }
        return prefetched.record;
      }
      if (isGatekeptInstallEnabled()) {
        // Broker-pointed config: registryUrl = broker base, token = opaque grant.
        // We fetch the packument THROUGH the broker to read dist.integrity, but
        // the returned `registryUrl` MUST be the FINAL registry identity — the
        // upper orchestration classifies trust from this URL (a trusted
        // first-party package would otherwise be mis-classified UNTRUSTED
        // because broker base != registry.cinatra.ai). SRI is unchanged: the
        // sha512 dist.integrity read through the broker is the same digest the
        // registry serves, and pacote re-verifies it over the bytes.
        const { config } = await resolveGatekeptInstallConfig(packageName, version);
        const resolved = await resolveExtensionDistIntegrity({ packageName, packageVersion: version }, config);
        return { ...resolved, registryUrl: finalRegistryUrl };
      }
      const config = await loadServerRegistryConfig();
      return resolveExtensionDistIntegrity({ packageName, packageVersion: version }, config);
    },
    materialize: async (i) => {
      // Gatekept install: fetch the tarball bytes through the broker
      // read-proxy (grant as token, broker base as registry). pacote enforces
      // the sha512 SRI over the downloaded bytes; materializePackageToStore
      // ALSO re-verifies the SRI before writing — integrity is never weakened by
      // routing through the broker. The `registryUrl` PERSISTED on the store
      // sidecar is overridden to the FINAL registry (the broker is delivery, not
      // origin — same rule recordProvenance enforces). When OFF, the default
      // fetch path (real registry) runs unchanged.
      let fetchTarball: import("@/lib/extension-package-store").FetchTarball | undefined;
      let persistRegistryUrl = i.registryUrl;
      if (prefetched && "fetchTarball" in prefetched) {
        fetchTarball = prefetched.fetchTarball;
      } else if (isGatekeptInstallEnabled()) {
        const { config } = await resolveGatekeptInstallConfig(i.packageName, i.version);
        const { fetchExtensionTarballBytes } = await import("@cinatra-ai/registries");
        fetchTarball = (input) =>
          fetchExtensionTarballBytes(
            {
              packageName: input.packageName,
              packageVersion: input.packageVersion,
              expectedIntegrity: input.expectedIntegrity,
            },
            config,
          );
        persistRegistryUrl = finalRegistryUrl;
      }
      const mat = await materializePackageToStore(
        {
          packageName: i.packageName,
          version: i.version,
          expectedIntegrity: i.expectedIntegrity,
          registryUrl: persistRegistryUrl,
          storeRoot: i.storeRoot,
          expectedKind: i.expectedKind,
          // cinatra#181: the parsed plan + verified closureHash thread into the materializer
          // (step 4.7); per-node fetches ride the SAME injected fetchTarball seam.
          plan: i.plan ?? null,
          expectedClosureHash: i.expectedClosureHash ?? null,
        },
        fetchTarball ? { fetchTarball } : {},
      );
      return { storeDir: mat.storeDir, digest: mat.digest, integrity: mat.integrity, contentHash: mat.contentHash, reused: mat.reused };
    },
    readRequestedPorts: (storeDir) => readRequestedHostPortsFromStore(storeDir),
    // HOST-COMPAT GATE basis: the materialized manifest's `cinatra.sdkAbiRange`
    // (verified bytes — same basis as readRequestedPorts above).
    readDeclaredCompat: async (storeDir) => {
      const { readDeclaredHostCompatFromStore } = await import("@/lib/extension-host-compat");
      return readDeclaredHostCompatFromStore(storeDir);
    },
    // PARENT-SATISFIED CONTEXT-SLOT GATE basis (cinatra#3032, item 0.29): the
    // composed agent document from the materialized (verified) bytes — same
    // basis as the reads above. A package that carries no document reads null
    // and the gate is a no-op for it.
    readComposedAgentOas: async (storeDir) => {
      const { readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      try {
        const text = await readFile(join(storeDir, "cinatra", "oas.json"), "utf8");
        return JSON.parse(text) as unknown;
      } catch {
        // Absent (every non-agent extension) or unreadable — the gate has
        // nothing to check, and a malformed document is the loader's own
        // fail-loud at mount, not a second verdict here.
        return null;
      }
    },
    // DEPENDENCY EDGES (#180): dual-read over the materialized manifest
    // (canonical `cinatra.dependencies` wins; legacy `cinatra.agentDependencies`
    // projected; conflict/malformed = fail-loud throw).
    readDependencyEdges: async (storeDir) => {
      const { readManifestDependencyEdgesFromStore } = await import(
        "@cinatra-ai/extensions/manifest-dependencies"
      );
      const { edges } = await readManifestDependencyEdgesFromStore(storeDir);
      return edges;
    },
    // ACCESS DECLARATION (cinatra#951): the host reader — fail-closed resolve
    // of cinatra/config.json through the single SDK validator.
    readAccessDeclaration: (storeDir) => readConnectorAccessDeclarationFromStore(storeDir),
    // ASSISTANT PRE-FINALIZE GATE (cinatra#1874 W1): the host reader — fail-closed
    // resolve of the agent-kind cinatra/config.json assistant block + the XOR
    // executor signal, through the shared SDK parser.
    readAssistantInstallSignals: (storeDir) => readAssistantInstallSignalsFromStore(storeDir),
    // cinatra#2089 (S2): the packaging/structure verdict at the pre-journal
    // seam — one bundle per skill extension, singular `-skill`, Anthropic-clean
    // SKILL.md, and no embedded skill in a non-skill extension.
    readSkillPackagingSignals: (storeDir) => readSkillPackagingSignalsFromStore(storeDir),
    // FORWARD INSTALL GATE (#180 item 5): edgeType-aware closure check over the
    // canonical snapshot, scoped to the install's org.
    assertForwardInstallClosure: async (p) => {
      const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
      const { assertForwardInstallClosureForPackage } = await import(
        "@cinatra-ai/extensions/dependency-closure"
      );
      const allRows = await listInstalledExtensions({});
      assertForwardInstallClosureForPackage(p.packageName, allRows, {
        organizationId: p.orgId,
      });
    },
    // CANONICAL-ROW deps (extracted vertical slice — file-size ratchet):
    // recordProvenance (outcome-seam source write + `current` mirror, #792),
    // readActiveDigest (finalize cross-check basis, #792), readCurrentSource /
    // readCurrentDependencies (rollback captures), persistDependencyEdges
    // (finalize-seam edge write, #180). Gatekept install: provenance records
    // the FINAL registry identity, NEVER the broker URL (the loader classifies
    // trust on the recorded registry URL).
    ...makeCanonicalRowInstallDeps({
      boundRowId,
      provenanceRegistryUrl: (requestUrl) => (isGatekeptInstallEnabled() ? finalRegistryUrl : requestUrl),
    }),
    applyMigrations: async (i) => {
      const { applyExtensionMigrationsFromStore } = await import("@/lib/extension-migration-host");
      // cinatra#3031 (plan (C) 0.23): the installed inventory is what the
      // prefix-collision refusal compares the derived `ext_<scope>_<slug>_`
      // against — "two names can normalise to one". Read here rather than
      // defaulted to empty: an unfed check refuses nothing, and two packages
      // sharing a normalised name would share one role and one set of tables.
      const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
      const installedRows = await listInstalledExtensions({});
      await applyExtensionMigrationsFromStore({
        storeDir: i.storeDir,
        packageName: i.packageName,
        packageVersion: i.version,
        installedPackageNames: [...new Set(installedRows.map((r) => r.packageName))],
      });
    },
    preflightMigrations: async (i) => {
      const { preflightExtensionMigrationsFromStore } = await import("@/lib/extension-migration-host");
      const pre = await preflightExtensionMigrationsFromStore({
        storeDir: i.storeDir,
        packageName: i.packageName,
      });
      return pre !== null;
    },
    // Host-port grant lifecycle (record/approve/read-scope/restore) — extracted
    // to `extension-host-port-grants.ts` (pipeline is a file-size bottleneck).
    ...makeHostPortGrantInstallDeps(),
    // Capability-ownership grant lifecycle (widget-auth token-key ownership),
    // mirroring the host-port wiring. (capability-ownership grant S0)
    ...makeOwnershipGrantInstallDeps(),
    beginInstallOp: (b) => beginInstallOp(b).then(() => undefined),
    advanceInstallOpPhase: (a) => advanceInstallOpPhase(a).then(() => undefined),
    // cinatra#158: the SUPERSESSION seam — atomic demote-OLD + promote-NEW.
    finalizeInstallOp: (id) => finalizeInstallOp(id).then(() => undefined),
    readInstallOp: (pkg, oid) => readInstallOp(pkg, oid),
    // The HOT-UPDATE pre-finalize probe default: supersession detection + the
    // inert import/register probe (cinatra#793 metadata-only rule inside).
    verifyActivatableBeforeFinalize: async (i) => {
      const { probeUpdateActivatableBeforeFinalize } = await import("@/lib/extension-runtime-activate");
      return probeUpdateActivatableBeforeFinalize(i);
    },
    gcStoreDir: async (storeDir) => {
      const { rm } = await import("node:fs/promises");
      await rm(storeDir, { recursive: true, force: true });
      await rm(`${storeDir}.tgz`, { force: true }).catch(() => undefined);
    },
    isStoreDirInUse,
    activateInProcess: async (i) => {
      const { activateInstalledPackageInProcess, summarizeActivation } = await import("@/lib/extension-runtime-activate");
      const results = await activateInstalledPackageInProcess(i.packageName, i.orgId, {
        currentStoreDir: i.storeDir,
        ...(i.storeRoot ? { storeRoot: i.storeRoot } : {}),
      });
      // Shared verdict: the loader emits ONE result per phase (register, then
      // bootstrap), so success requires a registration AND no failure — a fresh
      // install whose bootstrap throws must report activated:false, not true. Reuse
      // summarizeActivation so this rule never drifts from the hot-update path.
      // (Non-fatal: a fresh install has no prior version to roll back to.)
      const { activated, reason } = summarizeActivation(results, i.packageName);
      return reason === undefined ? { activated } : { activated, reason };
    },
    // cinatra#5365: the chat class each tool of the activated version declared.
    admitInstalledChatTools: admitInstalledExtensionChatTools,
    // The atomic hot-update activator with durable-rollback-first.
    activateUpdateWithRollback: async (i) => {
      const { hotUpdateWithDurableRollback } = await import("@/lib/extension-runtime-activate");
      return hotUpdateWithDurableRollback(i.packageName, i.orgId, i.storeDir,
        { restoreDurableAnchor: i.restoreDurableAnchor, discardNewStoreDir: i.discardNewStoreDir },
        { ...(i.storeRoot ? { storeRoot: i.storeRoot } : {}), priorDigest: i.priorDigest ?? null });
    },
    // cinatra#158 (d): the structured operational-event sink. No central event bus
    // backs the install path, so the default is the stable structured console
    // emitter (the same surface the hot-update rollbackComplete signal uses). Ops
    // alerting keys on `event: "install_durable_restore_failed"`.
    emitOperationalEvent: (event) => {
      // eslint-disable-next-line no-console
      console.error(`[operational-event] ${JSON.stringify(event)}`);
    },
  };
}

/**
 * cinatra#5365: the production `admitInstalledChatTools`. Records, in the
 * delegated-chat admission store, the chat class each tool of the activated
 * version declared on its registration (`installedExtensionChatDeclarations`).
 * Never throws: a failure leaves the tools unadmitted (the chat is not offered
 * them) and is reported loudly.
 */
export async function admitInstalledExtensionChatTools(input: { packageName: string; version: string }): Promise<void> {
  const { packageName, version } = input;
  try {
    const [{ installedExtensionChatDeclarations }, { replaceDelegatedChatAdmissionsForVersion }] = await Promise.all([
      import("@/lib/extension-mcp-registry"),
      import("@/lib/delegated-chat-admission-store"),
    ]);
    const ok = await replaceDelegatedChatAdmissionsForVersion(packageName, version,
      installedExtensionChatDeclarations(packageName, version));
    if (!ok) console.error(`[extension-install-pipeline] chat admissions of ${packageName}@${version} were NOT recorded`);
  } catch (err) {
    console.error(`[extension-install-pipeline] chat admissions of ${packageName}@${version} FAILED:`,
      err instanceof Error ? err.message : String(err));
  }
}

/**
 * Fully-wired INERT `InstallPipelineDeps` for unit tests (cinatra#158 (c)). Every
 * one of the now-REQUIRED deps gets a safe no-op/in-memory default; spread
 * `overrides` to swap in the specific behaviors a test exercises. This keeps test
 * call sites terse now that the deps are no longer individually optional. The
 * inert defaults intentionally disable the saga/gate machinery (no journal, no
 * activation, no compensation) — exactly the "omit it" behavior tests relied on
 * when these fields were optional, but now type-safe and explicit.
 */
export function makeTestInstallPipelineDeps(
  overrides: Partial<InstallPipelineDeps> = {},
): InstallPipelineDeps {
  const noop = async (): Promise<void> => undefined;
  const base: InstallPipelineDeps = {
    resolveIntegrity: async () => ({ integrity: "sha512-test", registryUrl: "https://registry.test" }),
    materialize: async (i) => ({
      storeDir: `/tmp/test-store/${i.packageName}/${i.version}`,
      digest: "testdigest",
      integrity: i.expectedIntegrity,
      contentHash: "testcontenthash",
    }),
    readRequestedPorts: async () => [],
    readDeclaredCompat: async () => ({ sdkAbiRange: null }),
    recordProvenance: noop,
    recordRequestedGrant: noop,
    approveGrant: noop,
    readGrantForScope: async () => null,
    restoreGrant: noop,
    applyMigrations: noop,
    preflightMigrations: async () => false,
    beginInstallOp: noop,
    advanceInstallOpPhase: noop,
    finalizeInstallOp: noop,
    readInstallOp: async () => null,
    readCurrentSource: async () => null,
    readCurrentDependencies: async () => null,
    activateInProcess: async () => ({ activated: false, reason: "no-activator" }),
    activateUpdateWithRollback: async () => ({ activated: false, reason: "no-activator" }),
    // The INERT test deps admit the fixture registry and allow unsigned
    // bootstrap: these tests exercise pipeline mechanics, not host trust policy.
    // A test that IS about the trust gate states its own policy by overriding
    // these two, which is exactly what the refusal tests do.
    trustedActivationHosts: () => ["registry.cinatra.ai", "registry.example.test"],
    allowMarketplaceBootstrapTrust: () => true,
    verifyActivatableBeforeFinalize: async () => ({ supersedes: false, ok: true }),
    gcStoreDir: noop,
    readDependencyEdges: async () => [],
    persistDependencyEdges: noop,
    readAccessDeclaration: async () => null,
    persistAccessDeclaration: noop,
    readCurrentAccessDeclaration: async () => null,
    assertForwardInstallClosure: noop,
    emitOperationalEvent: () => undefined,
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// THE ONE RULE for deleting a just-materialized store directory (cinatra#6094).
//
// A store directory is keyed by kind, package and digest, never by organization:
// every organization that installs the same bytes uses the same directory. So an
// attempt that is refused or rolled back may delete the directory only when
//   - this attempt PLACED it (the materializer did not reuse an existing one), and
//   - no live install row uses the directory. This covers a second organization that
//     reused the directory and recorded its install while this attempt still ran.
// Otherwise the directory is KEPT ON PURPOSE. That is not a failed cleanup, and
// nobody should clear it, so a caller can tell the two apart (`keptShared`).
//
// A directory this attempt placed and nobody uses is still deleted. It must not
// stay beside a live digest: the run environment reads every digest of an agent,
// and the store reaper would count it as one of the retained prior versions.
// ---------------------------------------------------------------------------

/** The directory in question, and the package and organization of the attempt. */
export type StoreDirUse = { packageName: string; orgId: string | null; storeDir: string };

/** The part of the materializer's result the rule reads. */
export type MaterializedStoreDir = {
  /** True when the directory was in the store before this attempt. */
  reused?: boolean;
};

type StoreDirDisposalDeps = {
  gcStoreDir: (storeDir: string) => Promise<void>;
  isStoreDirInUse?: (input: StoreDirUse) => Promise<boolean>;
};

/**
 * The same deps with a `gcStoreDir` that follows the rule above, for one install
 * attempt. Every refusal and the hot-update rollback delete through it.
 */
export function withOwnStoreDirDisposal<D extends StoreDirDisposalDeps>(
  deps: D,
  attempt: { packageName: string; orgId: string | null },
  mat: MaterializedStoreDir,
): { deps: D; keptShared: () => boolean } {
  const { packageName, orgId } = attempt;
  let kept = false;
  if (!deps.gcStoreDir) return { deps, keptShared: () => kept };
  const gcStoreDir = async (storeDir: string): Promise<void> => {
    kept = mat.reused === true || (await inUse(deps, { packageName, orgId, storeDir }));
    if (kept) {
      console.info(
        "[extension-install-pipeline] kept the store dir of %s on purpose (another installation may use it): %s",
        packageName,
        storeDir,
      );
      return;
    }
    await deps.gcStoreDir(storeDir);
  };
  return { deps: { ...deps, gcStoreDir }, keptShared: () => kept };
}

async function inUse(deps: StoreDirDisposalDeps, use: StoreDirUse): Promise<boolean> {
  try {
    return (await deps.isStoreDirInUse?.(use)) ?? false;
  } catch {
    return true; // The install rows could not be read: never delete on a guess.
  }
}

/**
 * Whether a live install row of ANY organization uses exactly this directory.
 *
 * The directory's identity is its whole path: kind, package and digest. So each
 * row is judged by the path the store computes for it (`storeDigestDirV2`), under
 * the store root the directory itself stands in. The same bytes installed as
 * another kind are another directory.
 *
 * A row whose path cannot be computed may use any directory, so it keeps this
 * one. The only exception is a row of the attempt's own organization: it is the
 * unfinished install itself, or an older install without a recorded digest, and
 * neither can use a directory this attempt placed just now.
 */
export async function isStoreDirInUse(input: StoreDirUse): Promise<boolean> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const { readInstallOp } = await import("@/lib/extension-install-ops");
  const storeDir = path.resolve(input.storeDir);
  // `<root>/<kind>/<slug>/<digest>`: the slug is one or two segments.
  const root = path.resolve(storeDir, ...storeSlugSegments(input.packageName).map(() => ".."), "..", "..");
  for (const row of await readInstalledExtensionsByPackageName(input.packageName)) {
    if (row.status !== "active" && row.status !== "locked") continue;
    const orgId = row.organizationId ?? null;
    let digest = (row.source as { activeDigest?: string } | null)?.activeDigest ?? null;
    if (digest === null) {
      // A row from before the digest was recorded: the finalized journal names it.
      const op = await readInstallOp(row.packageName, orgId);
      digest = op?.phase === "finalized" ? op.digest : null;
    }
    const rowDir =
      digest !== null && isStoreDigestSegment(digest) && isExtensionStoreKind(row.kind)
        ? path.resolve(storeDigestDirV2(root, row.kind, row.packageName, digest))
        : null;
    if (rowDir === null ? orgId !== input.orgId : rowDir === storeDir) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// SUPPLIED-ROAD DI WIRING (cinatra#3204 D1) — the three deps the supplied
// pipeline entry adds on top of `InstallPipelineDeps`, wired to the real store
// and the real canonical writer, plus their inert test twins.
//
// It is a SIBLING of `extension-install-pipeline-deps.ts`, not a fork of it:
// the base deps come from `makeDefaultInstallPipelineDeps()` unchanged, so a
// supplied install runs the same journal, grant, migration, closure and
// activation seams a registry install runs. Only three things differ, and each
// differs for a stated reason:
//
//   materializeSupplied         — the bytes are handed over, not fetched;
//   computeStoreTreeDigest      — the content digest is VERIFIED, not believed;
//   recordSuppliedProvenance    — the row records where it actually came from.
//
// The base `recordProvenance` is deliberately NOT reused for the third: it
// writes a `verdaccio` source, and putting a supplied package on a verdaccio row
// is precisely the untruth this deliverable removes.
// ---------------------------------------------------------------------------
/**
 * The supplied-road provenance writer. Routes through `sourceSwitchExtension` —
 * the ONLY sanctioned provenance writer, the same one the registry road uses —
 * so the row is re-validated on the way in and the lifecycle path is not
 * bypassed. What changes is the source it writes: `local` or `git`, carrying
 * the content digest, plus the store's active digest so the pipeline's
 * finalize-time cross-check has the same basis it has for a registry install.
 */
async function makeSuppliedProvenanceWriter(installedRowId?: string): Promise<
  Pick<
    SuppliedInstallPipelineDeps,
    "recordSuppliedProvenance" | "readActiveDigest" | "readCurrentSource" | "recordProvenance"
  >
> {
  const resolveTarget = async (packageName: string, orgId: string | null) => {
    const { readInstalledExtensionsByPackageName } = await import(
      "@cinatra-ai/extensions/canonical-store"
    );
    const { pickSingleActiveRow } = await import("@/lib/extension-install-anchor");
    const rows = await readInstalledExtensionsByPackageName(packageName);
    if (installedRowId) return rows.find((r) =>
      r.id === installedRowId && r.status !== "archived" && (r.organizationId ?? null) === orgId,
    ) ?? null;
    return pickSingleActiveRow(rows, orgId);
  };

  // The supplied row as it stood before this install (cinatra#5567). The base
  // capture knows registry sources only, so without it a failed upgrade left the
  // row on the new version while everything else went back to the old one.
  let before: Awaited<ReturnType<typeof resolveTarget>> = null;

  return {
    readCurrentSource: async (packageName, orgId) => {
      before = await resolveTarget(packageName, orgId);
      const src = before?.source;
      if (!before || !src || (src.type !== "local" && src.type !== "git")) return null;
      return {
        registryUrl: "",
        version: before.version ?? "0.0.0",
        integrity: src.integrity ?? "",
        ...(src.contentHash ? { contentHash: src.contentHash } : {}),
        ...(src.activeDigest ? { activeDigest: src.activeDigest } : {}),
      };
    },
    // Reached only when the pipeline puts the captured source back: the forward
    // write of this road is `recordSuppliedProvenance`.
    recordProvenance: async (p) => {
      if (!before) throw new Error(`no source was captured for ${p.packageName}`);
      const { sourceSwitchExtension } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      await sourceSwitchExtension(before.id, before.source, {
        actor: { source: "runtime-installer" },
        reason: `the previous supplied version ${p.version} stays`,
        version: before.version,
      });
    },
    recordSuppliedProvenance: async (p) => {
      // Exactly ONE active row must match this (package, org) scope, for the
      // same reason the registry writer insists on it: provenance must bind the
      // single row the anchor will later resolve, never an arbitrary owner's.
      const target = await resolveTarget(p.packageName, p.orgId);
      if (!target) {
        throw new Error(
          `recordSuppliedProvenance: expected exactly 1 active installed_extension row for ${p.packageName} in org ${p.orgId ?? "(global)"} (0 or ambiguous owner scope) — fail closed`,
        );
      }
      const { sourceSwitchExtension } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      const source =
        p.provenance.type === "git"
          ? {
              type: "git" as const,
              host: p.provenance.host,
              repo: p.provenance.repo,
              ref: p.provenance.ref,
              resolvedSha: p.provenance.resolvedSha,
              ...(p.provenance.path ? { path: p.provenance.path } : {}),
              contentDigest: p.provenance.contentDigest,
              ...(p.digest ? { activeDigest: p.digest } : {}),
              // THE ANCHOR EVIDENCE (cinatra#3204). Recorded here, on the row,
              // because the runtime loader's trust anchor must come from
              // OUTSIDE the writable store — the same reason the registry road
              // records its SRI. Computed over the delivered bytes, never
              // asserted by the supplier.
              integrity: p.integrity,
              contentHash: p.contentHash,
            }
          : {
              type: "local" as const,
              path: p.provenance.path,
              // A supplied file that never lived in Git has no revision; the
              // content digest is the only true value that can stand in the
              // revision field. The two fields keep their distinct meanings —
              // which is exactly why `contentDigest` exists next to it.
              resolvedCommitOrTreeHash:
                p.provenance.resolvedCommitOrTreeHash ?? p.provenance.contentDigest,
              contentDigest: p.provenance.contentDigest,
              ...(p.digest ? { activeDigest: p.digest } : {}),
              // See the github arm above — the same anchor evidence.
              integrity: p.integrity,
              contentHash: p.contentHash,
            };
      await sourceSwitchExtension(target.id, source, {
        actor: { source: "runtime-installer" },
        reason: `supplied install provenance @ ${p.version}`,
        // Another version over an installed one changes the row's version too.
        version: p.version,
      });
    },
    // FINALIZE-TIME CROSS-CHECK basis for the supplied road. The base reader
    // returns null for anything that is not a verdaccio source, which would make
    // every supplied install fail the cross-check — so the supplied road brings
    // its own reader over the supplied source shapes.
    readActiveDigest: async (packageName, orgId) => {
      const target = await resolveTarget(packageName, orgId);
      const src = target?.source as { type?: string; activeDigest?: string } | undefined;
      if (!src || (src.type !== "local" && src.type !== "git")) return null;
      return src.activeDigest ?? null;
    },
  };
}

/**
 * Production deps for `installExtensionFromSuppliedSnapshot`. The base is the
 * registry road's own default deps — unchanged — plus the three supplied seams.
 */
export async function makeDefaultSuppliedInstallPipelineDeps(installedRowId?: string): Promise<SuppliedInstallPipelineDeps> {
  const { makeDefaultInstallPipelineDeps } = await import("@/lib/extension-install-pipeline-deps");
  const base = await makeDefaultInstallPipelineDeps(installedRowId);
  const { materializeSuppliedPackageToStore, computeSuppliedContentDigestForStoreDir } =
    await import("@/lib/extension-package-store");
  const provenance = await makeSuppliedProvenanceWriter(installedRowId);

  return {
    ...base,
    ...provenance,
    materializeSupplied: async (i) => {
      const mat = await materializeSuppliedPackageToStore(i);
      return {
        storeDir: mat.storeDir,
        digest: mat.digest,
        integrity: mat.integrity,
        contentHash: mat.contentHash,
        reused: mat.reused,
      };
    },
    computeStoreTreeDigest: (storeDir) => computeSuppliedContentDigestForStoreDir(storeDir),
  };
}

/**
 * Fully-wired INERT supplied deps for unit tests.
 *
 * `treeDigest` is what the fake store dir "contains": the digest
 * `computeStoreTreeDigest` reports back. A happy-path test passes the same value
 * its provenance declares; a verification test passes a different one and
 * asserts the refusal. It is deliberately explicit — a default that silently
 * agreed with whatever was declared would make the one gate this road adds
 * untestable by construction.
 */
export function makeTestSuppliedInstallPipelineDeps(
  overrides: Partial<SuppliedInstallPipelineDeps> & { treeDigest?: string } = {},
): SuppliedInstallPipelineDeps {
  const { treeDigest, ...depOverrides } = overrides;
  const base: SuppliedInstallPipelineDeps = {
    ...makeTestInstallPipelineDeps(),
    materializeSupplied: async (i) => ({
      storeDir: `/tmp/test-store/${i.packageName}/${i.version}`,
      digest: "testdigest",
      integrity: "sha512-supplied-test",
      contentHash: "testcontenthash",
    }),
    computeStoreTreeDigest: async () => treeDigest ?? "",
    recordSuppliedProvenance: async () => undefined,
    // `readActiveDigest` is left UNWIRED, exactly as the registry test deps
    // leave it: the finalize-time cross-check is a production seam over a real
    // canonical row, and wiring an inert stub here would make every test fail
    // the cross-check against a row that does not exist.
  };
  return { ...base, ...depOverrides };
}

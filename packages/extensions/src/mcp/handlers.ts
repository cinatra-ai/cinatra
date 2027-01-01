import { listExtensionPackages } from "@cinatra-ai/registries";
import { extensionRegistry } from "../index";
import {
  deriveTypeId,
  resolveExtensionPackageForLifecycle,
} from "../utils";
import { assertPackageVisible } from "../package-visibility";
import { resolveInstallRowAnchor } from "../canonical-types";
import { installChecks, readNotInstalledDependencies, type InstallChecks, type NotInstalledDependencies, type PackageCheck } from "../manifest-dependencies";
import type { Actor } from "@cinatra-ai/extension-types";
import type { LlmProviderNotices } from "@/lib/agent-llm-preflight";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import { getEffectiveViewerScope } from "@/lib/marketplace-credentials";
import { loadDeploymentRegistryConfig } from "@/lib/deployment-registry-config";

// Visibility: the one decision lives in `../package-visibility`. An install, and
// an update that runs through the dependency batch, get it from the batch; on
// the gatekept path the marketplace decides it when it authorizes the package.
// The other lifecycle tools below apply it here. The `extensions_search` filter
// protects the read surface.

// cinatra#4920: the install batch records the packages whose rollback failed
// as a `rollbackIncomplete` list on the error it throws (also on the two errors
// it rethrows raw). Read structurally from the error or its `cause` chain (no
// cross-package import); an empty list is left out of the result.
function readRollbackIncomplete(err: unknown): string[] {
  let node: unknown = err;
  for (let depth = 0; depth < 5 && node !== null && typeof node === "object"; depth++) {
    const list = (node as { rollbackIncomplete?: unknown }).rollbackIncomplete;
    if (Array.isArray(list)) return list.filter((p): p is string => typeof p === "string");
    node = (node as { cause?: unknown }).cause;
  }
  return [];
}

function withRollbackIncomplete<T extends { message: string }>(
  result: T,
  err: unknown,
): T & { rollbackIncomplete?: string[] } {
  const rollbackIncomplete = readRollbackIncomplete(err);
  if (rollbackIncomplete.length === 0) return result;
  return {
    ...result,
    rollbackIncomplete,
    message:
      `${result.message} ROLLBACK INCOMPLETE for ${rollbackIncomplete.join(", ")}: ` +
      `these need manual recovery.`,
  };
}

// A connector/workflow whose UI can only register at a static boot pass
// (bundled-react / declared cube contributions) raises a TYPED requires-rebuild
// error from its handler/saga. Surface it as a CLEAR result state (not a 500),
// mirroring the marketplace UI's requires-rebuild affordance. Both
// `ConnectorRequiresRebuildError` and `WorkflowInstallRequiresRebuildError`
// carry `code === "REQUIRES_REBUILD"`. Returns null for any other error (the
// caller re-throws).
function surfaceRequiresRebuild(
  err: unknown,
  input: { packageName: string; packageVersion: string },
): {
  success: false;
  requiresRebuild: true;
  packageName: string;
  packageVersion: string;
  message: string;
  rollbackIncomplete?: string[];
} | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (code !== "REQUIRES_REBUILD") return null;
  return withRollbackIncomplete(
    {
      success: false as const,
      requiresRebuild: true as const,
      packageName: input.packageName,
      packageVersion: input.packageVersion,
      message: err instanceof Error ? err.message : String(err),
    },
    err,
  );
}

// A closure member whose `package.json#cinatra` block fails the fail-closed
// agent metadata contract raises a TYPED AgentPackageContractViolationError
// (`code === "AGENT_PACKAGE_CONTRACT_VIOLATION"`, carrying `packageName` +
// `missingFields`). The batch saga re-throws it RAW past its member-error
// wrapping, so it arrives here naming the offending package + exact fields.
// Surface it as a CLEAR structured result (not an opaque 500), mirroring
// surfaceRequiresRebuild. Detection is by the stable string `code` plus a
// defensive `cause` unwrap (no cross-package import); package identity + fields
// are read structurally off the error. cinatra#1163.
function surfaceContractViolation(
  err: unknown,
  input: { packageName: string; packageVersion: string },
): {
  success: false;
  contractViolation: true;
  packageName: string;
  packageVersion: string;
  missingFields: string[];
  message: string;
  rollbackIncomplete?: string[];
} | null {
  let node: unknown = err;
  for (let depth = 0; depth < 5 && node != null; depth++) {
    if ((node as { code?: unknown }).code === "AGENT_PACKAGE_CONTRACT_VIOLATION") {
      const viol = node as { packageName?: unknown; missingFields?: unknown };
      return withRollbackIncomplete(
        {
          success: false as const,
          contractViolation: true as const,
          packageName:
            typeof viol.packageName === "string" ? viol.packageName : input.packageName,
          packageVersion: input.packageVersion,
          missingFields: Array.isArray(viol.missingFields)
            ? viol.missingFields.filter((f): f is string => typeof f === "string")
            : [],
          message: node instanceof Error ? node.message : String(node),
        },
        err,
      );
    }
    node = (node as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * The extensions_install body — runs INSIDE the grant context on the gatekept
 * path (the handler wrapper authorized the root exactly once). Module-level
 * (NOT a key on the handlers object) so it never surfaces as an MCP tool.
 */
type ExtensionsInstallResult =
  | ({ success: true; packageName: string; packageVersion: string } & InstallChecks & NotInstalledDependencies & LlmProviderNotices)
  | {
      success: false;
      requiresRebuild: true;
      packageName: string;
      packageVersion: string;
      message: string;
      /** cinatra#4920: packages whose rollback failed; absent when none. */
      rollbackIncomplete?: string[];
    }
  | {
      success: false;
      contractViolation: true;
      packageName: string;
      packageVersion: string;
      missingFields: string[];
      message: string;
      /** cinatra#4920: packages whose rollback failed; absent when none. */
      rollbackIncomplete?: string[];
    };

async function extensionsInstallBody(
  input: { packageName: string; packageVersion: string },
  actor: Actor,
): Promise<ExtensionsInstallResult> {
  // Kind-agnostic resolution of the exact version. Inside the grant context this
  // DERIVES from the root grant (no second authorize). The batch below decides
  // whether the package is visible to this instance (cinatra#4920).
  const resolution = await resolveExtensionPackageForLifecycle(
    input.packageName,
    input.packageVersion,
  );
  // Dispatch + record the EXACT resolved version, not the raw input. The
  // authorize/resolution step already pins a concrete version: gatekept ON
  // → the exact authorized storefront version; OFF → the legacy packument
  // resolution (an exact version even when input was "latest"). Recording
  // the raw input would persist a moving tag ("latest") that drifts from
  // what was actually authorized/fetched. Fall back to the raw input only
  // if resolution did not yield a concrete version (defensive — keeps the
  // flag-OFF path non-breaking when a packument has no versions).
  // (The BATCH entry derives member typeIds itself — one packument read per
  // member.)
  const dispatchVersion = resolution.resolvedVersion ?? input.packageVersion;
  let checks: PackageCheck[];
  try {
    // DEPENDENCY-BATCH entry (#180): missing required runtime/install-time
    // dependencies install DEPENDENCIES-FIRST (persisted ledger,
    // inverse-order compensation); the requested root installs LAST. A
    // depless root takes the unchanged single-install fast path inside.
    const { installExtensionWithDependencies } = await import(
      "@/lib/extension-install-batch"
    );
    ({ checks } = await installExtensionWithDependencies({
      packageName: input.packageName,
      version: dispatchVersion,
      actor,
    }));
  } catch (err) {
    // Connector model-B / hot-install: a `requires-rebuild` outcome is a
    // structured refusal (host rebuild needed; the batch already compensated
    // any newly-installed dependencies) — surface it instead of throwing.
    const surfaced = surfaceRequiresRebuild(err, input);
    if (surfaced) return surfaced;
    // Metadata-contract violation on a closure member (cinatra#1163): a
    // structured refusal naming the offending package + exact missing fields —
    // surface it instead of throwing an opaque 500.
    const contractViolation = surfaceContractViolation(err, input);
    if (contractViolation) return contractViolation;
    throw err;
  }
  // Read once, for both questions below.
  let manifest: Promise<unknown> | undefined;
  const readManifest = () =>
    (manifest ??= (async () => {
      if (resolution.manifest) return resolution.manifest;
      // The marketplace's answer holds no manifest; read under the same grant.
      const { fetchRegistryExtensionSummary } = await import("@/lib/extension-install-batch");
      return (await fetchRegistryExtensionSummary(input.packageName, dispatchVersion)).manifest;
    })());
  return {
    success: true,
    packageName: input.packageName,
    packageVersion: dispatchVersion,
    ...installChecks(input.packageName, checks),
    ...(await readNotInstalledDependencies(input.packageName, readManifest, resolveInstallRowAnchor(actor.orgId ?? null))),
    ...(resolution.typeId === "agent" ? await (await import("@/lib/agent-llm-preflight")).readLlmProviderNotices(input.packageName, readManifest) : {}),
  };
}

// ---------------------------------------------------------------------------
// Pure handler functions for extensions MCP tools.
// Each handler receives validated input and an actor already constructed by
// the registry layer (packages/extensions/src/mcp/registry.ts).
// ---------------------------------------------------------------------------

export function createExtensionsPrimitiveHandlers() {
  return {
    async extensions_search(input: {
      query?: string;
      limit?: number;
    }) {
      // Config injection plus server-side visibility filtering.
      // loadDeploymentRegistryConfig may throw if routingMode missing — let it propagate.
      const deployConfig = loadDeploymentRegistryConfig();
      const identity = readInstanceIdentity();
      const vendorScope = getEffectiveViewerScope(identity);

      // Kind-agnostic search with NO scope pre-prune (the prior default
      // `[instance, "@anthropics"]` would hide every public package from
      // every other vendor, defeating cross-vendor browsing). Visibility
      // is decided INSIDE listExtensionPackages via `viewerScope` so
      // `limit` slices AFTER filtering — otherwise the first N foreign-
      // private packages could fill the result and hide visible ones.
      //
      // No `fetchTimeoutMs` / `hydrationBudgetMs` here, DELIBERATELY: both are
      // LOSSY bounds that turn a slow packument into a dropped result, and a
      // search that silently omits a matching package is worse than a slow one
      // (cinatra#2539). What used to make that stance expensive — the fan-out
      // reading one packument for EVERY package in the registry to return
      // `limit` rows — is fixed inside `listExtensionPackages` itself: it now
      // hydrates the sorted candidates on demand and stops once `limit` visible
      // packages exist. Same answer, work proportional to `limit`, so the
      // complete-answer contract costs no extra reads.
      const packages = await listExtensionPackages({
        query: input.query,
        limit: input.limit ?? 20,
        allowedScopes: undefined,
        viewerScope: vendorScope,
      }, {
        registryUrl: deployConfig.publicRegistryUrl,
        packageScope: vendorScope ?? "@cinatra-ai",
        // gatekept-install-allow-direct-registry: search/browse (catalog listing) path, not install/detail — gatekeeping install does not change browse read auth.
        token: deployConfig.publicReadToken,
        uiUrl: deployConfig.publicRegistryUrl,
      });

      return { packages };
    },

    async extensions_install(
      input: { packageName: string; packageVersion: string },
      actor: Actor,
    ) {
      // AUTHORIZE-ONCE (#180): on the gatekept path, authorize the ROOT here
      // — BEFORE the lifecycle/kind resolution — and run the ENTIRE install
      // body inside the grant context: the lifecycle resolution below then
      // DERIVES from this grant (no second authorize), and the dependency
      // batch ADOPTS the same context (its planner fills memberKinds). One
      // marketplace authorize per install surface, total.
      const { isGatekeptInstallEnabled, resolveGatekeptInstallConfig } = await import(
        "@/lib/gatekept-install"
      );
      if (isGatekeptInstallEnabled()) {
        const rootResolution = await resolveGatekeptInstallConfig(
          input.packageName,
          input.packageVersion,
        );
        const { withInstallGrantContext } = await import(
          "@/lib/extension-install-grant-context"
        );
        return withInstallGrantContext(
          {
            rootPackageName: input.packageName,
            resolution: rootResolution,
            memberKinds: new Map(),
          },
          () => extensionsInstallBody(input, actor),
        );
      }
      return extensionsInstallBody(input, actor);
    },

    async extensions_update(
      input: { packageName: string; packageVersion: string },
      actor: Actor,
    ) {
      // Kind-agnostic resolution; visibility is decided by the batch, or by the
      // marketplace on the gatekept path (cinatra#4920).
      const resolution = await resolveExtensionPackageForLifecycle(
        input.packageName,
        input.packageVersion,
      );
      const typeId = resolution.typeId;
      // Dispatch + record the EXACT resolved version (see extensions_install).
      const dispatchVersion = resolution.resolvedVersion ?? input.packageVersion;
      try {
        // #1039 Option B (update-time slice): on the dev/non-gatekept path route
        // the update THROUGH the planner/batch (rootAction:'update') — mirroring
        // extensions_install — so the new version's newly required dependencies
        // auto-install DEPENDENCIES-FIRST, dependent-break checking is plan-aware,
        // and a clean shared-dependency dedupe-upward executes as a committed
        // update; the root is a COMMITTED in-place update member. The GATEKEPT
        // path keeps the direct in-place update (its host-computed-set dedupe +
        // durable-restore is the deferred Option A slice, #1296).
        const { isGatekeptInstallEnabled } = await import("@/lib/gatekept-install");
        if (isGatekeptInstallEnabled()) {
          await extensionRegistry.update(
            typeId,
            {
              registryUrl: "",
              packageName: input.packageName,
              version: dispatchVersion,
            },
            actor,
          );
        } else {
          const { installExtensionWithDependencies } = await import(
            "@/lib/extension-install-batch"
          );
          await installExtensionWithDependencies({
            packageName: input.packageName,
            version: dispatchVersion,
            actor,
            rootAction: "update",
          });
        }
      } catch (err) {
        // Connector model-B / hot-update: surface a `requires-rebuild`
        // outcome instead of throwing (see extensions_install).
        const surfaced = surfaceRequiresRebuild(err, input);
        if (surfaced) return surfaced;
        throw err;
      }
      return {
        success: true,
        packageName: input.packageName,
        packageVersion: dispatchVersion,
      };
    },

    async extensions_uninstall(
      input: { packageName: string; packageVersion: string },
      actor: Actor,
    ) {
      // Kind-agnostic resolution plus uniform visibility checking.
      const resolution = await resolveExtensionPackageForLifecycle(
        input.packageName,
        input.packageVersion,
      );
      await assertPackageVisible(resolution.origin, input.packageName);
      const typeId = resolution.typeId;
      await extensionRegistry.uninstall(
        typeId,
        {
          registryUrl: "",
          packageName: input.packageName,
          version: input.packageVersion,
        },
        actor,
      );
      return {
        success: true,
        packageName: input.packageName,
      };
    },

    // -----------------------------------------------------------------------
    // Lifecycle management handlers
    // -----------------------------------------------------------------------

    async extensions_archive(
      input: { packageName: string; packageVersion: string },
      actor: Actor,
    ) {
      // Kind-agnostic resolution plus uniform visibility checking.
      const resolution = await resolveExtensionPackageForLifecycle(
        input.packageName,
        input.packageVersion,
      );
      await assertPackageVisible(resolution.origin, input.packageName);
      const typeId = resolution.typeId;
      await extensionRegistry.archive(
        typeId,
        {
          registryUrl: "",
          packageName: input.packageName,
          version: input.packageVersion,
        },
        actor,
      );
      return { success: true, packageName: input.packageName };
    },

    async extensions_restore(
      input: { packageName: string },
      actor: Actor,
    ) {
      // Kind-agnostic resolution plus uniform visibility checking.
      // (restore takes no packageVersion — operates on whatever is installed.)
      const resolution = await resolveExtensionPackageForLifecycle(
        input.packageName,
      );
      await assertPackageVisible(resolution.origin, input.packageName);
      const typeId = resolution.typeId;
      await extensionRegistry.restore(
        typeId,
        { registryUrl: "", packageName: input.packageName },
        actor,
      );
      return { success: true, packageName: input.packageName };
    },

    async extensions_force_delete(
      input: { packageName: string; packageVersion: string; reason?: string; confirmDestructive: true },
      actor: Actor,
    ) {
      // Defense-in-depth. The zod schema enforces
      // confirmDestructive: literal(true) at the registry layer, but a
      // direct caller of createExtensionsPrimitiveHandlers() (a unit test,
      // a server-side helper that bypasses registerTool) would silently
      // drop the guard. Restate the invariant here so the destructive
      // op is gated regardless of the call path.
      if (input.confirmDestructive !== true) {
        throw new Error(
          "extensions_force_delete requires confirmDestructive=true",
        );
      }
      // Kind-agnostic resolution plus uniform visibility checking.
      const resolution = await resolveExtensionPackageForLifecycle(
        input.packageName,
        input.packageVersion,
      );
      await assertPackageVisible(resolution.origin, input.packageName);
      const typeId = resolution.typeId;
      const result = await extensionRegistry.forceDelete(
        typeId,
        {
          registryUrl: "",
          packageName: input.packageName,
          version: input.packageVersion,
        },
        actor,
        input.reason,
      );
      return {
        success: true,
        packageName: input.packageName,
        danglingReferences: result.danglingReferences,
      };
    },

    // DRY-RUN ONLY. Returns the full purge blast radius + a
    // `digest` carried to the destructive path: either the
    // `extensions_purge_execute` MCP tool or the human-origin
    // `cinatra extensions purge` CLI → /api/extensions/purge. This handler
    // NEVER calls purgeExtension(); it cannot destroy anything.
    async extensions_purge(input: { packageName: string }, _actor: Actor) {
      const { planExtensionPurge } = await import("../purge");
      const { defaultPurgeDeps } = await import("../purge-deps");
      const plan = await planExtensionPurge(
        { packageName: input.packageName },
        await defaultPurgeDeps(),
      );
      return {
        dryRun: true,
        ...plan,
        executeWith: plan.blocked
          ? null
          : {
              tool: "extensions_purge_execute",
              args: {
                packageName: input.packageName,
                expectedDigest: plan.digest,
                confirmDestructive: true,
              },
              cli: `cinatra extensions purge ${input.packageName} --confirm ${input.packageName} --digest ${plan.digest} --yes`,
            },
      };
    },

    // DESTRUCTIVE. Admin-gated (MUTATING_TOOLS) and MCP-invocable. Runs the
    // full fail-closed purge saga; all safeguards live inside purgeExtension.
    async extensions_purge_execute(
      input: {
        packageName: string;
        expectedDigest: string;
        confirmDestructive: true;
        reason?: string;
      },
      actor: Actor,
    ) {
      if (input.confirmDestructive !== true) {
        return {
          error: "extensions_purge_execute requires confirmDestructive=true",
        };
      }
      const { purgeExtension, ExtensionPurgeRefused } = await import(
        "../purge"
      );
      const { defaultPurgeDeps } = await import("../purge-deps");
      try {
        const result = await purgeExtension(
          {
            packageName: input.packageName,
            expectedDigest: input.expectedDigest,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            actor,
          },
          await defaultPurgeDeps(),
        );
        return { success: true, ...result };
      } catch (error) {
        if (error instanceof ExtensionPurgeRefused) {
          return { refused: true, error: error.message };
        }
        return {
          error: error instanceof Error ? error.message : "Purge failed.",
        };
      }
    },

    // Registry-only single-version ops. Kind-agnostic: pure Verdaccio
    // package-name+version operations, NO extensionRegistry / deriveTypeId /
    // DB / disk. Admin-gated (MUTATING_TOOLS). Both operations write a durable
    // extension_lifecycle_audit row BEFORE the mutation; audit-write failure
    // aborts so registry changes are never silent. The irreversible hard
    // delete additionally quarantines the target version's tarball first as a
    // recovery hedge and requires confirmDestructive:true.
    async extensions_registry_unpublish(
      input: { packageName: string; packageVersion: string; message?: string },
      actor: Actor,
    ) {
      // Locked canonical rows reject registry
      // removal (registry_remove ∈ LOCKED_REJECTED_OPS). Fail-closed for
      // system extensions even if the canonical store is unreachable.
      const { assertNoLockedCanonicalRow } = await import("../index");
      await assertNoLockedCanonicalRow(input.packageName, "registry_remove");
      const { loadVerdaccioConfigForServer } = await import(
        "@/lib/verdaccio-config"
      );
      const { deprecateAgentPackageVersion } = await import(
        "@cinatra-ai/agents/verdaccio/client"
      );
      const { computeDanglingReferences, writeExtensionLifecycleAuditEntry } =
        await import("../audit-log");
      const config = await loadVerdaccioConfigForServer({ write: true });
      const ref = {
        registryUrl: config.registryUrl,
        packageName: input.packageName,
        version: input.packageVersion,
      };
      // Audit BEFORE mutation — write failure aborts (let it throw).
      await writeExtensionLifecycleAuditEntry({
        actor,
        operation: "registry_unpublish",
        packageRef: ref,
        destroyedRowSnapshot: null,
        danglingReferences: await computeDanglingReferences(ref),
        ...(input.message !== undefined ? { reason: input.message } : {}),
      });
      await deprecateAgentPackageVersion(
        {
          packageName: input.packageName,
          packageVersion: input.packageVersion,
          ...(input.message !== undefined ? { message: input.message } : {}),
        },
        config,
      );
      return {
        packageName: input.packageName,
        packageVersion: input.packageVersion,
        deprecated: true,
      };
    },

    async extensions_registry_delete(
      input: {
        packageName: string;
        packageVersion: string;
        confirmDestructive: true;
      },
      actor: Actor,
    ) {
      // Defense-in-depth: the zod schema enforces confirmDestructive:true at
      // the registry layer; restate here for direct callers.
      if (input.confirmDestructive !== true) {
        return {
          error: "extensions_registry_delete requires confirmDestructive=true",
        };
      }
      // Locked canonical rows reject registry
      // delete (registry_remove ∈ LOCKED_REJECTED_OPS).
      const { assertNoLockedCanonicalRow } = await import("../index");
      await assertNoLockedCanonicalRow(input.packageName, "registry_remove");
      const { loadVerdaccioConfigForServer } = await import(
        "@/lib/verdaccio-config"
      );
      const { deleteAgentPackageVersion, downloadAgentPackageTarball } =
        await import("@cinatra-ai/agents/verdaccio/client");
      const { computeDanglingReferences, writeExtensionLifecycleAuditEntry } =
        await import("../audit-log");
      const { quarantineExtensionBeforePurge } = await import("../quarantine");
      const config = await loadVerdaccioConfigForServer({ write: true });
      const ref = {
        registryUrl: config.registryUrl,
        packageName: input.packageName,
        version: input.packageVersion,
      };
      // Recovery hedge BEFORE the irreversible delete: snapshot the target
      // version's tarball. Fail closed if it can't be quarantined.
      const q = await quarantineExtensionBeforePurge({
        packageName: input.packageName,
        versions: [input.packageVersion],
        distTags: {},
        templateSnapshot: null,
        downloadTarball: (version, destPath) =>
          downloadAgentPackageTarball(
            { packageName: input.packageName, packageVersion: version, destPath },
            config,
          ),
      });
      if (q.missingTarballs.length > 0) {
        return {
          error: `extensions_registry_delete refused: could not quarantine version ${input.packageVersion} of ${input.packageName} (no recovery snapshot). Quarantine dir: ${q.quarantineDir}`,
        };
      }
      // Audit BEFORE mutation.
      await writeExtensionLifecycleAuditEntry({
        actor,
        operation: "registry_delete",
        packageRef: ref,
        destroyedRowSnapshot: null,
        danglingReferences: await computeDanglingReferences(ref),
      });
      try {
        const result = await deleteAgentPackageVersion(
          {
            packageName: input.packageName,
            packageVersion: input.packageVersion,
          },
          config,
        );
        return {
          packageName: input.packageName,
          packageVersion: input.packageVersion,
          deleted: result.deleted,
          notFound: result.notFound,
          quarantineDir: q.quarantineDir,
        };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : "Delete failed.",
          quarantineDir: q.quarantineDir,
        };
      }
    },
  };
}

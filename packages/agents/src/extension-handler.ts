import "server-only";

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  installAgentFromPackage,
  installAgentPackageWithDependencies,
  isSagaOwnedFanoutActive,
  deleteAgentTemplate,
  readAgentTemplateByPackageName,
  updateAgentTemplate,
  readActiveExtensionTemplates,
  readArchivedExtensionTemplates,
} from "@cinatra-ai/agents";
import {
  upsertSkill,
  parseFrontmatter,
  deleteAgentSkillsForSlugs,
  readSkillsCatalog,
  // Agent install/update/uninstall hooks keep skill matches in sync.
  enqueueInlineForAgent,
  cleanupForAgent,
} from "@cinatra-ai/skills";
import {
  FIRST_PARTY_PACKAGE_SCOPE,
  InstanceNamespaceNotConfiguredError,
  vendorScopeOfPackage,
  type VerdaccioConfig,
} from "@cinatra-ai/registries";
import type { ExtensionTypeHandler, PackageRef, Actor } from "@cinatra-ai/extension-types";
// cinatra#3204: the predicate that says "these bytes were SUPPLIED", read off
// the ref's own declared provenance rather than guessed from a name or a URL.
import { isSuppliedPackageProvenance } from "@cinatra-ai/extension-types";
// resolveInstallEnvironment routes to the correct registry based on extension origin.
import { resolveInstallEnvironment } from "@cinatra-ai/extensions/destination-resolver";
// cinatra#3204 criterion 16: the PLANNED canonical row anchor the dispatcher
// threads, translated into this kind's own owner fields by the one shared rule
// that lives beside the canonical anchor resolver itself.
import { resolveNativeInstallOwnership, resolveInstallRowAnchor } from "@cinatra-ai/extensions/canonical-types";
import type { InstallRowOwnership } from "@cinatra-ai/extensions/canonical-types";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// Inline slugify — mirrors the same function in packages/agent-builder/src/mcp/handlers.ts
// and packages/skills/src/skills-store.ts so slug shapes stay consistent.
function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Scan the ROOT package's bundled skills/ tree and upsert each into the skills
 * catalog. cinatra#793: STORE-ONLY — this runs exclusively on the
 * dispatcher-routed path (installAndRegisterSkills), whose root install just
 * REQUIRED the finalized store payload, so the scan reads that payload in
 * place (the SAME SRI-verified bytes the canonical row anchors; never mutated,
 * never cleaned up). There is deliberately NO registry-extract fallback: a
 * resolution miss / version mismatch here is an invariant violation, and
 * falling back would re-open the registry TOCTOU the store routing closes.
 *
 * Throws on resolution miss and on upsertSkill failure — the caller
 * (installAndRegisterSkills) owns the compensating rollback.
 */
async function registerSkillsFromPackage(
  packageName: string,
  version: string | undefined,
  anchorOrgId: string | null,
): Promise<void> {
  // cinatra#3828: this reads a FINALIZED store payload; the install pipeline ran
  // the role rules on it (extension-kind-role-install-gate.ts) before it finalized.
  const { resolveFinalizedStorePayload } = await import("@/lib/extension-store-payload");
  const payload = await resolveFinalizedStorePayload({
    packageName,
    expectedKind: "agent",
    orgId: anchorOrgId,
  });
  if (!payload || (version && payload.version !== version)) {
    throw new Error(
      `[agent-extension-handler] no FINALIZED store payload for ${packageName}` +
        `${version ? `@${version}` : ""}` +
        `${payload ? ` (found version ${payload.version ?? "unknown"})` : ""} — the bundled ` +
        `skill scan consumes ONLY the store payload the dispatcher pipeline finalized; ` +
        `refusing a registry re-extract.`,
    );
  }
  await upsertSkillsFromDir(join(payload.storeDir, "skills"), packageName);
}

/** Scan `<skillsDir>/<entry>/SKILL.md` and upsert each into the skills catalog
 *  (shared by the store-payload scan and the registry-extract fallback). */
async function upsertSkillsFromDir(skillsDir: string, packageName: string): Promise<void> {
  {
    let entries: { isDirectory(): boolean; name: string }[] = [];
    try {
      entries = await readdir(skillsDir, { withFileTypes: true, encoding: "utf8" }) as unknown as { isDirectory(): boolean; name: string }[];
    } catch {
      // No skills/ directory — nothing to register.
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillMdPath = join(skillsDir, entry.name, "SKILL.md");
      let content: string;
      try {
        content = await readFile(skillMdPath, { encoding: "utf8" });
      } catch {
        continue; // No SKILL.md — skip this entry.
      }
      const { attributes } = parseFrontmatter(content);
      const attrs = attributes as Record<string, string>;
      await upsertSkill({
        type: "agent",
        packageName,
        agentId: packageName,
        name: attrs.name ?? entry.name,
        description: attrs.description ?? "",
        content,
        skillId: `custom:${slugify(packageName)}:${entry.name}`,
        prefillText: "-",
      });
    }
  }
}

type RegisteredSkill = Awaited<ReturnType<typeof readSkillsCatalog>>["skills"][number];

/** The agent skills registered for `packageName`, as the catalog holds them. */
async function readRegisteredSkills(packageName: string): Promise<RegisteredSkill[]> {
  const slug = slugify(packageName);
  return (await readSkillsCatalog()).skills.filter(
    (skill) =>
      skill.level === "agent" &&
      (skill.id.startsWith(`custom:${slug}:`) || skill.packageSlug === slug),
  );
}

/**
 * Put the skills of `packageName` back to `before` after a failed install over
 * an installed agent (cinatra#5567): skills the attempt added go, skills it
 * rewrote get their text back. Rows are rewritten in place, so their access
 * settings stay. Best effort: the caller reports the failure that led here.
 */
async function restoreRegisteredSkills(
  packageName: string,
  before: readonly RegisteredSkill[],
): Promise<void> {
  try {
    await deleteAgentSkillsForSlugs([slugify(packageName)], before.map((skill) => skill.id));
    const now = new Map((await readRegisteredSkills(packageName)).map((skill) => [skill.id, skill]));
    for (const skill of before) {
      const current = now.get(skill.id);
      if (
        current?.content === skill.content &&
        current.name === skill.name &&
        current.description === skill.description
      ) {
        continue;
      }
      await upsertSkill({
        type: "agent",
        packageName,
        agentId: skill.agentId,
        name: skill.name,
        description: skill.description,
        content: skill.content,
        skillId: skill.id,
        prefillText: skill.prefillText,
        extensionRegistered: skill.isCustom === false,
      });
    }
  } catch (err) {
    console.error("[agent-extension-handler] Putting the previous skills back failed:", err);
  }
}

/**
 * Install the full dep tree, then register skills for the root package.
 * Over an installed agent a failure leaves that agent as it was (cinatra#5567).
 * On a first install a skill-registration failure is compensated by deleting the
 * root template (dep templates may be pre-existing upserts from prior installs —
 * deleting them would destroy unrelated installs).
 *
 * PluginDependencyCycleError from installAgentPackageWithDependencies
 * propagates without any rollback — no template was created.
 */
async function installAndRegisterSkills(ref: PackageRef, actor: Actor, status?: "draft" | "published" | "active", rowOwnership?: InstallRowOwnership | null, updateAt?: { organizationId: string | null }): Promise<{ rootTemplateId: string; installedTemplateIds: string[]; wayflowReload?: import("./wayflow-reload-client").ReloadResult }> {
  // cinatra#793: the store-payload anchor scope — the SAME org the dispatcher
  // ensured the canonical row at (null = platform scope).
  //
  // cinatra#3204 criterion 16: when the dispatcher threads a PLANNED row anchor
  // (the scope the operator chose on the install screen), the native agent row
  // is anchored at THAT tuple, not at a second one derived from the actor. With
  // no planned anchor the values are byte-identical to the previous derivation.
  //
  // cinatra#9267: `updateAt`, the place of the row that an update works on, says only
  // where the finalized files stand. It is no new owner: an update never moves the
  // owner of an installed agent, whoever presses the button.
  const filesAtOrgId = updateAt ? updateAt.organizationId : (actor.orgId ?? null);
  const derivedOwnership = resolveNativeInstallOwnership(filesAtOrgId, rowOwnership ?? null);
  // cinatra#3534: TRANSLATE A WORKSPACE-ANCHORED INSTALL INTO THE DETERMINATE
  // ORGANIZATION ANCHOR. The two workspace install targets ("Workspace: All" and
  // "Workspace: Admins only") both map to the WORKSPACE row anchor, which the
  // canonical `installed_extension` row supports and the agent template's
  // owner-level persistence does not: the run-scope evaluator authorizes exactly
  // four levels (user / team / project / organization), so a template written at
  // owner level `workspace` is refused at run start with `unknown_scope` and an
  // operator's press of Run mints no run at all.
  //
  // THE EVALUATOR IS NOT WIDENED — which levels authorize a run is a security
  // decision this seam does not take. The agents kind translates instead, to the
  // INSTALLING actor's own organization, which the evaluator's organization arm
  // already admits (and admits for that tenant alone: an actor of another
  // organization is still refused, as `not_org_member`).
  //
  // NOTHING THE OPERATOR CHOSE IS DISCARDED. The canonical row keeps its
  // workspace anchor untouched, and the workspace / admin AUDIENCE keeps
  // travelling on the access policy the install writes; only the template's own
  // owner tier becomes determinate.
  //
  // WITH NO INSTALLING ORGANIZATION the tuple is left exactly as it is and the
  // row stays refused: nothing on this road is an authoritative source for an
  // owner, and a refusal is the correct outcome for a row with no tenancy.
  //
  // `anchorOrgId` IS UNTOUCHED — it is the finalized-store-payload resolution
  // scope, deliberately separate from the template's owner anchor, and moving it
  // would move which bytes the installer reads. Every other level (organization,
  // team, project) and the no-planned-anchor case pass through byte-identically,
  // and BOTH installer branches below read this one translated tuple, so the
  // supplied road and the marketplace road are cured by the same line.
  const nativeOwnership =
    derivedOwnership.ownerLevel === "workspace" && actor.orgId
      ? { ...derivedOwnership, ownerLevel: "organization" as const, ownerId: actor.orgId }
      : derivedOwnership;
  const anchorOrgId = nativeOwnership.anchorOrgId;
  // Hold the per-package install lock
  // across the entire flow (install + skill registration + compensation) so
  // a concurrent install can't commit a newer state in the window between
  // installAgentPackageWithDependencies's commit and the compensation's
  // delete-template / delete-disk-dir / reload steps. The lock is re-entrant
  // (AsyncLocalStorage), so installAgentPackageWithDependencies's nested
  // withInstallLock call is a no-op and doesn't deadlock.
  const { withInstallLock } = await import("./materialize-agent-package");
  return withInstallLock(ref.packageName, async () => {
  // #157: COLLAPSE THE SECOND RESOLVER. When the batch saga drives this
  // install (it has already PLANNED + topo-ordered the whole closure and
  // dispatches each member ROOT-ONLY through extensionRegistry.install), the
  // handler must NOT re-fan-out the tree via the @cinatra-ai/registries
  // dep-resolver — that second walk uses a DIFFERENT conflict policy
  // ("prefer-newer" vs the saga's exact pins) and is the two-resolver-
  // disagreement risk. Inside the saga context we install ONLY the root
  // package; the saga installs the dependencies (and fires the single WayFlow
  // reload at its success boundary). Outside the saga (UI extension update,
  // MCP extensions_update, reinstall-latest, or any other direct
  // extensionRegistry.install/update caller) the context is absent and we keep
  // the full-tree installer — those paths do NOT route through the saga and
  // still depend on the handler to pull in newly-required dependencies.
  const sagaOwnsFanout = isSagaOwnedFanoutActive();
  // A SUPPLIED package is on no registry, so there is no registry closure to
  // plan for it (cinatra#3204). The dependency planner resolves every node —
  // the root included — through the extension registry: for a package the
  // operator handed over as a file or pointed at in a repository that resolve
  // either fails outright (there is nothing published under that name) or, far
  // worse, succeeds against a DIFFERENT package that happens to carry the same
  // name. Neither is the thing that was supplied.
  //
  // The root-only road below is exactly the one the batch saga already takes,
  // and for the same reason: the dispatcher's pipeline materialized and
  // FINALIZED this package's store payload before this handler ran, so the
  // installer consumes those bytes and needs no registry at all. A supplied
  // package that declares dependencies is out of scope for this road by
  // construction — its closure is whatever it shipped with.
  const suppliedProvenance = isSuppliedPackageProvenance(ref.provenance) ? ref.provenance : null;
  const suppliedBytes = suppliedProvenance !== null;

  // Auth gate runs in the caller (extensions_install MCP handler or installRegistryPackage).
  // resolveInstallEnvironment reads extension origin to determine registry + topology.
  // The version is threaded so the gatekept-install path (when enabled) authorizes
  // the EXACT listed version; it is ignored on the legacy path. The resolved config
  // (broker + grant when gatekept) is reused for BOTH the dependency install and the
  // bundled-skill scan reads the FINALIZED store payload (no second registry fetch).
  let config: VerdaccioConfig;
  try {
    const installEnv = await resolveInstallEnvironment(ref.packageName, ref.version);
    const authTokenArgExt = installEnv.args.find((a) => a.includes(":_authToken="));
    const extToken = authTokenArgExt ? authTokenArgExt.split(":_authToken=")[1] : null;
    // Explicit null guard so downstream registry
    // client never makes an unauthenticated request without a valid auth token.
    // routingMode is always "scope-based" | "shared-acl" (never "public") per
    // DeploymentRegistryConfig; throw unconditionally when token extraction fails.
    if (!extToken) {
      throw new Error(
        `[resolveInstallEnvironment] No _authToken arg found in install args for ${ref.packageName}`,
      );
    }
    // packageScope is keyed on the PACKAGE BEING INSTALLED, never on the
    // instance identity: the instance namespace is a publish-time concept, and
    // keying the install path on it broke first-party installs on any instance
    // whose namespace isn't "cinatra-ai" (issue #103). The dependency-scope
    // gate itself derives its allowlist from the root package name inside
    // installAgentPackageWithDependencies; this field is informational install
    // plumbing (registryUrl + token carry the actual routing/auth).
    config = {
      registryUrl: installEnv.registryUrl,
      packageScope: vendorScopeOfPackage(ref.packageName) ?? FIRST_PARTY_PACKAGE_SCOPE,
      token: extToken,
      uiUrl: installEnv.registryUrl,
    };
  } catch (e) {
    if (e instanceof InstanceNamespaceNotConfiguredError) {
      throw new Error(
        "Instance vendor name is not configured. Visit /setup/name to provision a registry identity before installing extensions.",
      );
    }
    throw e;
  }

  // cinatra#5567: read before anything is written. Over an installed agent, of
  // this or another version, the skills are registered while the installer can
  // still put the previous version back, so a failure leaves that agent.
  const registeredBefore = await readAgentTemplateByPackageName(ref.packageName);
  const skillsBefore = registeredBefore ? await readRegisteredSkills(ref.packageName) : [];
  let skillsTouched = false;
  const overInstalled = registeredBefore
    ? {
        whileReversible: async () => {
          skillsTouched = true;
          await registerSkillsFromPackage(ref.packageName, ref.version, anchorOrgId);
        },
      }
    : {};

  const installPackage = async () => sagaOwnsFanout || suppliedBytes
    ? await (async () => {
        const single = await installAgentFromPackage(
          {
            packageName: ref.packageName,
            packageVersion: ref.version,
            status,
            // cinatra#793: the dispatcher pipeline ran first — REQUIRE its
            // finalized store payload (no registry-extract fallback).
            anchorOrgId,
            ...(nativeOwnership.ownerLevel ? { ownerLevel: nativeOwnership.ownerLevel } : {}),
            ...(nativeOwnership.ownerId ? { ownerId: nativeOwnership.ownerId } : {}),
            requireStorePayload: true,
            ...(suppliedProvenance ? { suppliedClaimContext: {
              rootAnchor: resolveInstallRowAnchor(filesAtOrgId, rowOwnership ?? null),
              provenance: suppliedProvenance,
            } } : {}),
            ...overInstalled,
          },
          config,
        );
        // Root-only shape: the saga owns the dependency fan-out, so the only
        // template this handler call installed is the root. The single WayFlow
        // reload is fired ONCE by the saga after the whole batch succeeds — not
        // per member — so it is intentionally absent here.
        return {
          rootTemplateId: single.templateId,
          installedTemplateIds: [single.templateId],
          wayflowReload: undefined,
        };
      })()
    : await installAgentPackageWithDependencies(
        {
          packageName: ref.packageName,
          packageVersion: ref.version,
          status,
          // cinatra#793: the ROOT node is dispatcher-routed → require its
          // finalized store payload; transitive deps keep the registry extract.
          anchorOrgId,
          ...(updateAt && actor.orgId ? { installerOrgId: actor.orgId } : {}),
          ...(nativeOwnership.ownerLevel ? { ownerLevel: nativeOwnership.ownerLevel } : {}),
          ...(nativeOwnership.ownerId ? { ownerId: nativeOwnership.ownerId } : {}),
          requireStorePayloadForRoot: true,
          ...overInstalled,
        },
        config,
      );

  if (registeredBefore) {
    try {
      return await installPackage();
    } catch (err) {
      // The installer put the files and the template back; the skills are this
      // handler's. The reload lets the runtime read what is in place again.
      if (skillsTouched) {
        await restoreRegisteredSkills(ref.packageName, skillsBefore);
        const { triggerReloadAfterRollback } = await import("./extension-handler-rollback");
        await triggerReloadAfterRollback();
      }
      throw err;
    }
  }

  const result = await installPackage();
  try {
    await registerSkillsFromPackage(ref.packageName, ref.version, anchorOrgId);
  } catch (skillErr) {
    // Compensating rollback — root template + any partial-success skill rows
    // already upserted before the throw. Without the skill
    // cleanup, a multi-skill package that fails midway leaves orphan skill
    // rows in the catalog whose slug points at a template that was just
    // deleted. The next install attempt would self-heal (upsertSkill
    // refreshes in place), but in the interim the catalog is inconsistent.
    try {
      await deleteAgentTemplate(result.rootTemplateId);
    } catch (rollbackErr) {
      // Log rollback failure but rethrow the ORIGINAL skill error.
      // eslint-disable-next-line no-console
      console.error(
        "[agent-extension-handler] Rollback (deleteAgentTemplate) failed:",
        rollbackErr,
      );
    }
    try {
      await deleteAgentSkillsForSlugs([slugify(ref.packageName)]);
    } catch (skillRollbackErr) {
      // Same: log + rethrow the ORIGINAL skill error.
      // eslint-disable-next-line no-console
      console.error(
        "[agent-extension-handler] Rollback (deleteAgentSkillsForSlugs) failed:",
        skillRollbackErr,
      );
    }
    // installAgentPackageWithDependencies
    // already mounted the agent on the WayFlow runtime via its reload. We are
    // rolling back the DB + skills; ALSO delete the disk dir and trigger
    // another reload so WayFlow drops the now-orphan mount.
    try {
      const { rmDirForRolledBackInstall, triggerReloadAfterRollback } = await import(
        "./extension-handler-rollback"
      );
      await rmDirForRolledBackInstall(ref.packageName);
      await triggerReloadAfterRollback();
    } catch (diskRollbackErr) {
      // eslint-disable-next-line no-console
      console.error(
        "[agent-extension-handler] Rollback (disk + reload) failed:",
        diskRollbackErr,
      );
    }
    throw skillErr;
  }

  return {
    rootTemplateId: result.rootTemplateId,
    installedTemplateIds: result.installedTemplateIds,
    wayflowReload: result.wayflowReload,
  };
  });
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

/**
 * Returns an ExtensionTypeHandler for typeId "agent".
 *
 * Registered at bootstrap time via src/lib/extensions.ts:
 *   extensionRegistry.register(createAgentExtensionHandler());
 *
 * Install / update:
 *   1. Calls installAgentPackageWithDependencies — handles Verdaccio extraction,
 *      OAS compilation, DB sync, and recursive dep installs via @cinatra-ai/registries.
 *   2. Re-extracts the ROOT package to scan tempDir/skills/ for SKILL.md files.
 *   3. Calls upsertSkill for each skill found via parseFrontmatter.
 *   4. On skill-registration failure: compensating deleteAgentTemplate(rootTemplateId)
 *      for a first install; over an installed agent, the previous version is put back.
 *
 * Uninstall:
 *   1. Looks up agent_templates row by packageName; no-ops if absent.
 *   2. Deregisters skills via deleteAgentSkillsForSlugs (skills-first order).
 *   3. Hard-deletes the agent_templates row. agent_runs rows are left intact
 *      (orphaned runs preserve audit history).
 */
export function createAgentExtensionHandler(): ExtensionTypeHandler {
  return {
    typeId: "agent",

    async install(
      ref: PackageRef,
      actor: Actor,
      options?: { destination?: "private" | "public"; rowOwnership?: InstallRowOwnership },
    ) {
      // Pass status:"active" so freshly installed extensions
      // appear in /agents (which filters by status IN ('active','published')).
      // installAgentPackageWithDependencies defaults to "draft", which would
      // exclude new installs from all readInstalledAgentTemplates queries.
      //
      // cinatra#3204 criterion 16: the PLANNED row anchor rides through, so the
      // agent template lands at the scope the operator chose.
      const result = await installAndRegisterSkills(ref, actor, "active", options?.rowOwnership ?? null);
      // Queue an inline re-evaluation against this
      // newly-installed agent. Idempotent jobId via BullMQ pending-dedup
      // keeps repeated installs from duplicating work. Failures MUST NOT abort the install.
      try {
        await enqueueInlineForAgent(ref.packageName);
      } catch (err) {
        console.warn(
          `[agent-extension-handler] enqueueInlineForAgent failed for ${ref.packageName}:`,
          err instanceof Error ? err.message : err,
        );
      }
      return result as unknown as void;
    },

    async update(
      ref: PackageRef,
      actor: Actor,
      options?: { rowOwnership?: { organizationId: string | null } },
    ) {
      // installAgentPackageWithDependencies performs a true upsert — existing
      // template rows are updated in-place (preserving run history and trigger
      // config). Skill registration re-upserts with new-version content.
      const result = await installAndRegisterSkills(ref, actor, undefined, undefined, options?.rowOwnership);
      // Re-evaluate the agent against current skills.
      try {
        await enqueueInlineForAgent(ref.packageName);
      } catch (err) {
        console.warn(
          `[agent-extension-handler] enqueueInlineForAgent failed for ${ref.packageName}:`,
          err instanceof Error ? err.message : err,
        );
      }
      return result as unknown as void;
    },

    async uninstall(ref: PackageRef, _actor: Actor, options?: { force?: boolean }): Promise<void> {
      // Serialize with any
      // concurrent install of the same package so we never race on the
      // disk dir. Re-entrant via AsyncLocalStorage; the extensions
      // forceDelete wrapper (which also calls this method) re-enters as
      // a no-op if it ever holds the lock externally.
      const { withInstallLock } = await import("./materialize-agent-package");
      await withInstallLock(ref.packageName, async () => {
        // cinatra#2350 (S5): direct skill assignments are keyed on the AGENT
        // package name and are actor-independent, so they outlive the template
        // row — a PROVIDER-DECLARED agent has no `agent_templates` row at all
        // and keeps its assignments all the same.
        // Ordered FIRST, therefore, ahead of every
        // destructive step; and inside this lock, which is the SAME per-package
        // lifecycle serialization S1's assign path acquires (both go through the
        // global extension-lifecycle queue), so an assign can never land after
        // the sweep. Fatal by design: a surviving row REAPPLIES on reinstall,
        // silently re-delivering a configuration nobody re-made.
        const { deleteAssignedSkillsForAgentPackage } = await import(
          "@/lib/agent-assigned-skills-store"
        );
        await deleteAssignedSkillsForAgentPackage(ref.packageName);

        // No template: a provider declares the agent, or an earlier uninstall
        // stopped after this deletion. What follows is done all the same, also for
        // the folder, which a server start can put back while the install record stands.
        const existing = await readAgentTemplateByPackageName(ref.packageName);
        if (!existing && options?.force) return;
        if (existing) {
          // Skills first — if template delete failed mid-flight, skills would
          // otherwise become orphans pointing at a missing agent.
          await deleteAgentSkillsForSlugs([slugify(ref.packageName)]);
          await deleteAgentTemplate(existing.id, { withRecords: !options?.force });
        }

        // Purge skill_matches rows by agent
        // packageId. Failures MUST NOT raise (uninstall is best-effort here).
        try {
          await cleanupForAgent(ref.packageName);
        } catch (err) {
          console.warn(
            `[agent-extension-handler] cleanupForAgent failed for ${ref.packageName}:`,
            err instanceof Error ? err.message : err,
          );
        }

        // Delete the disk
        // directory + reload the WayFlow runtime so the orphan mount drops.
        // Without this, extensions_uninstall (and extensions_force_delete via
        // the registry forceDelete wrapper that calls this method) would
        // leave the agent files on disk; the runtime would keep serving the
        // deleted agent until the container restarted. Best-effort: failures
        // here log but don't raise — the DB delete already happened and is
        // the durable signal.
        try {
          const { rmDirForRolledBackInstall, triggerReloadAfterRollback } =
            await import("./extension-handler-rollback");
          await rmDirForRolledBackInstall(ref.packageName);
          await triggerReloadAfterRollback();
        } catch (diskCleanupErr) {
          console.warn(
            `[agent-extension-handler] disk cleanup + reload failed for ${ref.packageName}:`,
            diskCleanupErr instanceof Error
              ? diskCleanupErr.message
              : diskCleanupErr,
          );
        }

        // Context attached to the agent's inputs reapplies like the skills above. It
        // goes last, so a refused uninstall leaves it in place, and the next uninstall
        // repeats its deletion when it failed. A force delete does neither this nor
        // `withRecords` above: it has deleted the runs by now, and a failure would
        // lose their ids before the jobs are cancelled.
        if (!options?.force) {
          const { deleteAssignedContextForAgentPackage } = await import("@/lib/agent-assigned-context-store");
          await deleteAssignedContextForAgentPackage(ref.packageName);
        }
      });
    },

    // The canonical archive/restore write is owned by the dispatcher
    // (extensionRegistry.archive/restore → syncCanonicalManifestTransition,
    // the sole canonical writer). These handler methods do not flip a
    // column; they are kept as guarded no-ops so the dispatcher's per-kind
    // dispatch contract (handler.archive/restore exists for every typeId)
    // stays satisfied. There is no agent-specific archive side-effect beyond
    // the manifest state, so the body is intentionally empty.
    async archive(_ref: PackageRef, _actor: Actor): Promise<void> {
      // no-op — canonical archive owned by the dispatcher
    },

    async restore(_ref: PackageRef, _actor: Actor): Promise<void> {
      // no-op — canonical restore owned by the dispatcher
    },

    // Reader facet (true-IoC). The agent native store is the VISIBILITY
    // authority; the dispatcher's `manifests` are only a coarse lifecycle-live
    // candidate set. So we:
    //   1) ask the visibility-correct agent reader for the templates this actor
    //      may see (origin visibility + the actor's vendor scope + the
    //      exact-identity-wins-then-platform-fallback effective-status rule), then
    //   2) keep only those whose package is lifecycle-live per `manifests`.
    // This fixes BOTH over-exposure (we never read another owner's row by package
    // name) and under-exposure (private/vendor rows are included via the scope).
    async listActive({ scope, manifests }) {
      const livePackageNames = new Set(manifests.map((m) => m.packageName));
      const visibleActive = await readActiveExtensionTemplates(scope.vendorScope ?? undefined);
      return visibleActive.filter(
        (template) => template.packageName != null && livePackageNames.has(template.packageName),
      );
    },

    // Archived twin of listActive (cinatra#948): the SAME visibility-correct
    // native read (origin visibility + vendor scope + effective-status rule),
    // intersected against the coarse archived-candidate manifest set.
    async listArchived({ scope, manifests }) {
      const archivedPackageNames = new Set(manifests.map((m) => m.packageName));
      const visibleArchived = await readArchivedExtensionTemplates(scope.vendorScope ?? undefined);
      return visibleArchived.filter(
        (template) =>
          template.packageName != null && archivedPackageNames.has(template.packageName),
      );
    },
  };
}

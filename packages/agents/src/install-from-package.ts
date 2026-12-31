import "server-only";
import type { AgentInstallPlace } from "./auth-policy-types";
// Consumes @cinatra-ai/registries for tarball extraction. Agent-specific
// schema validation is re-applied after the generic extract, and reinstall
// uses upsert semantics so install-after-bootstrap does not collide on the
// agent_templates.packageName unique index. The FULL-TREE installer lives in
// ./install-package-with-dependencies (cinatra#1039 Phase 2: unified planner).

import type { InstallCheckWarnings } from "@/lib/extension-kind-role-install-gate";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";
import type { SuppliedPackageProvenance } from "@cinatra-ai/extension-types";
import type { InstalledExtension, InstallRowOwnership, ExtensionDependency } from "@cinatra-ai/extensions/canonical-types";
import {
  cleanupExtractedAgentPackage,
  ensureConfig,
  extractAgentPackage,
  type VerdaccioConfig,
} from "@cinatra-ai/registries";
import {
  parseAgentPackageManifestForInstall,
  resolveTypedProducesContract,
  artifactDepVersionQuery,
  CINATRA_AGENT_PACKAGE_TYPE,
  CINATRA_AGENT_MANIFEST_VERSION,
} from "./verdaccio/package-contract";
// seed the agent_templates row DIRECTLY from cinatra/oas.json +
// the validated package.json#cinatra block. No materialized `agent.json`
// formatVersion:2 payload is read, synthesized, or re-parsed on the install path.
import { buildAgentTemplateInstallSeed } from "./build-agent-template-seed";
import { createLocalAgentTemplateVersion } from "./import-export-actions";
import {
  updateAgentTemplate,
  readAgentTemplateByPackageName,
  createAgentVersion,
  type AgentTemplateRecord,
  type CompiledStep,
  type CreateAgentTemplateInput,
  type ApprovalPolicy,
} from "./store";
import { serializeArtifactBindingDeclaration } from "./artifact-binding";
import type { CompiledAgentOas, SiblingLifecycleReading } from "./oas-compiler";
import { normalizeLifecycle, serializeLifecycleConfig } from "@/lib/lifecycle/lifecycle-policy";
// cinatra#2616 — the identity claim. `claimAgentTemplateIdentity` carries the
// WHOLE insert-only-or-owned-update operation, 23505 race classification
// included, so this primitive and its concurrency proof run the same code.
import {
  agentTemplateIdentityClaimOrgToRecord,
  claimAgentTemplateIdentity,
  deriveAgentTemplateIdentityClaim,
  resolveAgentTemplateIdentityClaim,
} from "./agent-template-identity";
import { resolveAgentRuntimeMountDir } from "./agent-runtime-mount";
import {
  materializeAgentPackageToDisk,
  commitMaterialize,
  rollbackMaterialize,
  withInstallLock,
  withGlobalExtensionLifecycleLock,
  type MaterializeResult,
} from "./materialize-agent-package";
// PROJECT-TEMPLATE install gate (cinatra#1032 deliverable 3): an agent package
// shipping cinatra/project-template.json must satisfy the typed template
// contract + the exact-match worker-ref rule against its own
// cinatra.dependencies edges, or the install refuses in the inert window.
// Imported DYNAMICALLY at the call site (route-graph ratchet: keeps the gate
// module + its sdk contract off every locked route's static graph).

/** What `written` changed on the template, at the values `prior` held (cinatra#5567). */
function priorTemplateValues(
  prior: AgentTemplateRecord,
  written: Partial<CreateAgentTemplateInput>,
): Partial<CreateAgentTemplateInput> {
  const held = prior as Record<string, unknown>;
  const fields = Object.entries(written).flatMap(([key, value]) => (value === undefined ? [] : [key]));
  return Object.fromEntries(
    [...fields, "seededFlowDigest"].filter((key) => held[key] !== undefined).map((key) => [key, held[key]]),
  );
}

export type InstallAgentFromPackageInput = {
  packageName: string;
  packageVersion?: string;
  orgId?: string;
  /**
   * cinatra#793: the org scope for the FINALIZED store-payload resolution
   * (exact-org anchor resolution — the SAME scope the dispatcher ensured the
   * canonical row at; `null` = platform scope). OMITTED (undefined) →
   * platform-global resolution. Deliberately SEPARATE from `orgId` (the
   * template-seed creator org) so payload anchoring never shifts row ownership.
   */
  anchorOrgId?: string | null;
  /**
   * cinatra#793: when true the FINALIZED store payload is REQUIRED — a
   * resolution miss / version mismatch FAILS LOUD instead of falling back to a
   * registry extract. The dispatcher-routed ROOT install sets this (its store
   * pipeline ran first, so a miss is an invariant violation, and a silent
   * registry fallback would reintroduce the registry TOCTOU the store routing
   * closes). Saga-external transitive dependency nodes leave it unset.
   */
  requireStorePayload?: boolean;
  /**
   * cinatra#6362: the sha512 SRI the caller checked for this exact version. A
   * registry extract enforces it, so bytes that differ from the checked ones
   * fail before anything is written. Absent: the registry's own integrity.
   */
  expectedIntegrity?: string;
  /** Server-derived supplied install context, distinct from store-first registry
   * saga installs. The original canonical anchor never inherits the translated
   * native template owner. Claims are metadata, not authorization inputs. */
  suppliedClaimContext?: {
    rootAnchor: InstallRowOwnership;
    provenance: SuppliedPackageProvenance;
  };
  creatorId?: string;
  // Includes "active" so the install handler can pass status:"active" and
  // newly installed extensions appear in /agents (which filters by status
  // IN ('active','published')).
  status?: "draft" | "published" | "active";
  // Install-time owner tier. Threaded from installRegistryPackageAtScope's
  // `target.{level,id}` down to the agent_templates row INSERT. Optional for
  // back-compat with non-registry install callers (e.g., ZIP imports) that
  // have not been updated.
  ownerLevel?: "user" | "team" | "organization" | "workspace" | "project";
  ownerId?: string;
  /** The place a person chose for this install (cinatra#7661). Absent: the stored one stays. */
  installedFor?: AgentInstallPlace;
  /**
   * cinatra#2616: the organization on whose behalf this install runs — the
   * IDENTITY CLAIMANT for `agent_templates.package_name`. Defaults to
   * `orgId ?? anchorOrgId ?? <platform>`, the same scope rule the dependency
   * planner already uses. The `anchorOrgId` fallback is load-bearing: the
   * extension/marketplace handler threads ONLY that, so without it the
   * marketplace path would claim as platform and skip the guard entirely.
   * Threaded EXPLICITLY by the dependency-tree installer so transitive members
   * claim as the root's organization instead of falling back to platform.
   */
  claimantOrgId?: string | null;
  /**
   * cinatra#5567: further work of this install, run while the previous version
   * can still be put back: the new runtime files are in place, the template is
   * untouched. A throw undoes the install and leaves the agent that was there.
   */
  whileReversible?: () => Promise<void>;
  /** The caller registers the skills of this package itself. Otherwise this install does, and puts them back when it fails. */
  callerRegistersSkills?: boolean;
};

export type InstallAgentFromPackageResult = {
  templateId: string;
  versionId: string;
  packageName: string;
  packageVersion: string;
  /**
   * @deprecated DECLARE/WRITE surface for the legacy `cinatra.agentDependencies`
   * vocabulary. The canonical replacement is `cinatra.dependencies` (read via
   * `parseManifestDependencyEdges`). This field is kept during the deprecation
   * window for back-compat; new callers should consume the canonical dependency
   * edges instead. (Removal tracked as a follow-up milestone.)
   *
   * cinatra#1058: widened to the requirement-carrying union — an OPTIONAL
   * projected agent edge is `{ range, requirement: "optional" }`; REQUIRED /
   * legacy entries stay bare range strings.
   */
  agentDependencies: Record<string, string | { range: string; requirement: "required" | "optional" }>;
  /** Runtime files materialized to the WayFlow mount. */
  materialized?: {
    targetDir: string;
    wasReinstall: boolean;
  } | null;
  /** Explanation when materialize was skipped. */
  materializeSkippedReason?: string;
  /** What the common check found beyond the refusals (cinatra#7013). Absent for an agent
   *  from the store: the install pipeline checked it, and its own result holds this. */
  checkWarnings?: InstallCheckWarnings;
};

export async function installAgentFromPackage(
  input: InstallAgentFromPackageInput,
  config?: VerdaccioConfig,
): Promise<InstallAgentFromPackageResult> {
  // Acquire the GLOBAL lifecycle lock at the very top, BEFORE extraction and
  // dependency resolution, so install is strictly serialized against
  // extensions_purge across ALL packages. The re-entrant per-package
  // withInstallLock below is acquired too late to stop a dependent root being
  // staged around a concurrent purge.
  return withGlobalExtensionLifecycleLock(() =>
    _installAgentFromPackageImpl(input, config),
  );
}

// cinatra#793: STORE-FIRST payload acquisition. When the exact (package,
// version) being installed is already MATERIALIZED + FINALIZED in the unified
// content-addressed store (the dispatcher's store pipeline runs BEFORE the
// agent handler, so the root package of every dispatcher install/update is),
// consume THAT payload: copy the SRI-verified digest dir into a temp dir shaped
// exactly like a registry extract, so every downstream step (validate → seed →
// materialize-to-mount → cleanup) is unchanged and the store dir itself is
// never mutated. Falls back to the registry extract for packages with no
// finalized payload — the non-saga full-tree installer's TRANSITIVE dependency
// nodes never pass the dispatcher, so they have no store payload (yet; the
// batch saga path dispatches every member through the dispatcher and is fully
// store-backed).
async function acquireAgentPackagePayload(
  input: {
    packageName: string;
    packageVersion?: string;
    anchorOrgId?: string | null;
    requireStorePayload?: boolean;
    expectedIntegrity?: string;
  },
  resolvedConfig: VerdaccioConfig,
): Promise<Awaited<ReturnType<typeof extractAgentPackage>> & { checkWarnings?: InstallCheckWarnings }> {
  try {
    const { resolveFinalizedStorePayload } = await import("@/lib/extension-store-payload");
    const payload = await resolveFinalizedStorePayload({
      packageName: input.packageName,
      expectedKind: "agent",
      ...(input.anchorOrgId !== undefined ? { orgId: input.anchorOrgId } : {}),
    });
    if (
      input.requireStorePayload &&
      (!payload || (input.packageVersion && payload.version !== input.packageVersion))
    ) {
      // Dispatcher-routed ROOT install: the store pipeline finalized this exact
      // (package, version) BEFORE this handler ran — a miss here means the
      // handler would install DIFFERENT bytes than the canonical row anchors.
      throw new Error(
        `[installAgentFromPackage] no FINALIZED store payload for ${input.packageName}` +
          `${input.packageVersion ? `@${input.packageVersion}` : ""}` +
          `${payload ? ` (found version ${payload.version ?? "unknown"})` : ""} — the ` +
          `dispatcher's store pipeline must finalize before the agent handler consumes it; ` +
          `refusing the registry-extract fallback.`,
      );
    }
    if (payload && (!input.packageVersion || payload.version === input.packageVersion)) {
      const { mkdtemp, cp, readFile, access } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { readAgentPayloadFromExtractedPackage } = await import("@cinatra-ai/registries");
      const tempDir = await mkdtemp(join(tmpdir(), "cinatra-agent-store-payload-"));
      await cp(payload.storeDir, tempDir, { recursive: true });
      const manifest = JSON.parse(await readFile(join(tempDir, "package.json"), "utf8")) as {
        version?: string;
      };
      // Same payload/readme resolution as extractAgentPackage (the OAS Flow
      // document from cinatra/oas.json only; a root agent.json is refused).
      const oasPayload = await readAgentPayloadFromExtractedPackage(tempDir);
      const readmePath = join(tempDir, "README.md");
      const readme = (await access(readmePath).then(() => true).catch(() => false))
        ? await readFile(readmePath, "utf8")
        : null;
      return {
        packageName: input.packageName,
        packageVersion:
          payload.version ?? input.packageVersion ?? manifest.version ?? "0.0.0",
        manifest,
        payload: oasPayload,
        readme,
        tempDir,
      };
    }
  } catch (err) {
    if (input.requireStorePayload) throw err;
    console.warn(
      `[installAgentFromPackage] store-payload read for ${input.packageName} failed — ` +
        `falling back to the registry extract:`,
      err instanceof Error ? err.message : err,
    );
  }
  const extracted = await extractAgentPackage(
    {
      packageName: input.packageName,
      packageVersion: input.packageVersion,
      ...(input.expectedIntegrity ? { expectedIntegrity: input.expectedIntegrity } : {}),
    },
    resolvedConfig,
  );
  // cinatra#3828: the registry extract places an agent without the install
  // pipeline (a transitive member of the full-tree installer, the re-install
  // after a publish), so it runs the pipeline's role rules here, judged as the
  // kind this road installs. The extract is this road's own temporary copy, so
  // a refusal removes it; no store directory is touched. The finalized store
  // payload above was judged by the pipeline when it was installed.
  const { installCheckWarnings, readKindRoleFindingsFromStore, KindRoleRuleError } = await import("@/lib/extension-kind-role-install-gate");
  // No store stands before this road, so it refuses a manifest kind other than
  // "agent" itself, as the store does for a contradicting kind.
  const declaredKind = (extracted.manifest as { cinatra?: { kind?: unknown } } | undefined)?.cinatra?.kind;
  if (typeof declaredKind === "string" && declaredKind !== "agent") {
    await cleanupExtractedAgentPackage(extracted.tempDir);
    throw new Error(`[installAgentFromPackage] ${input.packageName}: manifest cinatra.kind ${JSON.stringify(declaredKind)} contradicts the agent this road installs; refusing.`);
  }
  let findings: Awaited<ReturnType<typeof readKindRoleFindingsFromStore>>;
  try {
    findings = await readKindRoleFindingsFromStore(extracted.tempDir, "agent");
  } catch (err) {
    await cleanupExtractedAgentPackage(extracted.tempDir);
    throw err;
  }
  if (findings.length > 0) {
    await cleanupExtractedAgentPackage(extracted.tempDir);
    const detail = findings.map((f) => `  [${f.rule}] ${f.file}: ${f.detail}`).join("\n");
    throw new KindRoleRuleError(`refusing to install ${input.packageName}:\n${detail}`, findings);
  }
  return { ...extracted, checkWarnings: await installCheckWarnings({ storeDir: extracted.tempDir, packageName: extracted.packageName, packageVersion: extracted.packageVersion, expectedKind: "agent" }) };
}

async function _installAgentFromPackageImpl(
  input: InstallAgentFromPackageInput,
  config?: VerdaccioConfig,
): Promise<InstallAgentFromPackageResult> {
  if (input.suppliedClaimContext && input.requireStorePayload !== true) {
    throw new Error("[installAgentFromPackage] supplied claims require the finalized root payload");
  }
  const resolvedConfig = ensureConfig(config, "installAgentFromPackage");
  // cinatra#2616 — WHO is claiming this package name. Derived once, before any
  // I/O, and THROWS when the caller's org values disagree (claiming as A while
  // stamping B would let the predicate pass against A's row and the patch write
  // B's org). A caller with no organization at all claims as the instance
  // operator (boot seeding, the CLI); every user-facing route resolves one.
  const claim = deriveAgentTemplateIdentityClaim({
    claimantOrgId: input.claimantOrgId ?? null,
    orgId: input.orgId ?? null,
    anchorOrgId: input.anchorOrgId ?? null,
  });
  if (claim.kind === "platform") {
    console.info(
      `[installAgentFromPackage] ${input.packageName} claims '${input.packageName}' as the ` +
        "INSTANCE OPERATOR (no organization in this install context).",
    );
  }
  const extracted = await acquireAgentPackagePayload(
    {
      packageName: input.packageName,
      packageVersion: input.packageVersion,
      ...(input.anchorOrgId !== undefined ? { anchorOrgId: input.anchorOrgId } : {}),
      ...(input.requireStorePayload !== undefined
        ? { requireStorePayload: input.requireStorePayload }
        : {}),
      ...(input.expectedIntegrity ? { expectedIntegrity: input.expectedIntegrity } : {}),
    },
    resolvedConfig,
  );
  // Install transaction lock spans materialize -> DB write -> commit/rollback.
  // The lock is re-entrant via AsyncLocalStorage in materialize-agent-package,
  // so callers that hold an outer lock, such as extension-handler around its
  // skill-registration compensation flow, re-enter without deadlock.
  return withInstallLock(extracted.packageName, async () => {
  try {
    // Plugin-system returns raw manifest/payload; re-apply agent-specific
    // validation. A contract violation throws a STRUCTURED, per-package/per-field
    // AgentPackageContractViolationError (not a raw ZodError → opaque 500); on a
    // closure member the batch saga re-throws it raw and the MCP install surface
    // renders it as a structured result.
    const manifest = parseAgentPackageManifestForInstall(
      extracted.manifest,
      extracted.packageName,
    );

    if (manifest.cinatra.packageType !== CINATRA_AGENT_PACKAGE_TYPE) {
      throw new Error(`Unsupported package type: ${manifest.cinatra.packageType}`);
    }
    if (manifest.cinatra.manifestVersion !== CINATRA_AGENT_MANIFEST_VERSION) {
      throw new Error(`Unsupported manifest version: ${manifest.cinatra.manifestVersion}`);
    }

    // derive the agent_templates row seed DIRECTLY from the
    // extracted `cinatra/oas.json` + the validated `package.json#cinatra` block
    // (compiled via compileOasAgentJson — the SAME derivation the ZIP-import path
    // uses). This REPLACES the dropped `agentPackagePayloadSchema.parse`: a
    // package with no compilable OAS (or a langgraph provider that the OAS cannot
    // satisfy) THROWS HERE, in the same inert window the old parse occupied —
    // BEFORE the pin gate, the disk materialize, and any DB write — so a refusal
    // mutates nothing. The contract is NOT weakened.
    const seed = await buildAgentTemplateInstallSeed({
      extractedTempDir: extracted.tempDir,
      packageName: extracted.packageName,
      packageVersion: extracted.packageVersion,
      manifest,
    });

    // REQUIRED-PIN GATE (the host → extension half of the compatibility
    // contract) on the agent-package path: the registry-package server actions
    // and the dependency-tree installer dispatch HERE directly (not through the
    // extension-registry installer that gates the other kinds), so the pin must
    // be enforced at this single per-package writer too. `extracted.packageVersion`
    // is the CONCRETE version from the verified package's own package.json on
    // every route (direct install, update, transitive dependency node). Runs
    // with the other manifest validations, BEFORE the disk materialize and any
    // agent_templates/skill write — a refusal mutates nothing. Dynamic import:
    // @cinatra-ai/agents → @cinatra-ai/extensions is a static cycle.
    {
      const { checkRequiredExtensionVersionPin } = await import(
        "@cinatra-ai/extensions/required-in-prod"
      );
      // cinatra#2616 — the IDENTITY CLAIM, resolved in the inert window. A name
      // held by ANOTHER organization refuses HERE, before the disk materialize
      // and before any DB write, so the refusal mutates nothing — the same
      // posture as the pin / dependents / project-template gates around it.
      // This is the fast path; the authoritative guard is the claim predicate
      // riding the write below.
      const isUpdateRoute =
        (await resolveAgentTemplateIdentityClaim({
          packageName: extracted.packageName,
          claim,
        })).outcome === "owned";
      const pin = checkRequiredExtensionVersionPin({
        packageName: extracted.packageName,
        version: extracted.packageVersion,
        // Accurate op label for the refusal copy: an existing template row
        // means this is the upsert/update route. Read-only; the upsert branch
        // below re-reads its own snapshot after materialize as before.
        op: isUpdateRoute ? "update" : "install",
      });
      if (!pin.ok) throw new Error(pin.reason);

      // UPDATE GATE (#180 item 6) on the agent path too — the registry-package
      // server actions and the dependency-tree installer dispatch HERE
      // directly (not through the extension-registry dispatcher that gates
      // the other kinds), so the dependent-range check must run at this
      // per-package writer as well. Same inert window as the pin gate: a
      // refusal mutates nothing. The canonical store may legitimately have no
      // rows for a dispatcher-less agent install — the gate is a no-op then.
      if (isUpdateRoute) {
        const { listInstalledExtensions } = await import(
          "@cinatra-ai/extensions/canonical-store"
        );
        const { assertUpdateDoesNotBreakDependents } = await import(
          "@cinatra-ai/extensions/dependency-closure"
        );
        const allRows = await listInstalledExtensions({});
        assertUpdateDoesNotBreakDependents(
          extracted.packageName,
          extracted.packageVersion,
          allRows,
        );
      }
    }

    const legacyAgentDependencies: Record<string, string> =
      (manifest.cinatra as { agentDependencies?: Record<string, string> }).agentDependencies ?? {};

    // DEPENDENCY-EDGE DUAL-READ (#180): the agent path is a MATERIALIZING
    // install path, so its canonical row must carry the
    // manifest's real edges instead of the dispatcher's `dependencies: []`
    // seed. Read them HERE, with the other manifest validations and BEFORE
    // the disk materialize / any agent_templates write — a malformed
    // `cinatra.dependencies` entry or a canonical-vs-legacy
    // `agentDependencies` conflict throws and the refusal mutates nothing.
    // The write TARGETS (live canonical rows) are ALSO resolved here, in the
    // same inert window: the resolve is fail-loud on an unreachable canonical
    // store, and running it before `updateAgentTemplate`/`createAgentVersion`
    // means a transient store failure refuses the install while NOTHING has
    // mutated — the edges are then WRITTEN below, at the
    // finalize seams, against these pre-resolved targets.
    // Dynamic import: @cinatra-ai/agents -> @cinatra-ai/extensions is a static cycle.
    const { parseManifestDependencyEdges, resolveLiveCanonicalEdgeTargets, writeDependencyEdgesToCanonicalRows, versionConstraintToRange } = await import(
      "@cinatra-ai/extensions/manifest-dependencies"
    );
    const dependencyEdges = parseManifestDependencyEdges(extracted.manifest, {
      packageName: extracted.packageName,
    }).edges;
    const dependencyEdgeTargets = await resolveLiveCanonicalEdgeTargets({
      packageName: extracted.packageName,
    });

    // PROJECT-TEMPLATE KIND GATE (cinatra#1032 deliverable 3): a shipped
    // cinatra/project-template.json must validate against the typed template
    // contract AND every template worker ref must EXACT-MATCH a
    // cinatra.dependencies edge (the "one truth source" rule). Runs in the
    // same inert window as the other manifest validations — BEFORE the disk
    // materialize and any agent_templates write, so a refusal (a structured
    // ProjectTemplateContractViolationError) mutates nothing. Packages with no
    // template file no-op here.
    {
      const { enforceProjectTemplateInstallContract } = await import(
        "./project-template-install-gate"
      );
      await enforceProjectTemplateInstallContract({
        extractedTempDir: extracted.tempDir,
        packageName: extracted.packageName,
        dependencyEdges,
      });
    }

    // RUNTIME-GATE PROJECTION (cinatra#1056): derive the two runtime-gate
    // columns the template row carries from ONE truth source — the canonical
    // `cinatra.dependencies` edges (read alongside the legacy dual-read map):
    //   - `kind: "connector"` edges → connector_dependencies, each carrying its
    //     `requirement` so the run-enqueue connector preflight gates on the real
    //     requirement instead of a hardcoded one (the optional-skip BEHAVIOR is
    //     a later wave; W1 projects the value, both requirements still fail
    //     closed at the preflight).
    //   - `kind: "agent"` edges → merged into agent_dependencies (the
    //     orchestrator-readiness source), each carrying its `requirement`.
    //     REQUIRED edges project as a BARE range string (the legacy shape — the
    //     readiness gate hard-fails on a missing required sub-agent, unchanged);
    //     OPTIONAL edges project as `{ range, requirement: "optional" }` so the
    //     readiness gate routes a missing optional sub-agent to stop-run-hitl
    //     instead of hard-failing the run (cinatra#1058 — the wave #1056
    //     deferred: #1056 DROPPED optional agent edges entirely to avoid a wrong
    //     hard-block; this wave wires the real optional behavior).
    // Kind-LESS edges (a legacy-only manifest that projected through
    // `parseManifestDependencyEdges` with no kind) are NOT projected here — the
    // legacy `agentDependencies` map already carries those, so dual-read gating
    // is preserved for an artifact that only declares the legacy vocabulary.
    const connectorDependencies: Record<string, { range: string; requirement: "required" | "optional" }> =
      Object.fromEntries(
        dependencyEdges
          .filter((e) => e.kind === "connector")
          .map((e) => [
            e.packageName,
            { range: versionConstraintToRange(e.versionConstraint), requirement: e.requirement },
          ]),
      );
    const agentDependencies: Record<
      string,
      string | { range: string; requirement: "required" | "optional" }
    > = {
      ...legacyAgentDependencies,
      ...Object.fromEntries(
        dependencyEdges
          .filter((e) => e.kind === "agent")
          .map((e) => [
            e.packageName,
            e.requirement === "optional"
              ? { range: versionConstraintToRange(e.versionConstraint), requirement: "optional" as const }
              : versionConstraintToRange(e.versionConstraint),
          ]),
      ),
    };

    // TYPED-PRODUCTION PREFLIGHT (cinatra#1788, epic #1785): the manifest
    // `cinatra.produces` contract is the ONLY path for typed agent output.
    // Every produces entry MUST resolve to a REQUIRED artifact-kind dependency
    // in the install closure whose manifest declares the referenced object-type
    // claim (exact objectTypeId when the entry carries one). Enforced
    // FAIL-CLOSED HERE, in the same inert window as the pin / dependency-edge
    // gates above — BEFORE the disk materialize and any agent_templates / skill
    // write, so a refusal mutates nothing. REPLACES the removed post-write
    // produced-artifact advisory (#1059): no mutate-then-warn path remains and
    // no dynamic type is minted. The required artifact-kind dependency's claims
    // use registry PLANNED-closure manifests for registry installs. Supplied
    // roots instead use the already-installed, trusted required-edge target;
    // neither road queries post-write state or performs a dependency install.
    await enforceTypedProducesContractForInstall({
      manifest: extracted.manifest,
      packageName: extracted.packageName,
      packageVersion: extracted.packageVersion,
      config: resolvedConfig,
      suppliedClaimContext: input.suppliedClaimContext,
    });

    // Canonical agent type for the template row. Sourced from the OAS-compile
    // result (compiled.type), falling back to manifest.cinatra.type, with the
    // same alias canonicalization the row enum requires — all done inside
    // buildAgentTemplateInstallSeed so install and ZIP-import seed identically.
    const type = seed.type;

    // lgGraph* are NOT in the OAS Flow document → null for WayFlow/OAS packages
    // (a langgraph provider was already rejected in the seed builder).
    // executionProvider sources from manifest.cinatra.executionProvider.
    const lgGraphCode: string | null = seed.lgGraphCode;
    const lgGraphId: string | null = seed.lgGraphId;
    const executionProvider: string | null = seed.executionProvider;

    // Materialize the tarball's runtime files to the WayFlow agents mount
    // BEFORE the DB write, so the file is the prerequisite for any subsequent
    // reload. On DB failure below, the materialize is rolled back
    // (rollbackMaterialize restores any prior dir and deletes the
    // freshly-written one). On DB success, the prior dir backup is committed
    // (commitMaterialize).
    //
    // Materialize throws are fatal: we propagate so the DB write never lands
    // on a half-installed extension. A documented soft-skip (e.g. tarball
    // missing cinatra/oas.json) returns `materialized: false` instead of
    // throwing.
    //
    const materializeResult = await materializeAgentPackageToDisk({
      extractedTempDir: extracted.tempDir,
      packageName: extracted.packageName,
      // cinatra#793: runtime files project into the agent RUNTIME MOUNT
      // (`<extension-data-root>/.agent-mount`) — the deploy-owned dir WayFlow
      // mounts — never a standalone install dir.
      agentInstallDir: resolveAgentRuntimeMountDir(),
    });
    if (!materializeResult.materialized) {
      console.warn(
        `[installAgentFromPackage] materialize skipped for ${extracted.packageName}: ${materializeResult.reason}`,
      );
    }

    // cinatra#2616 — INSERT-ONLY-OR-OWNED-UPDATE, through the ONE shared store
    // operation. `claimAgentTemplateIdentity` resolves the claim, INSERTs when
    // the name is unclaimed, and classifies a `23505` race against the
    // COMMITTED winner — so the loser of a cross-org race receives the identity
    // refusal instead of adopting the winner's row. The former "upsert branch"
    // and "23505 race branch" are now the SAME adopted branch, which also gives
    // the race path the field parity it silently lacked: it used to drop
    // orgId / ownerLevel / ownerId, so a same-org racer lost its install target.
    //
    // What the claim RECORDS on a fresh insert: absent an explicit
    // `input.orgId` — the marketplace/extension handler threads only
    // `anchorOrgId` — the row used to land `org_id NULL`, so the name stayed
    // UNCLAIMED and the next organization could take it. Recording the claimant
    // here is what makes the claim durable without DDL, and it is NOT the
    // ownership shift cinatra#793 forbids: that rule protects an EXISTING row
    // from having its owner moved by a payload-anchor scope, and an INSERT has
    // no prior owner to move. It also lands the row DETERMINATE
    // (`withDeterminateInstallScope` derives owner_level='organization' /
    // owner_id=<org> from it), which is the healthy shape cinatra#2620's boot
    // reconcile otherwise has to repair after the fact.
    const recordedClaimOrgId = agentTemplateIdentityClaimOrgToRecord(claim, input.orgId);
    const effectiveOrgId = input.orgId ?? recordedClaimOrgId;
    const snapshot = seed.snapshot;
    const contentHash = seed.contentHash;
    const freshSeed = {
      name: seed.name,
      description: seed.description,
      sourceNl: seed.sourceNl,
      compiledPlan: seed.compiledPlan,
      inputSchema: seed.inputSchema,
      outputSchema: seed.outputSchema,
      approvalPolicy: seed.approvalPolicy,
      type,
      taskSpec: seed.taskSpec,
      snapshot: seed.snapshot,
      creatorId: input.creatorId,
      orgId: effectiveOrgId,
      // Owner tier flows through the seed into createAgentTemplate.
      ownerLevel: input.ownerLevel,
      ownerId: input.ownerId,
      packageName: extracted.packageName,
      packageVersion: extracted.packageVersion,
      agentDependencies:
        Object.keys(agentDependencies).length > 0 ? agentDependencies : undefined,
      connectorDependencies:
        Object.keys(connectorDependencies).length > 0 ? connectorDependencies : undefined,
      // hitlScreens flows through the seed into createAgentTemplate so a fresh
      // install seeds the SAME value the adopted branch writes. Pass the array
      // verbatim (even when empty) so both branches persist an identical column
      // value ("[]" for no screens) rather than NULL vs "[]".
      hitlScreens: seed.hitlScreens,
      lgGraphCode,
      lgGraphId,
      executionProvider: (executionProvider as "openai" | "anthropic" | "gemini" | "langgraph" | "wayflow" | "default" | null) ?? undefined,
      // cinatra#2047 D-1 — the compiled manifest LIFECYCLE declaration rides the
      // fresh-install seed so both install branches persist it identically.
      lifecycleConfig: seed.lifecycleConfig,
      // cinatra#2498 — same parity for the binding-presence authority.
      hasArtifactBindings: seed.hasArtifactBindings,
      // cinatra#3208 — and for the executed declaration itself, so the
      // run-completion materializer resolves a run's bindings from the template
      // version it executed instead of re-reading the package registry.
      artifactBindings: seed.artifactBindings,
      // cinatra#4150 — and for the publishing-step declaration.
      publishingSteps: seed.publishingSteps,
      publishRows: seed.publishRows,
      status: input.status ?? "draft",
    };

    let templateId: string;
    let versionId: string;
    // The template as it stood before this install rewrote it, put back when a
    // later step fails and the files roll back (cinatra#4264 A1b, cinatra#5567).
    let templateRestore: { templateId: string; prior: Partial<CreateAgentTemplateInput> } | null = null;
    let edgesTouched = false;
    let undoSkills: (() => Promise<void>) | undefined;
    try {
      await input.whileReversible?.();
      const skillsDir = join(extracted.tempDir, "skills");
      if (!input.callerRegistersSkills && existsSync(skillsDir)) {
        const { readRegisteredSkills, restoreRegisteredSkills, upsertSkillsFromDir } = await import("./agent-skill-registration");
        const skillsBefore = await readRegisteredSkills(extracted.packageName);
        undoSkills = () => restoreRegisteredSkills(extracted.packageName, skillsBefore);
        await upsertSkillsFromDir(skillsDir, extracted.packageName);
      }

      const claimed = await claimAgentTemplateIdentity(
        { packageName: extracted.packageName, claim },
        { insert: () => createLocalAgentTemplateVersion({ seed: freshSeed }) },
      );

      if (claimed.mode === "created") {
        templateId = claimed.created.templateId;
        versionId = claimed.created.versionId;
        // cinatra#4264 A1b (review 2): a fresh row has no prior declaration;
        // a later failure clears the list this install wrote.
        if (freshSeed.lifecycleConfig !== null && freshSeed.lifecycleConfig !== undefined) {
          templateRestore = { templateId, prior: { lifecycleConfig: null } };
        }
      } else {
        const existing = claimed.row;
        versionId = randomUUID();
        // Update scalar fields on the existing template row. Field list mirrors
        // the seed above — every seed field the fresh-install branch writes must
        // land on the adopted branch too.
        //
        // The claim is passed as the THIRD argument, and that is the
        // authoritative guard: `(org_id IS NULL OR org_id = <claimant>)` rides
        // the WHERE of every statement the update issues, all inside one
        // transaction. The resolution in the inert window above is only a fast
        // path — a row adopted between then and now still refuses HERE.
        const written: Partial<CreateAgentTemplateInput> = {
          name: seed.name,
          description: seed.description ?? undefined,
          sourceNl: seed.sourceNl,
          compiledPlan: seed.compiledPlan as CompiledStep[] | undefined,
          inputSchema: seed.inputSchema,
          outputSchema: seed.outputSchema ?? undefined,
          approvalPolicy: seed.approvalPolicy as ApprovalPolicy | undefined,
          type,
          taskSpec: seed.taskSpec ?? undefined,
          lgGraphCode,
          lgGraphId,
          executionProvider: (executionProvider as "openai" | "anthropic" | "gemini" | "langgraph" | "wayflow" | "default" | null) ?? undefined,
          // cinatra#2047 D-1: re-project the compiled manifest LIFECYCLE
          // declaration on every (re)install. Passed EXPLICITLY (never omitted) so
          // a version that DROPS the block clears the column instead of leaving a
          // stale repairCapable behind.
          lifecycleConfig: seed.lifecycleConfig,
          // cinatra#2498: re-project the OAS compiler's own binding-presence
          // result on every (re)install, exactly as lifecycleConfig does — a
          // version that DROPS its last binding must flip the column back to
          // false, not leave a stale true behind. packageVersion rides the SAME
          // update (below), not a separate call, so the two land ATOMICALLY:
          // the run-completion materializer only trusts has_artifact_bindings
          // when it's read alongside a package_version that still matches the
          // reading run's own pin (codex round-2 finding) — a window where one
          // column reflects the new version and the other the old would let a
          // concurrently-completing run of the OLD version see a package_version
          // match paired with the NEW version's (wrong) flag.
          hasArtifactBindings: seed.hasArtifactBindings,
          // cinatra#3208: the executed declaration re-projects on every
          // (re)install for the same reason and under the same atomicity
          // rule — it rides THIS update, alongside packageVersion, never a
          // separate write, so a concurrently-completing run of the OLD
          // version can never see a matching package_version paired with the
          // NEW version's bindings.
          artifactBindings: seed.artifactBindings,
          // cinatra#4150: re-projected on every (re)install, so a version
          // that drops its last declaration clears the list.
          publishingSteps: seed.publishingSteps,
          publishRows: seed.publishRows,
          // cinatra#4903: the row remembers the digest of the flow this
          // install leaves on it, written in this update's transaction.
          recordSeededFlowDigest: true,
          packageVersion: extracted.packageVersion,
          agentDependencies:
            Object.keys(agentDependencies).length > 0 ? agentDependencies : undefined,
          connectorDependencies:
            Object.keys(connectorDependencies).length > 0 ? connectorDependencies : undefined,
          hitlScreens: seed.hitlScreens ?? undefined,
          status: input.status ?? (existing.status as "draft" | "published" | "active"),
          // Org + owner tier must follow the install target on re-install too.
          // Otherwise the audit row written by installRegistryPackageAtScope says
          // targetScope: { level: "team", id: "team-X" } while this DB row keeps
          // the prior owner_level / owner_id, producing an auth-vs-state divergence
          // for any downstream reader (e.g. enforceResourceAccess) that consults
          // agent_templates.owner_level / owner_id.
          // org_id rides the same rule (cinatra#847): the freshSeed persists it,
          // so re-installing a still-NULL-org row (e.g. a boot-seeded template a
          // user installs) must stamp org_id here or the org-scoped /agents
          // "Installed agents" card keeps excluding it. undefined leaves the
          // column unchanged. cinatra#2616 additionally RECORDS the claim on an
          // adopted org-less row, so an anchor-only marketplace update no longer
          // leaves the name unclaimed for the next organization to take.
          orgId: effectiveOrgId,
          ownerLevel: input.ownerLevel,
          ownerId: input.ownerId,
          installedFor: input.installedFor,
        };
        // The claimed row carries only its identity columns; the undo needs them all.
        const held = await readAgentTemplateByPackageName(extracted.packageName);
        const updated = await updateAgentTemplate(existing.id, written, claim);
        // A null result is a REFUSAL, not a shrug: the row moved or was removed
        // under us. Never write a version, an edge or a commit after one.
        if (!updated) {
          throw new Error(
            `[installAgentFromPackage] the identity claim on '${extracted.packageName}' could ` +
              "not be applied — the template row moved or was removed mid-install. Retry the install.",
          );
        }
        if (held) templateRestore = { templateId: existing.id, prior: priorTemplateValues(held, written) };
        templateId = existing.id;
      }

      // EDGE PERSISTENCE (#180): land the manifest edges on the PRE-RESOLVED
      // canonical row targets now that the template write committed — the
      // agent path's finalize seam, shared by both claim outcomes. The store
      // read already happened in the inert window above; a WRITE failure here
      // throws into the catch below (materialize rollback) like any other
      // post-write failure on this path.
      edgesTouched = true;
      await writeDependencyEdgesToCanonicalRows(dependencyEdgeTargets, dependencyEdges);

      // The version row of an updated template is the LAST write (cinatra#5567):
      // new runs take the latest one, so none may stay from a failed install.
      if (claimed.mode !== "created") {
        await createAgentVersion({ id: versionId, templateId, contentHash, snapshot });
      } else if (input.installedFor) {
        // The place of a NEW agent is the last write (cinatra#7661): an install
        // that fails before it leaves no place. Nothing is undone after it: the
        // commit below swallows its own failure, so the catch cannot be reached.
        // The lock holds in this process only: a place that a reinstall in
        // another one stored since the INSERT stays.
        const placed = await updateAgentTemplate(templateId, { installedFor: input.installedFor, keepInstalledFor: true }, claim);
        if (!placed) {
          throw new Error(
            `[installAgentFromPackage] the place chosen for '${extracted.packageName}' could not be ` +
              "stored — the template row moved or was removed mid-install. Retry the install.",
          );
        }
      }

      // Commit the materialize (deletes .old backup).
      if (materializeResult !== null) {
        await commitMaterialize(materializeResult);
      }
      return {
        templateId,
        versionId,
        packageName: extracted.packageName,
        packageVersion: extracted.packageVersion,
        ...(extracted.checkWarnings ? { checkWarnings: extracted.checkWarnings } : {}),
        agentDependencies,
        materialized: materializeResult?.materialized
          ? { targetDir: materializeResult.targetDir, wasReinstall: materializeResult.wasReinstall }
          : null,
        materializeSkippedReason:
          materializeResult && !materializeResult.materialized
            ? materializeResult.reason
            : undefined,
      };
    } catch (dbErr) {
      // DB-side failure (including an identity-claim refusal). Roll the
      // materialize back so the WayFlow mount never keeps files with no
      // matching template row; the .old dir (if any) is restored.
      if (materializeResult !== null) {
        await rollbackMaterialize(materializeResult);
      }
      await undoSkills?.();
      // The files are back on the previous version, so everything this install
      // rewrote on the template goes back too (cinatra#5567), as do the edges.
      // Best-effort like the rollback: the original error is rethrown.
      if (templateRestore) {
        try {
          await updateAgentTemplate(templateRestore.templateId, templateRestore.prior, claim);
        } catch (restoreErr) {
          console.warn(
            `[installAgentFromPackage] could not restore the template of ` +
              `'${extracted.packageName}' after the rollback:`,
            restoreErr,
          );
        }
      }
      if (edgesTouched) {
        for (const target of dependencyEdgeTargets) {
          if (!target.priorEdges) continue;
          try {
            await writeDependencyEdgesToCanonicalRows([target], target.priorEdges);
          } catch (restoreErr) {
            console.warn(
              `[installAgentFromPackage] could not restore the dependency edges of ` +
                `'${extracted.packageName}' after the rollback:`,
              restoreErr,
            );
          }
        }
      }
      throw dbErr;
    }
  } finally {
    await cleanupExtractedAgentPackage(extracted.tempDir);
  }
  });
}

// ---------------------------------------------------------------------------
// Typed-production install preflight (cinatra#1788, epic #1785)
// ---------------------------------------------------------------------------

/**
 * FAIL-CLOSED preflight for an agent's `cinatra.produces` typed-production
 * contract — the ONLY path for typed agent output. Resolves the agent's
 * REQUIRED artifact-kind dependencies from the registry (the PLANNED-closure
 * manifests, the same ones the batch saga installs) and verifies every
 * produces entry resolves to one whose manifest declares the referenced
 * object-type claim (the exact `objectTypeId` when the entry carries one).
 * THROWS a precise error NAMING the missing claimant/claim on any violation —
 * the caller (direct install or batch-saga member) aborts BEFORE any write, so
 * a refusal mutates nothing. A no-produces agent is a no-op.
 *
 * REPLACES the removed produced-artifact advisory (#1059): typed production is
 * the enforced manifest contract, not a soft post-write signal, and no dynamic
 * type is minted. Dynamic imports keep the @cinatra-ai/agents →
 * @cinatra-ai/extensions / @cinatra-ai/registries edges off the static graph
 * (same posture as the manifest-dependencies / store-payload reads above).
 */
async function enforceTypedProducesContractForInstall(input: {
  manifest: unknown;
  packageName: string;
  packageVersion: string;
  config: VerdaccioConfig;
  suppliedClaimContext?: InstallAgentFromPackageInput["suppliedClaimContext"];
}): Promise<void> {
  const { readAgentProducesFromPackageManifest } = await import(
    "@cinatra-ai/extensions/agent-produces-reader"
  );
  const produces = readAgentProducesFromPackageManifest(input.manifest);
  if (produces.length === 0) return;
  const cinatraDependencies = (
    input.manifest as { cinatra?: { dependencies?: unknown } } | null | undefined
  )?.cinatra?.dependencies;
  const { getPublishedExtensionSummary, resolveMaxSatisfyingVersion } = await import(
    "@cinatra-ai/registries"
  );
  const installedLookup = input.suppliedClaimContext
    ? await makeInstalledArtifactClaimLookup(input, input.suppliedClaimContext)
    : null;
  const findings = await resolveTypedProducesContract({
    produces,
    cinatraDependencies,
    resolveManifest: async (dep, versionConstraint) => {
      if (installedLookup) return installedLookup(dep, versionConstraint);
      try {
        // Resolve the manifest at the EXACT version the edge PINS — never
        // `latest`; matches the version the install closure selects. An
        // unsatisfiable range or a non-registry pin (git-ref / malformed) FAILS
        // CLOSED (return null → typed entry BLOCKS).
        const q = artifactDepVersionQuery(versionConstraint);
        let packageVersion: string;
        if ("exact" in q) {
          packageVersion = q.exact;
        } else if ("range" in q) {
          const resolved = await resolveMaxSatisfyingVersion(
            { packageName: dep, range: q.range },
            input.config,
          );
          if (!resolved) return null; // no satisfying version → fail closed
          packageVersion = resolved;
        } else {
          return null; // git-ref / malformed constraint → fail closed
        }
        const summary = await getPublishedExtensionSummary(
          { packageName: dep, packageVersion },
          input.config,
        );
        return summary.manifest;
      } catch {
        // A not-found / unresolvable required dependency contributes no claims
        // (fail-closed: a typed produces entry then reads as unclaimed → BLOCK).
        return null;
      }
    },
  });
  if (findings.length > 0) {
    throw new Error(
      `[installAgentFromPackage] typed-production contract failed for ` +
        `${input.packageName}@${input.packageVersion} (cinatra#1788): ` +
        `${findings.map((f) => f.message).join(" | ")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// A SHIPPED row: a package that came with the instance itself, not through the
// install pipeline. Two writers make one:
//   - the image: the boot seeder's static-bundle anchor (`source.type`
//     "bundled", platform scope), for a package compiled into the image
//     (required lock, or the development fleet of a preview image);
//   - a development checkout: the boot heal's `local` row of the in-tree
//     folder (`in-tree@<version>`), later rewritten by the development version
//     record to the current Git commit, for a package synced from the
//     development lock under `extensions/<vendor>/<slug>`.
// Such a row has no install journal, so `resolveInstallAnchor` never anchors
// it. The product instead binds it to the generated image inventory
// (`STATIC_EXTENSION_MANIFEST`) and, for the image, to the digest recorded at
// image build. This judgement is the one `readInstalledClaimManifest` (below)
// applied inline to shipped artifact rows; it is lifted out unchanged
// (cinatra#6407) and takes the kind its caller expects, so the agent-creation
// proposal check can ask it for agents too.
// ---------------------------------------------------------------------------

/** Is the row of a shipped kind (bundled, or a development checkout's own
 *  `local` row with none of the keys a supplied store install records)? */
export function isShippedRowSource(row: InstalledExtension): boolean {
  if (row.source.type === "bundled") return true;
  return (
    process.env.CINATRA_RUNTIME_MODE === "development" &&
    row.source.type === "local" &&
    !["contentDigest", "contentHash", "integrity", "activeDigest"].some((key) => key in row.source)
  );
}

/**
 * The image's own folder and version for a shipped row of `kind`, or null
 * when the row is not exactly the package the instance shipped.
 */
export async function shippedRowImage(
  row: InstalledExtension,
  kind: "agent" | "artifact",
): Promise<{ sourceDir: string; version: string } | null> {
  if (!isShippedRowSource(row)) return null;
  const { realpath } = await import("node:fs/promises");
  let sourceDir: string;
  let expectedVersion: string;
  if (row.source.type === "bundled") {
    // Bundled rows have no install journal. The generated image inventory,
    // rather than a row-supplied sourceDir, owns the metadata read address.
    const { readRecordedBundledDigests } = await import("@/lib/bundled-digests");
    const image = STATIC_EXTENSION_MANIFEST[row.packageName];
    const recorded = readRecordedBundledDigests().get(row.packageName);
    if (row.organizationId !== null || row.kind !== kind || !image ||
        image.packageName !== row.packageName || image.kind !== row.kind ||
        row.source.packageName !== row.packageName || !row.source.version ||
        image.version !== row.source.version || row.version !== image.version ||
        (recorded && (recorded.version !== image.version || recorded.kind !== row.kind || recorded.digest !== row.source.digest)) ||
        (row.source.digest && !recorded)) return null;
    sourceDir = image.sourceDir;
    expectedVersion = image.version;
  } else if (row.source.type === "local") {
    // The boot heal records in-tree@version; the development recorder may
    // replace it with the current core Git SHA without changing row.version.
    // Neither owns a finalized digest. The generated in-tree address, never
    // an arbitrary row path, owns this metadata-only read in development.
    const image = STATIC_EXTENSION_MANIFEST[row.packageName];
    if (row.kind !== kind || !image || image.kind !== row.kind ||
        image.packageName !== row.packageName || !/^@[^/]+\/[^/]+$/.test(row.packageName) ||
        image.sourceDir !== `extensions/${row.packageName.slice(1)}` ||
        image.sourceDir.includes("\\") || image.sourceDir.split("/").some((part) => part === "." || part === "..") ||
        !image.version || row.version !== image.version) return null;
    sourceDir = resolve(process.cwd(), image.sourceDir);
    if (row.source.path !== sourceDir ||
        await realpath(sourceDir) !== resolve(await realpath(process.cwd()), image.sourceDir) ||
        await realpath(join(sourceDir, "package.json")) !== join(await realpath(sourceDir), "package.json")) return null;
    if (row.source.resolvedCommitOrTreeHash === `in-tree@${image.version}`) {
      // This exact heal writer always creates a platform row.
      if (row.organizationId !== null || row.ownerLevel !== "platform" ||
          (row.ownerId !== null && row.ownerId !== "__platform__")) return null;
    } else {
      const { currentGitSha } = await import("@cinatra-ai/extensions/dev-version");
      if (!/^[0-9a-f]{7,40}$/.test(row.source.resolvedCommitOrTreeHash) ||
          row.source.resolvedCommitOrTreeHash !== currentGitSha()) return null;
    }
    expectedVersion = image.version;
  } else {
    return null;
  }
  return { sourceDir, version: expectedVersion };
}

/** Read ONLY metadata of an exact installed row. Never execute its code or
 * substitute a default/global row for the selected identity. */
async function readInstalledClaimManifest(row: InstalledExtension): Promise<Record<string, unknown> | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    let sourceDir: string;
    let expectedVersion: string | null = null;
    if (isShippedRowSource(row)) {
      // cinatra#6407: the shipped-row judgement, lifted out unchanged (above).
      const shipped = await shippedRowImage(row, "artifact");
      if (!shipped) return null;
      sourceDir = shipped.sourceDir;
      expectedVersion = shipped.version;
    } else {
      const { resolveInstallAnchor } = await import("@/lib/extension-install-anchor");
      const { readInstallOpForVersion } = await import("@/lib/extension-install-ops");
      const { storeDigestDirV2 } = await import("@/lib/extension-package-store-core");
      const { resolveExtensionDataRoot } = await import("@/lib/extension-data-root");
      const anchor = await resolveInstallAnchor(row.packageName, {
        orgId: row.organizationId,
        readActiveInstall: async () => row,
        readGrant: async () => null, // claims confer no host-port grant
        readInstallOp: (name, orgId) => readInstallOpForVersion(name, orgId,
          row.isDefault === false ? (row.version ?? "0.0.0") : "0.0.0"),
      });
      if (!anchor || !anchor.digest || anchor.installId !== row.id || anchor.kind !== row.kind) return null;
      sourceDir = storeDigestDirV2(resolveExtensionDataRoot(), row.kind as "agent" | "artifact", row.packageName, anchor.digest);
      // Supplied canonical 0.0.0 is a storage floor, NEVER the payload version.
      if (row.source.type === "verdaccio") expectedVersion = row.source.version;
    }
    const manifest = JSON.parse(await readFile(join(sourceDir, "package.json"), "utf8")) as Record<string, unknown>;
    const kind = (manifest.cinatra as { kind?: unknown } | undefined)?.kind;
    if (manifest.name !== row.packageName || typeof manifest.version !== "string" || !manifest.version ||
        kind !== row.kind || (expectedVersion !== null && manifest.version !== expectedVersion) ||
        (row.version && row.version !== "0.0.0" && manifest.version !== row.version)) return null;
    return manifest;
  } catch {
    return null; // missing bytes / unfinalized / contradictory metadata => no claims
  }
}

/** Supplied metadata must bind the original canonical root and its current
 * delivered manifest. Persisted edges are reused only when their declarations
 * match that manifest; a previous upload's pins never control a new upload. */
async function makeInstalledArtifactClaimLookup(
  input: { manifest: unknown; packageName: string; packageVersion: string },
  context: NonNullable<InstallAgentFromPackageInput["suppliedClaimContext"]>,
): Promise<(name: string, constraint: unknown) => Promise<unknown>> {
  const { readInstalledExtensionsByPackageName, readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
  const { isSuppliedPackageProvenance, sameSourceHost } = await import("@cinatra-ai/extension-types");
  const { satisfiesVersionRange } = await import("@cinatra-ai/registries");
  const live = (row: InstalledExtension) => row.status === "active" || row.status === "locked";
  const provenance = context.provenance;
  const rows = await readInstalledExtensionsByPackageName(input.packageName);
  const rootMatches = rows.filter((row) => {
    if (!live(row) || row.kind !== "agent" || row.organizationId !== context.rootAnchor.organizationId ||
        row.ownerLevel !== context.rootAnchor.ownerLevel || row.ownerId !== context.rootAnchor.ownerId ||
        !isSuppliedPackageProvenance(row.source) || row.source.type !== provenance.type ||
        row.source.contentDigest !== provenance.contentDigest) return false;
    return row.source.type === "local" && provenance.type === "local"
      ? row.source.path === provenance.path
      : row.source.type === "git" && provenance.type === "git" &&
        sameSourceHost(row.source.host, provenance.host) && row.source.repo === provenance.repo && row.source.ref === provenance.ref && row.source.resolvedSha === provenance.resolvedSha;
  });
  if (rootMatches.length !== 1) return async () => null;
  const root = rootMatches[0];
  const rootManifest = await readInstalledClaimManifest(root);
  const cinatra = (input.manifest as { cinatra?: { dependencies?: unknown; produces?: unknown } })?.cinatra;
  const recordedCinatra = rootManifest?.cinatra as typeof cinatra;
  if (!rootManifest || rootManifest.version !== input.packageVersion ||
      JSON.stringify(recordedCinatra?.dependencies) !== JSON.stringify(cinatra?.dependencies) ||
      JSON.stringify(recordedCinatra?.produces) !== JSON.stringify(cinatra?.produces)) return async () => null;
  const satisfies = (version: string, constraint: unknown) => {
    const q = artifactDepVersionQuery(constraint);
    return "exact" in q ? version === q.exact : "range" in q ? satisfiesVersionRange(version, q.range) : false;
  };
  return async (name, constraint) => {
    try {
      const declarations = Array.isArray(cinatra?.dependencies)
        ? (cinatra.dependencies as ExtensionDependency[]).filter((edge) =>
          edge.packageName === name && edge.kind === "artifact" && edge.requirement === "required" &&
          edge.edgeType !== "peer" && JSON.stringify(edge.versionConstraint) === JSON.stringify(constraint)) : [];
      if (declarations.length !== 1) return null;
      const declaration = declarations[0];
      const persisted = (root.dependencyEdges ?? []).filter((edge) =>
        edge.packageName === name && edge.kind === declaration.kind && edge.requirement === declaration.requirement &&
        edge.edgeType === declaration.edgeType && edge.role === declaration.role &&
        JSON.stringify(edge.versionConstraint) === JSON.stringify(constraint));
      if (persisted.length > 1) return null;
      let selected: InstalledExtension | null = null;
      if (persisted[0]?.resolvedInstallId) {
        // A named target is authoritative even when now invalid: no fallback.
        selected = await readInstalledExtensionById(persisted[0].resolvedInstallId);
      } else {
        const candidates = (await readInstalledExtensionsByPackageName(name)).filter((row) =>
          live(row) && (row.organizationId === root.organizationId || row.organizationId === null));
        // Scope precedes trust/version checks. An own-org row that cannot
        // satisfy the edge refuses; it never borrows a platform row's claims.
        const own = root.organizationId === null ? [] : candidates.filter((row) => row.organizationId === root.organizationId);
        const inScope = own.length ? own : candidates.filter((row) => row.organizationId === null);
        inScope.sort((a, b) =>
          Number(b.version === "0.0.0" || satisfies(b.version ?? "", constraint)) - Number(a.version === "0.0.0" || satisfies(a.version ?? "", constraint)) ||
          Number(b.isDefault !== false) - Number(a.isDefault !== false) || a.id.localeCompare(b.id));
        selected = inScope[0] ?? null;
      }
      if (!selected || !live(selected) || selected.packageName !== name || selected.kind !== "artifact" ||
          (selected.organizationId !== root.organizationId && selected.organizationId !== null)) return null;
      const manifest = await readInstalledClaimManifest(selected);
      return manifest && satisfies(manifest.version as string, constraint) ? manifest : null;
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// agent_source_compile DB write-back
// ---------------------------------------------------------------------------
// Lives HERE, beside the install-path seed builder, and NOT on any route-side
// module: it is a compile/install-side concern and the route graph must not
// grow a module for it (cinatra#3208 route-graph ratchet). After a recompile
// has rewritten cinatra/oas.json on disk, re-project the compiled result onto the
// agent_templates row so subsequent runs read the current source WITHOUT
// recompiling. The version-pairing rule the block encodes is documented once,
// below.

/**
 * Sync packageVersion + compiled approvalPolicy + inputSchema + outputSchema
 * + prompt (as taskSpec) to the DB template so subsequent runs reflect the
 * current on-disk OAS Flow.
 *
 * VERSION-PAIRED COLUMNS. `hasArtifactBindings` (cinatra#2498) and
 * `artifactBindings` (cinatra#3208) are re-projected on every recompile — a
 * source edit that adds, removes or moves a binding must move both, or the
 * run-completion materializer resolves against a declaration the run did not
 * execute. Both ride THIS SAME update as `packageVersion`: two separate writes
 * left a window where a run reading mid-write saw the NEW package_version
 * paired with the OLD flag (or vice versa), defeating the version-pin guard
 * that trusts them exactly when read alongside their OWN package_version. One
 * UPDATE statement moves all three atomically.
 *
 * PAIRED, NEVER INDEPENDENT. Unlike every install path, `packageVersion` here
 * is OPTIONAL — a dev iterating on local source can recompile without bumping
 * the version string at all. `undefined` means "leave the column unchanged"
 * (the store patch convention), so an unpaired write would silently re-point
 * the two columns at whatever package_version the row ALREADY had, and a run
 * pinned to that untouched version would trust values never computed FOR it.
 * So with no version to confirm against, ALL THREE are omitted and the columns
 * keep exactly what the last version-paired write set.
 *
 * LIFECYCLE (cinatra#4264 A1b). `siblingLifecycle` is the compile's OWN
 * sibling read (`reportSiblingLifecycle`), so the column follows the manifest
 * the regenerate check read: a readable manifest with a block re-projects it
 * (`write`), a readable manifest without one clears it (`clear`), and no
 * readable manifest leaves it as it is (`none`; the compile has already checked
 * any stored regenerate list against the new flow, as `retainedRegenerate`). A
 * caller that passes no reading writes no lifecycle column, as before.
 *
 * Best-effort by contract for a caller that passes no reading: a DB failure
 * here is warned and swallowed, never surfaced as a compile error. A caller
 * that passes a reading gets the failure as a rejection (review 1): the MCP
 * recompile runs this sync BEFORE it writes the source file and refuses on it,
 * so a stale lifecycle column is never reported as a successful recompile.
 */
export async function syncCompiledTemplateToDb(
  agentPackageName: string,
  agentPackageVersion: string | null | undefined,
  compiled: CompiledAgentOas,
  siblingLifecycle?: SiblingLifecycleReading,
): Promise<void> {
  const lifecycleConfig =
    siblingLifecycle?.readable === true
      ? serializeLifecycleConfig(normalizeLifecycle(siblingLifecycle.lifecycle))
      : undefined;
  try {
    const template = await readAgentTemplateByPackageName(agentPackageName);
    if (!template) return;
    await updateAgentTemplate(template.id, {
      approvalPolicy: compiled.approvalPolicy as Parameters<typeof updateAgentTemplate>[1]["approvalPolicy"],
      inputSchema: compiled.inputSchema as Parameters<typeof updateAgentTemplate>[1]["inputSchema"],
      outputSchema: (compiled.outputSchema ?? undefined) as Parameters<typeof updateAgentTemplate>[1]["outputSchema"] | undefined,
      taskSpec: compiled.prompt ?? undefined,
      hitlScreens: compiled.hitlScreens,
      type: compiled.type,
      // Persist triggerMode + gatedSteps so the runtime gate and Trigger tab UI
      // can read them directly from agent_templates without recompiling.
      triggerMode: compiled.triggerMode,
      gatedSteps: compiled.gatedSteps,
      // cinatra#4150: written on every recompile like gatedSteps, NOT
      // version-paired: the runtime loads the current on-disk flow, so the
      // column follows the source it compiled.
      publishingSteps: compiled.publishingSteps,
      publishRows: compiled.publishRows,
      packageVersion: agentPackageVersion ?? undefined,
      hasArtifactBindings: agentPackageVersion ? compiled.hasArtifactBindings : undefined,
      artifactBindings: agentPackageVersion
        ? compiled.artifactBindings
          ? serializeArtifactBindingDeclaration(compiled.artifactBindings)
          : null
        : undefined,
      ...(lifecycleConfig !== undefined ? { lifecycleConfig } : {}),
    });
  } catch (versionSyncErr) {
    console.warn(`[agent_source_compile] DB sync failed:`, versionSyncErr);
    // cinatra#4264 A1b (review 1): a caller that passed a reading asked for
    // the lifecycle column, which carries the regenerate guarantee, so the
    // failure is its to refuse on, never a silent success over a stale row.
    if (siblingLifecycle !== undefined) throw versionSyncErr;
  }
}

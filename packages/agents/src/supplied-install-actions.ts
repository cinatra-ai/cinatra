// ---------------------------------------------------------------------------
// supplied-install-actions.ts — the Upload screen's SERVER boundary
// (cinatra#3204 leg 3, criteria 9-15, 17-22).
//
// Both tabs submit here, and everything that decides anything happens on this
// side of the wire. The File tab sends its ZIP to the route
// /api/extensions/upload (cinatra#7230); the other calls are the server actions
// of supplied-install-server-actions.ts. This module is not itself a module of
// server actions, so nothing here is reachable from a browser except through
// those two:
//
//   - the archive is RE-READ from the bytes (the browser's parse is a preview,
//     never evidence): the kind, the identity and the digest are resolved again —
//     and since cinatra#3204's fix leg BOTH tabs re-read through the same reader,
//     because the repository tab downloads the public archive the link names and
//     hands those bytes to the file road's own intake;
//   - the chosen scope is VALIDATED and AUTHORIZED server-side through the same
//     `assertCanInstallAtTarget` the store road uses — a target the actor lacks
//     authority for is refused even when the client sends it;
//   - an ABSENT scope is refused fail-closed for every one of the four kinds
//     (the supplied road's recorded decision — see
//     @cinatra-ai/extensions/supplied-install-access);
//   - the chosen target becomes the canonical row ANCHOR through
//     `resolveInstallAccessTargetContract`, and the AUDIENCE half is persisted
//     through `setExtensionInstallAccess`, FAIL-CLOSED: a failed access write
//     rolls a FRESH install back rather than leaving the package at the broader
//     default. This replaces the old non-fatal upload-time policy write. The
//     ORGANIZATION target reads the audience for the resolved access KIND
//     (cinatra#3785), because the contract's fall-back for an agent or a skill
//     is owner-only and no organization surface admits that;
//
// The install itself is `extensionRegistry.install` — the same dispatcher the
// store road calls. There is no second installer on this road.
// ---------------------------------------------------------------------------

import "server-only";

import { requireAdminSession } from "@/lib/auth-session";
import { agentInstallPlace } from "./auth-policy-types";
import {
  accessTargetToInstallPolicyForKind,
  InstallAccessTargetSchema,
  resolveInstallAccessTargetContract,
  type InstallAccessTarget,
} from "@cinatra-ai/extensions/install-access-target";
import {
  assertSuppliedInstallAccessTarget,
  resolveSuppliedInstallAccessResource,
} from "@cinatra-ai/extensions/supplied-install-access";
import type {
  SuppliedReplacement,
  SuppliedReplacementQuestion,
} from "./supplied-install-replacement";
import type { SuppliedPackageKind } from "@cinatra-ai/extension-types";
import type { NotInstalledDependencies } from "@cinatra-ai/extensions/manifest-dependencies";
import type { InstallCheckAnswer, InstallChecks, PackageCheck } from "@cinatra-ai/extensions/install-check-answer";
import { adminFacingSuppliedInstallRefusal } from "./supplied-install-refusal-copy";
import type { ReloadResult } from "./wayflow-reload-client";
import { runtimeMountFailureReason } from "./wayflow-preflight";

// ---------------------------------------------------------------------------
// Result shapes. Deliberately serializable and message-only: a thrown message is
// masked in production, so a refusal the operator must act on travels as data.
// ---------------------------------------------------------------------------

export type SuppliedInstallObservable = {
  /** What to look at to see that this kind actually landed (criterion 21). */
  label: string;
  href: string;
};

/**
 * The Anthropic upload-consent confirmation for a SKILL package (cinatra#2092),
 * carried on the preview so the screen shows the closure and the data-egress
 * advisory BEFORE anything is installed.
 *
 * THE ISSUE'S RECORDED DECISION, honoured here: "the upload-consent contract the
 * repository road already honours applies unchanged on both roads: consent is an
 * explicit act, never inferred from supplying a package." This leg replaces
 * `installGitHubSkillExtension` as the repository road's install call, so the
 * contract is honoured at THIS boundary or it is honoured nowhere.
 *
 * `consentApplies: false` means the workspace opt-in is OFF — nothing can egress,
 * so the screen says that instead of asking a question with no consequence.
 */
export type SuppliedUploadConsentPrompt = {
  headline: string;
  advisory: string;
  closureLines: string[];
  closureDigest: string;
  consentApplies: boolean;
};

/** The RECORDED outcome of that contract, always reported, never silent. */
export type SuppliedUploadConsentOutcome = {
  granted: boolean;
  reason: string;
  outcome: string;
};

export type SuppliedPackagePreview = {
  kind: SuppliedPackageKind;
  packageName: string;
  version: string;
  contentDigest: string;
  /** Repository road only: the immutable commit the ref was pinned to. */
  resolvedSha?: string;
  repo?: string;
  ref?: string;
  /** Repository road only: the public archive the bytes were downloaded from. */
  archiveUrl?: string;
  /** Skill packages only — the upload-consent confirmation to show first. */
  consentPrompt?: SuppliedUploadConsentPrompt;
};

export type SuppliedInstallResult =
  | NotInstalledDependencies & InstallChecks & {
      ok: true;
      kind: SuppliedPackageKind;
      packageName: string;
      version: string;
      observable: SuppliedInstallObservable;
      /** The version this install replaced in place (cinatra#5567). */
      replacedVersion?: string;
      /** Skill installs only: what the upload-consent contract decided. */
      uploadConsent?: SuppliedUploadConsentOutcome;
      /** Non-fatal notices, which the screen shows; the install itself succeeded. What the
       *  extension check found is not among them: no screen shows it yet (cinatra#7014). */
      warnings?: string[];
    }
  | {
      ok: false;
      error: string;
      stage?: "access" | "access-partial" | "requires-rebuild";
    }
  | {
      /** Another version is installed: nothing was written, the screen asks. */
      ok: false;
      error: string;
      stage: "replace";
      question: SuppliedReplacementQuestion;
    };

export type SuppliedPreviewResult =
  | { ok: true; preview: SuppliedPackagePreview }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Per-kind observable (criterion 21)
// ---------------------------------------------------------------------------

const KIND_OBSERVABLE: Record<SuppliedPackageKind, SuppliedInstallObservable> = {
  agent: { label: "See it in the agents list", href: "/agents" },
  skill: { label: "See it in the skills catalog", href: "/skills" },
  artifact: { label: "See it in installed extensions", href: "/configuration/extensions/installations" },
  connector: { label: "Open its configuration", href: "/connectors" },
};

/** Where an install of ANY kind is listed as an install — the surface the
 *  artifact kind already names, and the truthful fallback for an agent the run
 *  picker does not carry. */
const INSTALLED_EXTENSIONS_OBSERVABLE: SuppliedInstallObservable = {
  label: "See it in installed extensions",
  href: "/configuration/extensions/installations",
};

/**
 * The AGENT kind's observable, resolved from the installed template rather than
 * asserted (cinatra#3204 criterion 21).
 *
 * `/agents` is the run picker: it lists the installed templates that carry a
 * human-in-the-loop signal of their own, plus their sub-agents and external A2A
 * agents (`selectHitlRunVisibleTemplates`). An installed agent without such a
 * signal is absent from it — through THIS road and through the store road
 * alike, because the filter reads the template, not the road it arrived on. So
 * pointing every agent install at `/agents` promises a listing that cannot
 * carry it, which is exactly what the proof round measured: the toast named the
 * agents list, the search there reported no match, and the install was fine.
 *
 * Resolved through the LISTING'S OWN reader and the LISTING'S OWN predicate —
 * never a second rule that could drift from the page — so the answer is the
 * page's answer. An agent the picker carries keeps the agents list; any other
 * agent is pointed at the installed-extensions listing, where every kind's
 * install is visible. A read failure degrades to that same listing: it is true
 * for every install, so it can never become the false half of this choice.
 */
async function resolveAgentObservable(packageName: string): Promise<SuppliedInstallObservable> {
  try {
    const { readInstalledAgentTemplates } = await import("./store");
    const { selectHitlRunVisibleTemplates } = await import("./hitl-run-filter");
    const installed = await readInstalledAgentTemplates();
    const visible = selectHitlRunVisibleTemplates(installed);
    if (visible.some((t) => t.packageName === packageName)) return KIND_OBSERVABLE.agent;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      "[supplied-install-actions] could not read the agents listing for the install observable:",
      err instanceof Error ? err.message : err,
    );
  }
  return INSTALLED_EXTENSIONS_OBSERVABLE;
}

/**
 * The SKILL kind's observable, narrowed to the package (cinatra#3204
 * criterion 21).
 *
 * The criterion names this observable in its own words: the skill is "queryable
 * in the catalog by package name". The unfiltered catalog is not that: it is a
 * paged table of every installed skill, so on any instance carrying more skills
 * than one page the freshly installed one is present but NOT on the surface the
 * operator lands on — the proof round measured exactly that, the row in the
 * document and hidden behind the pager. Naming the catalog QUERY as the
 * destination makes the promise true on the first screen, and it is the very
 * link the catalog renders beside each row (`/skills?q=<package name>`), so the
 * operator arrives where the product itself would have sent them.
 *
 * The name is percent-encoded: a scoped package carries `@` and `/`, and an
 * unencoded `/` would turn the query into a second path segment.
 */
function resolveSkillObservable(packageName: string): SuppliedInstallObservable {
  return {
    ...KIND_OBSERVABLE.skill,
    href: `${KIND_OBSERVABLE.skill.href}?q=${encodeURIComponent(packageName)}`,
  };
}

/**
 * The CONNECTOR kind's observable, resolved to the connector's OWN configuration
 * surface (cinatra#3204 criterion 21).
 *
 * The kind's observable used to name `/configuration/connectors`, an address
 * this product does not serve — so a completed connector install handed the
 * admin to a 404, which is what the proof round measured. A connector's
 * configuration surface is its dispatch route, and a supplied connector never
 * has a build-time catalog descriptor, so it resolves through that route's
 * RUNTIME-ONLY branch: the branch reads the package name back as
 * `@<vendor>/<slug>` and serves the `setup` subroute for it. This resolver
 * writes the address that branch resolves, and nothing else.
 *
 * A package name that is not a scoped `@vendor/slug` cannot address that route
 * at all, so it keeps the connectors listing — a page that exists and does carry
 * the install — rather than a fabricated deep link.
 */
function resolveConnectorObservable(packageName: string): SuppliedInstallObservable {
  const scoped = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!scoped) return KIND_OBSERVABLE.connector;
  const [, vendor, slug] = scoped;
  return {
    ...KIND_OBSERVABLE.connector,
    href: `/connectors/${encodeURIComponent(vendor as string)}/${encodeURIComponent(
      slug as string,
    )}/setup`,
  };
}

/** The observable a completed install points the operator at, per kind. */
async function resolveInstallObservable(
  kind: SuppliedPackageKind,
  packageName: string,
): Promise<SuppliedInstallObservable> {
  if (kind === "agent") return resolveAgentObservable(packageName);
  if (kind === "skill") return resolveSkillObservable(packageName);
  if (kind === "connector") return resolveConnectorObservable(packageName);
  return KIND_OBSERVABLE[kind];
}

// ---------------------------------------------------------------------------
// Scope: validate, authorize, resolve the contract. Runs BEFORE any mutation.
// ---------------------------------------------------------------------------

type ResolvedScope = {
  target: InstallAccessTarget;
  orgId: string;
  rowOwnership: ReturnType<typeof resolveInstallAccessTargetContract>["rowOwnership"];
  policy: ReturnType<typeof resolveInstallAccessTargetContract>["policy"];
};

async function resolveScope(
  session: Awaited<ReturnType<typeof requireAdminSession>>,
  requested: { level: string; id: string } | undefined,
): Promise<ResolvedScope> {
  const orgId = session.session?.activeOrganizationId ?? null;
  if (!orgId) {
    throw new Error(
      "Installing needs an active organization. Switch to one of your organizations, then install this package.",
    );
  }
  if (!requested) {
    throw new Error(
      "Choose who can access this extension before installing — the install scope is required.",
    );
  }
  let target = InstallAccessTargetSchema.parse(requested);
  // The workspace audience is the authenticated tenant itself: re-derive its id
  // and DISCARD any client-supplied one, exactly as the store action does.
  if (target.level === "workspace" || target.level === "admin") {
    target = { level: target.level, id: orgId };
  }
  const { buildCanDoOptsFromSession } = await import("@/lib/auth-session");
  const { readActorRolesForInstall, assertTargetBelongsToActiveOrg, assertCanInstallAtTarget } =
    await import("./install-target-authz");
  const { orgRole } = await buildCanDoOptsFromSession(session);
  const roleBag = readActorRolesForInstall(session, orgId, orgRole);
  const tenantCheck = await assertTargetBelongsToActiveOrg(roleBag, target, orgId);
  await assertCanInstallAtTarget(roleBag, target, tenantCheck.projectOwnership);

  const { rowOwnership, policy } = resolveInstallAccessTargetContract(target, orgId);
  return { target, orgId, rowOwnership, policy };
}

// ---------------------------------------------------------------------------
// The shared install + fail-closed access write
// ---------------------------------------------------------------------------

async function resolveAccessResourceId(input: {
  kind: SuppliedPackageKind;
  packageName: string;
  identity: {
    organizationId: string | null;
    ownerLevel: string;
    ownerId: string | null;
    packageName: string;
  };
  provenanceType: "local" | "git";
}): Promise<{ accessKind: "agent_template" | "skill_package" | "connector" | "artifact"; resourceId: string }> {
  const resource = resolveSuppliedInstallAccessResource(input.kind);
  if (resource.carrier === "canonical-row") {
    const { readInstalledExtensionByIdentity } = await import(
      "@cinatra-ai/extensions/canonical-store"
    );
    const row = await readInstalledExtensionByIdentity(input.identity as never);
    if (!row) {
      throw new Error("canonical install row not found after a successful install");
    }
    return { accessKind: resource.accessKind, resourceId: row.id };
  }
  if (input.kind === "agent") {
    const { readAgentTemplateByPackageName } = await import("./store");
    const template = await readAgentTemplateByPackageName(input.packageName);
    if (!template) {
      throw new Error("agent template row not found after a successful install");
    }
    return { accessKind: "agent_template", resourceId: template.id };
  }
  const { resolveSkillPackageSource } = await import(
    "@cinatra-ai/skills/skill-package-source"
  );
  const resolved = resolveSkillPackageSource({
    registryUrl: "",
    packageName: input.packageName,
    provenance: { type: input.provenanceType },
  } as never);
  return { accessKind: "skill_package", resourceId: resolved.packageId };
}

type Candidate = {
  kind: SuppliedPackageKind;
  packageName: string;
  version: string;
  provenance: { type: "local" | "git" } & Record<string, unknown>;
  anthropicUploadConsent?: {
    granted?: unknown;
    confirmedClosureDigest?: unknown;
  };
  /**
   * The package's own manifest text, as the archive intake read it — where its
   * declared pack dependencies are read from (cinatra#3204 criterion 24). A
   * candidate without it takes the road exactly as before.
   */
  packageJson?: string;
};

// ---------------------------------------------------------------------------
// THE UPLOAD-CONSENT CONTRACT (cinatra#2092), on BOTH supplied roads.
//
// Nothing about the policy is re-implemented here: the decision, the digest
// check and the grant writes all belong to `@/lib/anthropic-skill-config-service`
// and are called, not copied. What this road owns is the two ends of it —
// showing the closure BEFORE the install, and recording the outcome AFTER it —
// and the fail-closed default in between: no consent means the installed skill
// stays upload-ineligible, and the reason travels back to the operator.
//
// It applies to the `skill` kind alone, because the skills catalog is the only
// thing the Anthropic Skills API uploads. A connector, an artifact or an agent
// package is never asked the question, so an operator is never shown a consent
// box for a package that cannot egress.
// ---------------------------------------------------------------------------

/** The package identity the consent grant hangs off, for a skill package. */
async function suppliedSkillPackageId(
  packageName: string,
  provenanceType: "local" | "git",
): Promise<string> {
  const { resolveSkillPackageSource } = await import(
    "@cinatra-ai/skills/skill-package-source"
  );
  return resolveSkillPackageSource({
    registryUrl: "",
    packageName,
    provenance: { type: provenanceType },
  } as never).packageId;
}

/**
 * The PRE-INSTALL confirmation for a supplied skill package.
 *
 * The previewed closure is the root package ALONE, stated rather than assumed.
 * The uploaded package's declared pack dependencies are not part of this
 * upload: the road installs the missing ones from the connected registry
 * through the store's own road before the uploaded package (cinatra#3204
 * criterion 24, `installMissingPackDependencies`), so they are registry
 * installs and not this prompt's closure. The post-install recorder reads the
 * real closure from the catalog and applies the digest check.
 */
async function buildSuppliedConsentPrompt(input: {
  kind: SuppliedPackageKind;
  packageName: string;
  provenanceType: "local" | "git";
}): Promise<SuppliedUploadConsentPrompt | undefined> {
  if (input.kind !== "skill") return undefined;
  const { buildInstallConsentPrompt } = await import(
    "@/lib/anthropic-skill-config-service"
  );
  const packageId = await suppliedSkillPackageId(input.packageName, input.provenanceType);
  const prompt = buildInstallConsentPrompt({
    rootPackageName: input.packageName,
    closure: [{ packageId, packageName: input.packageName, isRoot: true }],
  });
  return {
    headline: prompt.headline,
    advisory: prompt.advisory,
    closureLines: prompt.closureLines,
    closureDigest: prompt.closureDigest,
    consentApplies: prompt.consentApplies,
  };
}

/**
 * The FILE road's consent lookup. That tab reads the archive in the browser (so
 * the operator sees what they supplied without a roundtrip), so the consent
 * confirmation — which is server state, because the workspace opt-in is — is
 * fetched here once the kind is known. The repository road gets the identical
 * object on its preview, from the same builder.
 */
export async function readSuppliedUploadConsentPromptAction(input: {
  kind: string;
  packageName: string;
  provenanceType?: "local" | "git";
}): Promise<SuppliedUploadConsentPrompt | null> {
  await requireAdminSession();
  try {
    const prompt = await buildSuppliedConsentPrompt({
      kind: input.kind as SuppliedPackageKind,
      packageName: input.packageName,
      provenanceType: input.provenanceType ?? "local",
    });
    return prompt ?? null;
  } catch {
    // A consent prompt that cannot be built is not a reason to block an install:
    // with no prompt the screen asks nothing, and an unasked install is
    // fail-closed by the recorder — the skill stays upload-ineligible.
    return null;
  }
}

const CONSENT_FAIL_CLOSED: SuppliedUploadConsentOutcome = {
  granted: false,
  reason: "consent-write-failed",
  outcome:
    "The upload consent could not be recorded, so the installed skill stays excluded from upload.",
};

type SuppliedInstallActor = {
  actorType: "human";
  source: "ui";
  userId?: string;
  orgId: string;
};

/**
 * THE UPLOADED PACKAGE'S PACK DEPENDENCIES COME FROM THE CONNECTED REGISTRY
 * (cinatra#3204 criterion 24). The maintainer's decision, in its own words:
 * "The upload road reads the package's declared pack dependencies and installs
 * the missing ones from the connected registry through the store's own road
 * before the uploaded package; when the registry has none, the upload is
 * refused with the missing names." The archive's own npm dependencies stay
 * bundled; this reads the PACK dependencies alone.
 *
 * Nothing here is a second parser, a second registry client or a second
 * installer: the edges are read by the store's own parser and filtered by the
 * store's own auto-install predicate (peer and optional edges never install),
 * the installed-row reading and the scope ladder are the planner's, the
 * registry read is the saga's own, and each missing dependency is installed by
 * the store's dependency saga as the operator, at the anchor the planner's own
 * member rule gives it — which resolves its exact version and integrity,
 * authorizes it, plans its own closure dependencies-first and compensates its
 * own batch.
 *
 * EVERY missing dependency is resolved against the registry BEFORE anything is
 * written, so one refusal names every dependency the registry does not carry.
 * A dependency installed here is an ordinary registry install: it stays
 * installed if the uploaded package's own install is refused afterwards.
 *
 * Answers a refusal to return, or the checks of what it installed to go on with the install.
 */
async function installMissingPackDependencies(
  scope: ResolvedScope,
  candidate: Candidate,
  actor: SuppliedInstallActor,
): Promise<{ ok: false; error: string } | PackageCheck[]> {
  if (typeof candidate.packageJson !== "string") return [];
  const { parseManifestDependencyEdges, versionConstraintToRange } = await import(
    "@cinatra-ai/extensions/manifest-dependencies"
  );
  const { isAutoInstallableEdge } = await import("@cinatra-ai/extensions/dependency-closure");
  // A malformed declaration refuses here in the parser's own words, before
  // anything is written.
  const declared = parseManifestDependencyEdges(JSON.parse(candidate.packageJson) as unknown, {
    packageName: candidate.packageName,
  }).edges.filter((edge) => isAutoInstallableEdge(edge));
  if (declared.length === 0) return [];

  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const { defaultOrgPlatformChain, resolveMemberRowOwnership } = await import(
    "@/lib/extension-dependency-plan"
  );
  const rows = await listInstalledExtensions({});
  const liveAt = (packageName: string, organizationId: string | null): boolean => {
    const chain = defaultOrgPlatformChain(organizationId);
    return rows.some(
      (row) =>
        row.packageName === packageName &&
        (row.status === "active" || row.status === "locked") &&
        chain.some((level) => level.matches(row)),
    );
  };
  // Each dependency's anchor is the planner's own member rule: the operator's
  // chosen anchor, except that an AGENT dependency of a workspace-anchored
  // upload stays org-anchored at the operator's active organization (a legacy
  // edge with no declared kind counts as an agent, as the planner counts it).
  const anchorFor = (kind: string | null) =>
    resolveMemberRowOwnership({
      root: scope.rowOwnership,
      isRoot: false,
      memberKind: kind,
      installerOrgId: scope.orgId,
    });
  const missing = declared
    .filter(
      (edge) =>
        !liveAt(edge.packageName, scope.rowOwnership.organizationId ?? null) &&
        !liveAt(edge.packageName, anchorFor(edge.kind ?? null).organizationId ?? null),
    )
    .sort((a, b) => (a.packageName < b.packageName ? -1 : a.packageName > b.packageName ? 1 : 0));
  if (missing.length === 0) return [];

  const { fetchRegistryExtensionSummary, installExtensionWithDependencies } = await import(
    "@/lib/extension-install-batch"
  );
  const resolved: {
    packageName: string;
    version: string;
    rowOwnership: ReturnType<typeof anchorFor>;
  }[] = [];
  const unresolvable: string[] = [];
  for (const edge of missing) {
    const constraint = versionConstraintToRange(edge.versionConstraint);
    try {
      // A git reference is never a registry coordinate.
      if (edge.versionConstraint.kind === "git-ref") {
        throw new Error(`${edge.packageName}: a git reference is not a registry version`);
      }
      const summary = await fetchRegistryExtensionSummary(edge.packageName, constraint);
      // The registry's own kind decides the anchor, as it does in the planner.
      const rowOwnership = anchorFor(summary.kind);
      if (liveAt(edge.packageName, rowOwnership.organizationId ?? null)) continue;
      resolved.push({ packageName: edge.packageName, version: summary.resolvedVersion, rowOwnership });
    } catch (err) {
      console.warn(
        "[supplied-install-actions] a declared pack dependency did not resolve from the connected registry:",
        err instanceof Error ? err.message : err,
      );
      unresolvable.push(`${edge.packageName} (${constraint})`);
    }
  }
  if (unresolvable.length > 0) {
    return {
      ok: false,
      error:
        `${candidate.packageName} needs ${unresolvable.length === 1 ? "an extension" : "extensions"} ` +
        `that ${unresolvable.length === 1 ? "is" : "are"} not installed and that the connected registry ` +
        `does not carry: ${unresolvable.join(", ")}. Nothing was installed.`,
    };
  }
  if (resolved.length === 0) return [];

  // The saga dispatches through the extension registry, so the handler set is
  // registered in THIS worker first — the same precondition the uploaded
  // package's own dispatch meets (`installSuppliedCandidate`).
  await import("@cinatra-ai/extensions/handler-bootstrap");

  // Each saga throws in its own words; the road's refusal path answers with
  // them, and the uploaded package is not installed.
  const checks: PackageCheck[] = [];
  for (const dependency of resolved) {
    const installed = await installExtensionWithDependencies({
      packageName: dependency.packageName,
      version: dependency.version,
      actor,
      rowOwnership: dependency.rowOwnership,
    });
    checks.push(...installed.checks);
  }
  return checks;
}

async function installAtScope(
  session: Awaited<ReturnType<typeof requireAdminSession>>,
  scope: ResolvedScope,
  candidate: Candidate,
  confirmed?: SuppliedReplacement,
): Promise<SuppliedInstallResult> {
  // The fail-closed precondition, for EVERY kind (criterion 13).
  assertSuppliedInstallAccessTarget(candidate.kind, scope.target);

  // ANOTHER VERSION OF IT IS INSTALLED (cinatra#5567): asked, or refused, before
  // anything is written, the dependencies included.
  const decide = async () => {
    const { decideSuppliedReplacement } = await import("./supplied-install-replacement");
    return decideSuppliedReplacement({
      ...candidate,
      contentDigest: String(candidate.provenance.contentDigest ?? ""),
      orgId: scope.orgId,
      rowOwnership: scope.rowOwnership,
      confirmed,
    });
  };
  const decision = await decide();
  if (decision.answer === "refuse") return { ok: false, error: decision.error };
  if (decision.answer === "ask") return askToReplace(candidate.packageName, decision.question);
  if (decision.answer === "replace") {
    // The installed version keeps its own scope, so the person needs the right to
    // install THERE, checked by the same rule as a chosen scope.
    scope = await resolveScope(
      session,
      decision.row.organizationId === null
        ? { level: "workspace", id: scope.orgId }
        : { level: "organization", id: decision.row.organizationId },
    );
  }

  const actor: SuppliedInstallActor = {
    actorType: "human",
    source: "ui",
    ...(session.user?.id ? { userId: session.user.id } : {}),
    orgId: scope.orgId,
  };

  const { installSuppliedCandidate } = await import("@/lib/supplied-package-install");
  const { readInstalledExtensionByIdentity } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  const { withInstallLock } = await import("./materialize-agent-package");

  const identity = {
    organizationId: scope.rowOwnership.organizationId,
    ownerLevel: scope.rowOwnership.ownerLevel,
    ownerId: scope.rowOwnership.ownerId,
    packageName: candidate.packageName,
  };

  const isSkill = candidate.kind === "skill";

  const installUnderLock = async (): Promise<SuppliedInstallResult> => {
    // Decided again now that no other install can come between, before a dependency is
    // written.
    const early = await decide();
    if (early.answer === "refuse") return { ok: false, error: early.error };
    if (early.answer === "ask") return askToReplace(candidate.packageName, early.question);

    // The package's declared pack dependencies, BEFORE anything of the package
    // itself is written (cinatra#3204 criterion 24): a dependency the registry
    // does not carry refuses the upload here, and the missing ones the registry
    // does carry are installed through the store's own road first. They share the
    // package's turn, so no other install can change one before the package has it.
    const dependencyChecks = await installMissingPackDependencies(scope, candidate, actor);
    if (!Array.isArray(dependencyChecks)) return dependencyChecks;

    // And once more: a run of the agent can start while its dependencies are installed,
    // because a run takes no turn. Replacing the agent would lose it.
    const now = await decide();
    if (now.answer === "refuse") return { ok: false, error: now.error };
    if (now.answer === "ask") return askToReplace(candidate.packageName, now.question);
    const replaced = now.answer === "replace" ? now.row : null;
    const replacedVersion = replaced ? (replaced.version ?? "0.0.0") : undefined;

    // Snapshot BEFORE the install (under the lock): a re-upload over an existing
    // live row must never be uninstalled by the compensation below.
    const preRow = await readInstalledExtensionByIdentity(identity as never);
    const hadLiveRowBefore =
      preRow != null && (preRow.status === "active" || preRow.status === "locked");
    // What stood before, so an undo takes back this install and nothing else.
    const { incompleteUndoMessage, readBeforeSuppliedInstall, undoSuppliedInstall } = await import(
      "./supplied-install-undo"
    );
    const before = await readBeforeSuppliedInstall(candidate);
    // The undo acts as the person installing, with the platform role their own
    // session carries: the authority of the install it undoes, and no more.
    const undoInstall = async () => {
      const { isPlatformAdmin } = await import("@/lib/auth-session");
      return undoSuppliedInstall({
        identity,
        version: candidate.version,
        provenance: candidate.provenance,
        actor: {
          ...actor,
          ...(isPlatformAdmin(session) ? { platformRole: "platform_admin" as const } : {}),
        },
        before,
      });
    };

    // The catalog as it stands BEFORE this install, so the consent closure below
    // is what THIS install added and not the whole catalog. Taken under the same
    // lock as the install itself, or a concurrent install's rows would be
    // consented to by this operator's tick.
    let catalogBefore: Set<string> | null = null;
    if (isSkill) {
      const { snapshotSkillPackageIds } = await import(
        "@/lib/anthropic-skill-config-service"
      );
      catalogBefore = snapshotSkillPackageIds();
    }

    let check: InstallCheckAnswer;
    try {
      check = await installSuppliedCandidate({
        candidate: candidate as never,
        actor,
        rowOwnership: scope.rowOwnership,
        ...(replaced ? { replaceInstalledRowId: replaced.id } : {}),
      });
    } catch (installErr) {
      // The TYPED requires-rebuild state, surfaced as a state rather than as a
      // wall of prose (the MCP layer already does exactly this). A connector
      // that ships a bundled React setup page is not a broken package and the
      // operator has not done anything wrong — there is simply no runtime road
      // for it, and saying so by name is the whole difference between an error
      // and an answer.
      if (isRequiresRebuild(installErr)) {
        return {
          ok: false,
          stage: "requires-rebuild",
          error:
            `${candidate.packageName} ships a bundled React setup page, so it cannot be ` +
            `installed at runtime — it becomes available after a base-image rebuild that ` +
            `includes it. A schema-config connector installs here with no rebuild. Nothing ` +
            `was installed.`,
        };
      }
      if (replaced) {
        const { error } = failure(installErr);
        const row = await readInstalledExtensionByIdentity(identity as never).catch(() => null);
        const digestOf = (r: typeof row) =>
          (r?.source as { contentDigest?: string } | undefined)?.contentDigest;
        const kept =
          row?.id === replaced.id &&
          row.status === replaced.status &&
          row.version === replaced.version &&
          digestOf(row) === digestOf(replaced);
        return {
          ok: false,
          error: kept
            ? `${candidate.packageName} ${candidate.version} could not be installed, so version ${replacedVersion} stays installed. ${withoutServerPaths(error)}`
            : `${candidate.packageName} ${candidate.version} could not be installed, and version ${replacedVersion} could not be put back completely. Check it in installed extensions. ${withoutServerPaths(error)}`,
        };
      }
      // Everything else travels in the words of whatever refused it: the trust
      // gate, the validator, the containment policy. A summary here would
      // replace the one sentence the operator has to act on.
      throw installErr;
    }

    // THE AGENT KIND'S TEMPLATE, WHICH NOTHING ON THIS ROAD REGISTERED
    // (cinatra#3534). The dispatcher installs the PACKAGE; for an agent pack it
    // does not register the agent TEMPLATE, so a pack supplied here landed as a
    // live row with no runnable agent behind it — its Run wizard answered 404
    // and the run screen's search found no agent — while the very same pack
    // loaded by the development fleet sync was runnable. The access read below
    // was this road's only response to the missing row, and it can only throw.
    //
    // The registration is the fleet sync's OWN entry point called over the pack
    // the dispatcher has just FINALIZED in the extension package store, never a
    // copy of its body: the template import and the package-identity write both
    // happen inside that function, with its own options. The store dir holds the
    // pack itself (`package.json` at its top), so `cinatra/oas.json` under it is
    // the canonical layout that loader reads and the sibling manifest it resolves
    // one directory up is the pack's own.
    //
    // Entered ONLY when there is no template row, so nothing is anchored twice:
    // the loader's canonical-record seam refuses to write while a live platform
    // row is present, and this install's canonical row IS live by the time it
    // runs.
    if (candidate.kind === "agent") {
      // The whole registration step sits inside ONE compensated boundary: the
      // template read is part of it, because a read that rejects after the
      // dispatcher has already installed would otherwise escape this function
      // and leave a fresh install standing with neither an agent behind it nor
      // a rollback (convergence finding, cinatra#3534).
      let refusal: string | null = null;
      let refusalDetail: string | null = null;
      try {
        const { readAgentTemplateByPackageName } = await import("./store");
        const registered = await readAgentTemplateByPackageName(candidate.packageName);
        if (!registered) {
          const { resolveFinalizedStorePayload } = await import(
            "@/lib/extension-store-payload"
          );
          const finalized = await resolveFinalizedStorePayload({
            packageName: candidate.packageName,
            expectedKind: "agent",
            orgId: identity.organizationId,
          });
          if (!finalized) {
            throw new Error(
              `${candidate.packageName} installed, but the finalized package bytes for it could not be found, so its agent could not be registered.`,
            );
          }
          const { join } = await import("node:path");
          const { ensureAgentPackageFromGitFile } = await import("./ensure-agent-package");
          const outcome = await ensureAgentPackageFromGitFile({
            oasSourcePath: join(finalized.storeDir, "cinatra", "oas.json"),
          });
          // THE LOADER REFUSES WITHOUT THROWING. Its skip contract answers
          // `{ templateId: "", skipped: true }` for a pack it will not register
          // — an unreadable sibling manifest, no package name, a reserved slug.
          // Reading only the exception would let that refusal fall through to
          // the access read below, which can only report a missing row as an
          // ACCESS failure: the operator would be told the scope could not be
          // saved when the truth is that the pack declares no agent this
          // application can register (convergence finding, cinatra#3534).
          if (!outcome.templateId) {
            throw new Error(
              `${candidate.packageName} installed, but it declares no agent this application can register, so there is nothing to run. The server log carries the reason.`,
            );
          }
        }
      } catch (registerErr) {
        // The refusal travels in the words of whatever refused it — the same
        // rule the install failure above follows — but the operator's answer
        // never carries a server filesystem path: the loader reads the pack by
        // absolute path, so its own failures quote one.
        refusalDetail = registerErr instanceof Error ? registerErr.message : String(registerErr);
        refusal = withoutServerPaths(refusalDetail);
      }
      if (refusal) {
        // eslint-disable-next-line no-console
        console.warn(
          "[supplied-install-actions] agent template registration failed:",
          refusalDetail,
        );
        // A row that was already live before this install is never rolled
        // back — this road's existing rule, unchanged. The flow runtime is not
        // asked to reload: there is no registered agent to serve, so it keeps
        // what it has until a later install succeeds.
        if (hadLiveRowBefore) {
          return {
            ok: false,
            error: `${refusal} A version of it was already installed, so nothing was uninstalled — check it on the installed-extensions list before retrying.`,
          };
        }
        const undo = await undoInstall();
        return {
          ok: false,
          error:
            undo === "undone"
              ? `${refusal} The install was rolled back, so nothing was left installed.`
              : `${refusal} ${incompleteUndoMessage(undo)}`,
        };
      }
    }

    // A replaced version keeps the access it had; the scope on the screen is the
    // question of a first install.
    if (!replaced) try {
      const { accessKind, resourceId } = await resolveAccessResourceId({
        kind: candidate.kind,
        packageName: candidate.packageName,
        identity,
        provenanceType: candidate.provenance.type,
      });
      // The audience, now that the KIND is resolved (cinatra#3785). The
      // contract's kind-less mapping leaves the organization target undefined so
      // the kind's install default applies; for `agent_template` and
      // `skill_package` that default is owner-only, which an organization
      // surface never admits, so the organization target of an owner-default
      // kind gets its explicit `org:<id>` audience here. Every other level
      // already carried an explicit policy, and every other kind still defers:
      // `accessTargetToInstallPolicyForKind` returns undefined for them, so a
      // connector keeps its declaration-derived default and an artifact keeps
      // its workspace one. The fail-closed rule is untouched: an undefined
      // policy still means "the contract decides", never "install unscoped".
      const policy =
        scope.policy ?? accessTargetToInstallPolicyForKind(scope.target, accessKind);
      const { setExtensionInstallAccess } = await import(
        "@cinatra-ai/extensions/install-access-contract"
      );
      await setExtensionInstallAccess({
        kind: accessKind,
        resourceId,
        ...(policy ? { policy } : {}),
        ...(accessKind === "agent_template" ? { installedFor: agentInstallPlace(scope.target) } : {}),
        installedByUserId: session.user?.id ?? null,
      });
    } catch (accessErr) {
      // eslint-disable-next-line no-console
      console.warn(
        "[supplied-install-actions] install-time access write failed:",
        accessErr instanceof Error ? accessErr.message : accessErr,
      );
      // Over a live row the installed version stays, with its previous access, and
      // the flow runtime is not asked to reload: it keeps serving what it has.
      if (hadLiveRowBefore) {
        return {
          ok: false,
          error:
            "The package installed, but the access scope could not be saved. The previous access still applies — set it on the extension's permissions page.",
          stage: "access-partial",
        };
      }
      const undo = await undoInstall();
      return {
        ok: false,
        error:
          undo === "undone"
            ? "The access scope could not be saved, so the install was rolled back. Nothing was left installed at a broader scope than you chose."
            : `The access scope could not be saved. ${incompleteUndoMessage(undo)}`,
        stage: undo === "undone" || undo === "undone-shared" ? "access" : "access-partial",
      };
    }

    // The upload-consent contract, AFTER the install and NEVER rolling it back:
    // a fail-closed decision leaves the skill upload-ineligible, which is a
    // complete and correct install — it is only the upload that does not happen.
    const warnings: string[] = [];
    let uploadConsent: SuppliedUploadConsentOutcome | undefined;
    if (isSkill && catalogBefore) {
      try {
        const { resolveInstalledClosure, recordSkillInstallConsent } = await import(
          "@/lib/anthropic-skill-config-service"
        );
        const rootPackageId = await suppliedSkillPackageId(
          candidate.packageName,
          candidate.provenance.type,
        );
        const closure = resolveInstalledClosure({ before: catalogBefore, rootPackageId });
        const recorded = recordSkillInstallConsent({
          consent: candidate.anthropicUploadConsent ?? null,
          closure,
          grantedBy: session.user?.id ?? null,
          // The screen is the only caller, and it shows the closure and the
          // advisory before the tick — so the digest check is mandatory.
          interactive: candidate.anthropicUploadConsent != null,
        });
        uploadConsent = {
          granted: recorded.grant,
          reason: recorded.reason,
          outcome: recorded.outcome,
        };
      } catch (consentErr) {
        // eslint-disable-next-line no-console
        console.warn(
          "[supplied-install-actions] upload-consent recording failed (the skill stays upload-ineligible):",
          consentErr instanceof Error ? consentErr.message : consentErr,
        );
        uploadConsent = CONSENT_FAIL_CLOSED;
        warnings.push(
          "Could not record the upload consent — the installed skill stays excluded from upload.",
        );
      }
    }

    const { installChecks } = await import("@cinatra-ai/extensions/install-check-answer");
    const { readNotInstalledDependencies } = await import("@cinatra-ai/extensions/manifest-dependencies");
    return {
      ok: true,
      kind: candidate.kind,
      packageName: candidate.packageName,
      version: candidate.version,
      observable: await resolveInstallObservable(candidate.kind, candidate.packageName),
      ...(replacedVersion ? { replacedVersion } : {}),
      ...(uploadConsent ? { uploadConsent } : {}),
      ...installChecks(candidate.packageName, [...dependencyChecks, { packageName: candidate.packageName, check }]),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(await readNotInstalledDependencies(
        candidate.packageName,
        () => JSON.parse(candidate.packageJson ?? "null") as unknown,
        scope.rowOwnership,
      )),
    };
  };

  return withInstallLock(candidate.packageName, async (): Promise<SuppliedInstallResult> => {
    const result = await installUnderLock();
    // THE RUNTIME RELOAD THIS ROAD NEVER ASKED FOR (cinatra#5461). The
    // dispatcher writes the agent's files into the flow runtime's mount, but the
    // agent handler installs a supplied package root-only and leaves the reload
    // to the batch saga, which this road does not run. So the reload is asked
    // for here, once, for an agent install that FULLY succeeded (the package is
    // installed and its access is written), a fresh install or an update alike.
    // Agent kind only, as the batch saga reloads only when an agent was
    // installed. Every partial outcome (a refused template registration, a
    // failed access write, a rollback) is unchanged here and asks for no
    // reload; loading in those outcomes is tracked in a follow-up issue.
    //
    // INSIDE THE LOCK, ON PURPOSE. The reload makes the runtime rescan EVERY
    // agent folder in its mount, not only this one. `withInstallLock` takes the
    // global extension-lifecycle lock first (materialize-agent-package.ts,
    // `withGlobalExtensionLifecycleLock`), which serializes every install,
    // update and uninstall across all packages; while it is held, no other
    // upload can have written bytes it may still roll back. Released first, the
    // rescan could mount another upload's uncommitted agent. The cost: the lock
    // is held for the reload, up to the reload client's timeout
    // (wayflow-reload-client.ts: `DEFAULT_TIMEOUT_MS = 10_000`), and, when the
    // report names nothing for this agent, for the card read after it.
    if (result.ok && candidate.kind === "agent") {
      return withRuntimeReload(result, candidate.packageName);
    }
    return result;
  });
}

/**
 * Ask the flow runtime to reload and read its report for THIS agent, with the
 * agent import road's own verdict (`runtimeMountFailureReason`), and, where the
 * report names nothing for it, with the agent's own card (see
 * `notServedReason`). The verdict never depends on this install's row: a
 * re-anchored install has a new row for an agent the runtime already serves.
 * Best-effort, as on the batch saga and `agent_source_publish`: a reload that
 * is not delivered, that throws, or that reports this agent as not mounted
 * never fails the install. The server log gets the reason and the result
 * carries it as a warning. Called only for a fully successful install.
 */
async function withRuntimeReload(
  result: SuppliedInstallResult,
  packageName: string,
): Promise<SuppliedInstallResult> {
  let reload: ReloadResult;
  try {
    const { triggerWayflowReload } = await import("./wayflow-reload-client");
    reload = await triggerWayflowReload();
  } catch (reloadErr) {
    reload = {
      ok: false,
      reason: "network",
      detail: reloadErr instanceof Error ? reloadErr.message : String(reloadErr),
    };
  }
  // `wasReinstall: true` turns off only the shared verdict's rule that a fresh
  // mount must be named in `added`, which this road cannot decide from its row;
  // the card read below takes that question instead.
  const unmounted =
    runtimeMountFailureReason(reload, packageName, true) ??
    (await notServedReason(reload, packageName));
  if (!unmounted) return result;
  // eslint-disable-next-line no-console
  console.warn(
    "[supplied-install-actions] %s is installed, but the flow runtime has not loaded it: %s",
    packageName,
    unmounted,
  );
  if (!result.ok) return result;
  return {
    ...result,
    warnings: [
      ...(result.warnings ?? []),
      `The agent is installed, but the flow runtime has not loaded it (${withoutServerPaths(unmounted)}), so it may not run until the runtime reloads or restarts.`,
    ],
  };
}

/**
 * Why the runtime is not serving THIS agent when its reload report names
 * nothing for it, or null when it is. Read only after the shared verdict found
 * no failure in the report.
 */
async function notServedReason(
  reload: ReloadResult,
  packageName: string,
): Promise<string | null> {
  if (!reload.ok) return null;
  const label = packageName.startsWith("@") ? packageName.slice(1) : packageName;
  // Named as mounted by this reload: newly (`added`) or with new bytes
  // (`changed`). `failed` and `removed` were judged by the shared verdict.
  if (reload.report.added.includes(label) || reload.report.changed.includes(label)) {
    return null;
  }
  // NO DELTA FOR IT. Either the runtime already serves these exact bytes (an
  // unchanged mount is in no list), or the loader skipped the folder without a
  // word: a folder whose published marker is not valid and that was never
  // mounted is a silent skip (docker/wayflow/agent_loader.py, the reload
  // discovery). The report carries only a count of mounted agents, not their
  // labels, so the agent's own card answers instead: the runtime routes it only
  // for a mounted agent. The chat preflight reads the same card at the same
  // address, but on a 404 it reloads by itself; this read only asks, so the
  // upload sends exactly one reload. A 404 means not mounted; any other answer
  // means mounted, as the preflight reads it.
  const [{ resolveWayflowUrl }, { wayflowAgentCardUrl, WAYFLOW_PREFLIGHT_TIMEOUT_MS }] =
    await Promise.all([import("./wayflow-url"), import("./wayflow-preflight")]);
  let status: number;
  try {
    const res = await fetch(wayflowAgentCardUrl(resolveWayflowUrl(packageName)), {
      method: "GET",
      signal: AbortSignal.timeout(WAYFLOW_PREFLIGHT_TIMEOUT_MS),
    });
    status = res.status;
  } catch (probeErr) {
    return `the runtime's card for ${label} could not be read: ${
      probeErr instanceof Error ? probeErr.message : String(probeErr)
    }`;
  }
  return status === 404 ? `the runtime does not serve ${label} after the reload` : null;
}

/**
 * An operator's answer never carries a server filesystem path (convergence
 * finding, cinatra#3534). The agent loader reads a pack by absolute path, so
 * its own refusals — a missing document, an unreadable one — quote that path in
 * the message this road passes on. The full text still goes to the server log.
 */
function withoutServerPaths(message: string): string {
  return message.replace(/(?:\/[\w.@+-]+){2,}\/?/g, "a path on the server");
}

function askToReplace(
  packageName: string,
  question: SuppliedReplacementQuestion,
): SuppliedInstallResult {
  return {
    ok: false,
    stage: "replace",
    error: `${packageName} ${question.installedVersion} is installed. Confirm that ${question.uploadedVersion} replaces it.`,
    question,
  };
}

/** The typed `REQUIRES_REBUILD` state a connector handler raises. */
function isRequiresRebuild(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "REQUIRES_REBUILD"
  );
}

function failure(err: unknown): { ok: false; error: string } {
  // Every refusal travels in the words of whatever refused it — that is the
  // rule, and it is right while those words are addressed to the operator. Two
  // are not: the connector access-declaration chain composes the SDK validator's
  // file-and-issue sentence with the activator's failure token and the
  // dispatcher's placeholder-row detail, and the install road's execution
  // boundary composes the classifier's verdict with the journal, the grant and
  // the materialized bytes it did NOT write. Both are paragraphs of diagnostics,
  // and a paragraph on the toast surface is a refusal the admin cannot read.
  // Those refusals are answered in product words; the diagnostics go to the
  // server log, where whoever maintains the install chain reads every word.
  const raw = err instanceof Error ? err.message : String(err);
  const adminFacing = adminFacingSuppliedInstallRefusal(raw);
  if (adminFacing) {
    // eslint-disable-next-line no-console
    console.error(
      "[supplied-install-actions] supplied install refused — the admin was answered " +
        "in product words; the diagnostics are:",
      raw,
    );
    return { ok: false, error: adminFacing };
  }
  return { ok: false, error: err instanceof Error ? err.message : "The install failed." };
}

// ---------------------------------------------------------------------------
// THE FILE ROAD
// ---------------------------------------------------------------------------

function decodeBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

/** Read a supplied archive server-side and report what it is. Writes nothing. */
export async function previewSuppliedArchiveAction(
  zipBase64: string,
): Promise<SuppliedPreviewResult> {
  await requireAdminSession();
  try {
    const { previewSuppliedArchive } = await import("@/lib/archive-supplied-install");
    const preview = await previewSuppliedArchive(decodeBase64(zipBase64));
    const consentPrompt = await buildSuppliedConsentPrompt({
      kind: preview.kind,
      packageName: preview.packageName,
      provenanceType: "local",
    });
    return {
      ok: true,
      preview: {
        kind: preview.kind,
        packageName: preview.packageName,
        version: preview.version,
        contentDigest: preview.contentDigest,
        ...(consentPrompt ? { consentPrompt } : {}),
      },
    };
  } catch (err) {
    return failure(err);
  }
}

export async function installSuppliedArchive(input: {
  /** The packed file, as it was uploaded. */
  archive: Uint8Array;
  expectedContentDigest?: string;
  accessTarget?: { level: string; id: string };
  /** The operator's explicit upload consent, when they were asked and ticked it. */
  anthropicUploadConsent?: { granted?: unknown; confirmedClosureDigest?: unknown };
  /** The person's answer to the replace question, with what they were shown. */
  replace?: SuppliedReplacement;
}): Promise<SuppliedInstallResult> {
  const session = await requireAdminSession();
  let scope: ResolvedScope;
  try {
    scope = await resolveScope(session, input.accessTarget);
  } catch (err) {
    return failure(err);
  }
  try {
    const { prepareSuppliedArchiveSnapshot, candidateFromPreparedArchive } = await import(
      "@/lib/supplied-package-install"
    );
    const prepared = await prepareSuppliedArchiveSnapshot({
      archive: input.archive,
      ...(input.expectedContentDigest
        ? { expectedContentDigest: input.expectedContentDigest }
        : {}),
    });
    return await installAtScope(session, scope, {
      ...(candidateFromPreparedArchive(prepared) as never as Candidate),
      // The manifest text the intake read, so the declared pack dependencies
      // are read on this road too (cinatra#3204 criterion 24).
      packageJson: prepared.package.packageJson,
      ...(input.anthropicUploadConsent
        ? { anthropicUploadConsent: input.anthropicUploadConsent }
        : {}),
    }, input.replace);
  } catch (err) {
    return failure(err);
  }
}

// ---------------------------------------------------------------------------
// THE REPOSITORY ROAD
// ---------------------------------------------------------------------------

/**
 * WHAT THE LINK SAYS TO FETCH (cinatra#3204 fix leg).
 *
 * THE MAINTAINER'S RULING, in their words: "Anyone can download a ZIP of
 * origin/main of a repo or a ZIP of a release — no need to be logged in at
 * GitHub. The user provides that link and Cinatra gets the ZIP."
 *
 * So there is no precondition on this boundary any more — no owning connector to
 * install, no connection to establish, nothing to state before the operator may
 * type. The archive endpoint is public, the download is anonymous, and the only
 * thing that can be wrong is the LINK, which is refused here by name.
 *
 * The optional ref the screen carries in its own field OVERRIDES whatever the
 * link named, so a repository page plus a typed release tag means the same
 * thing as pasting that release's page.
 */
async function resolveArchiveTarget(
  repoUrl: string,
  ref?: string,
): Promise<{ host: string; owner: string; repo: string; ref: string | null; archiveUrl: string }> {
  const { repositoryArchiveZipUrl, parseRepositoryArchiveLink } = await import("@cinatra-ai/skills");
  const link = parseRepositoryArchiveLink(repoUrl);
  if (!link) {
    throw new Error(
      "That is not a github.com repository link. Paste the repository page, a branch, a release page " +
        "or the archive ZIP link — for example https://github.com/owner/repo.",
    );
  }
  const override = ref?.trim();
  // A ref typed by hand is a branch, a tag or a commit and the screen cannot
  // tell which — the archive endpoint accepts all three under the bare ref, so
  // that is what is asked for. `parseRepositoryArchiveLink` re-checks it: a ref it
  // will not splice into a path comes back as a refusal here, not as a 404
  // three steps later.
  const typedRef = override
    ? override.split("/").map(encodeURIComponent).join("/")
    : null;
  const reparsed = typedRef
    ? parseRepositoryArchiveLink(`https://${link.host}/${link.owner}/${link.repo}/tree/${typedRef}`)
    : link;
  // A TYPED REF NAMES A REF, NEVER ANOTHER REPOSITORY. The re-parse runs through
  // a URL, and a URL normalizes its own path: a typed "../../evil" would resolve
  // to a different owner and repository and come back as a perfectly valid link
  // for THAT repository. So the re-parse has to name the SAME repository, and to
  // carry a ref at all, or the typed ref is refused here by name.
  const resolved =
    reparsed &&
    reparsed.owner === link.owner &&
    reparsed.repo === link.repo &&
    (typedRef === null || reparsed.ref !== null)
      ? reparsed
      : null;
  if (!resolved) {
    throw new Error(
      `"${override}" is not a branch, tag or commit this road can fetch an archive for. ` +
        "Leave the field empty for the repository's default branch.",
    );
  }
  return {
    host: resolved.host,
    owner: resolved.owner,
    repo: resolved.repo,
    ref: resolved.ref,
    archiveUrl: repositoryArchiveZipUrl(resolved),
  };
}

/**
 * DOWNLOAD the public archive the link names, read it with the FILE road's own
 * reader, and report the kind, the identity, the digest, the archive it came
 * from and the immutable commit that archive was generated from.
 *
 * The pin is still ONE commit (criterion 7) — read off the bytes that arrived
 * rather than resolved through an API — and the install re-reads at exactly it.
 */
export async function previewSuppliedRepositoryAction(input: {
  repoUrl: string;
  ref?: string;
}): Promise<SuppliedPreviewResult> {
  await requireAdminSession();
  try {
    const target = await resolveArchiveTarget(input.repoUrl, input.ref);
    const { previewSuppliedRepositoryArchive } = await import("@/lib/supplied-package-install");
    const preview = await previewSuppliedRepositoryArchive(target);
    const consentPrompt = await buildSuppliedConsentPrompt({
      kind: preview.kind,
      packageName: preview.packageName,
      provenanceType: "git",
    });
    return {
      ok: true,
      preview: {
        kind: preview.kind,
        packageName: preview.packageName,
        version: preview.version,
        contentDigest: preview.contentDigest,
        resolvedSha: preview.resolvedSha,
        repo: preview.repo,
        ref: preview.ref,
        archiveUrl: preview.archiveUrl,
        ...(consentPrompt ? { consentPrompt } : {}),
      },
    };
  } catch (err) {
    return failure(err);
  }
}

export async function installSuppliedRepositoryAction(input: {
  repoUrl: string;
  ref: string;
  pin: { resolvedSha: string; contentDigest: string };
  accessTarget?: { level: string; id: string };
  /** The operator's explicit upload consent, when they were asked and ticked it. */
  anthropicUploadConsent?: { granted?: unknown; confirmedClosureDigest?: unknown };
  /** The person's answer to the replace question, with what they were shown. */
  replace?: SuppliedReplacement;
}): Promise<SuppliedInstallResult> {
  const session = await requireAdminSession();
  let scope: ResolvedScope;
  try {
    scope = await resolveScope(session, input.accessTarget);
  } catch (err) {
    return failure(err);
  }
  try {
    const target = await resolveArchiveTarget(input.repoUrl, input.ref);
    const { prepareSuppliedRepositoryArchiveSnapshot } = await import(
      "@/lib/supplied-package-install"
    );
    const prepared = await prepareSuppliedRepositoryArchiveSnapshot({
      ...target,
      pin: input.pin,
    });
    return await installAtScope(session, scope, {
      ...(prepared as never as Candidate),
      ...(input.anthropicUploadConsent
        ? { anthropicUploadConsent: input.anthropicUploadConsent }
        : {}),
    }, input.replace);
  } catch (err) {
    return failure(err);
  }
}

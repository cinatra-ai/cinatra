// Seed the agent_templates row for an agent package the IMAGE ships.
//
// THE DEFECT THIS CLOSES. A bundled agent package's bytes are in the image and
// its OAS tree is reconciled onto the agent runtime mount at boot, but the chat's
// run resolver does not resolve a package from disk: it reads
// `agent_templates` by package name (store.ts `readAgentTemplateByPackageName`,
// called from mcp/handlers.ts) and answers "Template not found" when there is no
// row. An `installed_extension` anchor is a DIFFERENT row in a DIFFERENT table
// and does not satisfy that read. So on an image built with the development
// fleet, a fleet agent was present on disk, anchored in the catalogue, and still
// undispatchable from the chat.
//
// THE ROAD THIS TAKES — NOT A HAND-WRITTEN TEMPLATE. The row is built by the
// SAME derivation a registry install and a ZIP import use:
// `buildAgentTemplateInstallSeed` compiles the package's own `cinatra/oas.json`
// beside its already-validated `package.json#cinatra` block, and
// `createLocalAgentTemplateVersion` writes the template + its first version from
// that seed. Nothing here invents a field the install path would not have
// written; a package whose OAS does not compile, or whose manifest is not a
// valid agent-package manifest, THROWS here exactly as it would at install —
// the boot caller reports it and moves to the next package.
//
// WHERE THE BYTES COME FROM. The image's own required-OAS seed
// (`/app/.cinatra-required-oas-seed/<vendor>/<slug>/`), which is the projection
// the build stage made of the tree it acquired and the runtime stage copies in.
// It is the one source that is present in the runtime image, is the SAME bytes
// the boot reconcile writes onto the runtime mount, and does not depend on any
// other boot phase having run first.
//
// THE CLAIM IS THE INSTANCE OPERATOR'S. `PLATFORM_IDENTITY_CLAIM` — these are
// the image's own packages, not a tenant's — through the same
// `claimAgentTemplateIdentity` operation the install path runs, so a row a
// tenant already owns is ADOPTED and never overwritten, and two concurrent boots
// race to exactly one insert.
//
// AN EXISTING ROW (cinatra#4903, owner decision "1356 A"). The row is
// REFRESHED to the image's flow only when the flow it stores is still the one
// the seed or an install wrote (its `seeded_flow_digest` matches the stored
// flow) and the image's flow or version differs; see `refreshUntouchedFlow`.
// An edited flow, a tenant or locally created row, a newer stored version and
// a row whose origin cannot be judged are kept, each with one log line.
// Otherwise nothing is written. One more check (cinatra#4264 A1b): a kept row
// that stores a `regenerate` list has it checked against the image's CURRENT
// flow. A list that flow no longer honours is QUARANTINED: removed from the
// stored column (every other lifecycle key kept), under the row's own claim,
// and the boot reports the package.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import semver from "semver";
import { parsePackageId } from "@cinatra-ai/registries";

import {
  PLATFORM_IDENTITY_CLAIM,
  claimAgentTemplateIdentity,
  claimOfAuthorizedTemplate,
} from "./agent-template-identity";
import { assertStoredRegenerateHonoured } from "./retained-regenerate";
import {
  agentPackageDependencyColumns,
  agentPackageUpdatePatch,
  buildAgentTemplateInstallSeed,
  type AgentTemplateInstallSeed,
} from "./build-agent-template-seed";
import { createLocalAgentTemplateVersion } from "./import-export-actions";
import {
  _runAgentTemplateUpdate,
  createAgentVersion,
  readAgentTemplateByPackageName,
  updateAgentTemplate,
  type AgentTemplateRecord,
  type CreateAgentTemplateInput,
} from "./store";
import { digestOfStoredFlow, digestedColumnsOfPatch } from "./store-template-versions";
import { db } from "./db";
import { agentTemplates } from "./schema";
import { normalizeLifecycle, serializeLifecycleConfig } from "@/lib/lifecycle/lifecycle-policy";
import { shadowUpsertObject } from "@/lib/objects-dual-write";
import { AGENT_TEMPLATE_TYPE_ID } from "./agent-builder-ids";
import {
  parseAgentPackageManifestForInstall,
  type AgentPackageManifest,
} from "./verdaccio/package-contract";

/** What the seeder did for one package. Never a throw for "nothing to do". */
export type BundledAgentTemplateSeedOutcome =
  /** A row for this package name already existed and was kept as stored (each reason is logged). */
  | { readonly outcome: "exists" }
  /** An untouched existing row took the image's newer flow (cinatra#4903). */
  | {
      readonly outcome: "refreshed";
      readonly templateId: string;
      readonly versionId: string;
      readonly fromVersion: string | null;
      readonly toVersion: string;
    }
  /** The image ships no compilable package tree for this name under the seed. */
  | { readonly outcome: "absent"; readonly reason: string }
  /** A row was created from the image's own OAS bytes. */
  | { readonly outcome: "created"; readonly templateId: string; readonly versionId: string }
  /** The name was claimed by a tenant between the read and the write — adopted. */
  | { readonly outcome: "adopted"; readonly templateId: string };

/**
 * Resolve a bundled package's directory inside the image's OAS seed.
 *
 * The seed is keyed by the SAME naming rule the runtime mount uses —
 * `@vendor/slug` -> `<seed>/<vendor>/<slug>/` — and the name is split by
 * `parsePackageId`, the canonical splitter, BEFORE any `path.join`, so a
 * separator or traversal payload in a package name can never reach the join.
 * Returns null for an unscoped or malformed name.
 */
export function bundledAgentPackageDir(seedDir: string, packageName: string): string | null {
  const id = parsePackageId(packageName);
  if (!id || !id.vendor) return null;
  return join(seedDir, id.vendor, id.name);
}

/**
 * Remove ONLY the `regenerate` key from an existing row's readable stored
 * lifecycle column (cinatra#4264 A1b, review 2), under the row's own claim, so
 * an ownership change in between refuses instead of writing a foreign row.
 * Returns false when the text cannot be read (nothing is written). Throws when
 * the write is refused or fails: the stale list then still stands, and the
 * boot must report it as such.
 */
async function quarantineStaleRegenerate(existing: {
  id: string;
  orgId?: string | null;
  lifecycleConfig?: string | null;
}): Promise<boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing.lifecycleConfig ?? "");
  } catch {
    return false;
  }
  const normalized = normalizeLifecycle(parsed);
  if (!normalized) return false;
  const { regenerate: _stale, ...rest } = normalized;
  const text = serializeLifecycleConfig(rest);
  const kept = text === "{}" ? null : text;
  const updated = await updateAgentTemplate(
    existing.id,
    { lifecycleConfig: kept },
    claimOfAuthorizedTemplate({ orgId: existing.orgId ?? null }),
  );
  if (!updated) {
    throw new Error(
      `[seed-bundled-agent-template] the stale regenerate list of row ${existing.id} could not be ` +
        "quarantined: the row moved to another owner. It still stands.",
    );
  }
  return true;
}

async function readJsonIfPresent(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * The image's package tree for one name, through the SAME checks an install
 * runs before any write: the manifest contract parse, then the install seed
 * derivation (the OAS compile and the install-findings scan with its
 * placeholder and model-step refusals). A refusal THROWS; a name the seed does
 * not carry returns `absent`.
 */
async function readBundledPackage(input: {
  packageName: string;
  packageVersion: string;
  seedDir: string;
}): Promise<
  | { absent: string }
  | { rawManifest: unknown; manifest: AgentPackageManifest; seed: AgentTemplateInstallSeed }
> {
  const packageDir = bundledAgentPackageDir(input.seedDir, input.packageName);
  if (packageDir === null) return { absent: `"${input.packageName}" is not a scoped package name` };
  const rawManifest = await readJsonIfPresent(join(packageDir, "package.json"));
  if (rawManifest === null) return { absent: `no package.json under ${packageDir}` };
  // Fail-closed metadata contract, the SAME parse the install path runs first:
  // a missing/invalid `cinatra` block throws a structured contract violation
  // naming the package and the exact fields.
  const manifest = parseAgentPackageManifestForInstall(rawManifest, input.packageName);
  // The install path's own derivation, over the image's own OAS bytes. A
  // package with no compilable `cinatra/oas.json` throws here — BEFORE any DB
  // write — exactly as it does at install.
  const seed = await buildAgentTemplateInstallSeed({
    extractedTempDir: packageDir,
    packageName: input.packageName,
    packageVersion: input.packageVersion,
    manifest,
  });
  return { rawManifest, manifest, seed };
}

type TemplateRow = typeof agentTemplates.$inferSelect;

/**
 * cinatra#4903: only a row the platform install road itself wrote for this
 * package is ever refreshed. A digest is no proof of origin (the shared
 * creation path sets it for every caller), so the row must also carry no
 * owner id and no creator (never a tenant's or a person's row: every tenant
 * install records its organization as the owner id), no publish or import
 * origin (never a locally authored row published under this name), and a
 * package version (every install writes one; a locally created row has none).
 * The organization and the owner level are not read: on an instance with one
 * organization, two boot steps anchor the seeded org-less row to it and leave
 * the owner id empty (reconcile-template-org-ownership.ts, and the owner-level
 * backfill in drizzle-store.ts), and such a row is still the platform's.
 */
function isPlatformInstallRow(row: TemplateRow): boolean {
  return (
    (row.ownerLevel === null || row.ownerLevel === "organization") &&
    (row.ownerId === null || row.ownerId === "") &&
    row.creatorId === null &&
    (row.origin ?? null) === null &&
    typeof row.packageVersion === "string" &&
    row.packageVersion.length > 0
  );
}

/** The digest of the flow a row stores, or null when a flow column cannot be read. */
function storedFlowDigestOrNull(row: TemplateRow): string | null {
  try {
    return digestOfStoredFlow(row);
  } catch {
    return null;
  }
}

/**
 * Apply `patch` (and the version row, when given) to the template row in ONE
 * transaction, under the global extension-lifecycle lock the install takes,
 * only when the row — read again in that transaction under a row lock
 * (SELECT ... FOR UPDATE) — still passes `stillAsRead`. Two instances that
 * boot at once both reach here; the second waits on the row lock, then sees
 * the row the first one wrote, fails `stillAsRead` and writes nothing. The
 * update runs through the store's own update core under the instance
 * operator's claim, as the install's update branch does.
 */
async function writeUnderRowLock(
  templateId: string,
  patch: Partial<CreateAgentTemplateInput>,
  version: { id: string; contentHash: string; snapshot: Record<string, unknown> } | null,
  stillAsRead: (row: TemplateRow) => boolean,
): Promise<AgentTemplateRecord | null> {
  const { withGlobalExtensionLifecycleLock } = await import("./materialize-agent-package");
  const record = await withGlobalExtensionLifecycleLock(() =>
    db.transaction(async (tx) => {
      const [locked] = await tx.select().from(agentTemplates).where(eq(agentTemplates.id, templateId)).for("update");
      if (!locked || !stillAsRead(locked)) return null;
      const updated = await _runAgentTemplateUpdate(tx, templateId, patch, PLATFORM_IDENTITY_CLAIM);
      if (!updated) return null;
      if (version) await createAgentVersion({ ...version, templateId }, tx);
      return updated;
    }),
  );
  if (record) {
    // As the store's update does: the objects mirror follows only a committed write.
    shadowUpsertObject({
      id: record.id,
      type: AGENT_TEMPLATE_TYPE_ID,
      data: { ...record, createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString() },
      orgId: record.orgId ?? null,
      createdBy: record.creatorId ?? null,
    });
  }
  return record;
}

/**
 * cinatra#4903 (owner decision "1356 A"): bring an existing row to the
 * image's flow when, and only when, the flow it stores is untouched.
 *
 * - Not this package's platform install row (`isPlatformInstallRow`): kept.
 * - Stored version newer than the image's (both valid semver): kept, as the
 *   development boot (`ensure-agent-package.ts`) holds a downgrade back.
 * - Digest present and different from the stored flow: edited here, kept.
 * - Digest NULL (written before the column existed): untouched only when the
 *   stored flow equals the flow of the package version it was installed with.
 *   Only the image's own version is available at boot, so this is judged only
 *   when the stored version IS the image's version: a match writes the digest
 *   (nothing else differs), a mismatch keeps the row. A row stored at another
 *   version cannot be judged and is kept.
 * - Digest present and equal (untouched): when the image's flow or version
 *   differs, the row takes the image's flow through the install's update patch
 *   and a new agent_versions row, with the new digest, in one transaction;
 *   when nothing differs nothing is written. A newer flow the install checks
 *   refuse is not taken.
 */
async function refreshUntouchedFlow(input: {
  packageName: string;
  packageVersion: string;
  seedDir: string;
}): Promise<{ templateId: string; versionId: string; fromVersion: string | null } | null> {
  const [raw] = await db.select().from(agentTemplates).where(eq(agentTemplates.packageName, input.packageName)).limit(1);
  if (!raw) return null;
  const subject = `[seed-bundled-agent-template] ${input.packageName}`;
  if (!isPlatformInstallRow(raw)) {
    console.info(`${subject}: the flow is not refreshed: the row is not this package's platform install row.`);
    return null;
  }
  const storedVersion = raw.packageVersion;
  if (
    storedVersion !== null &&
    semver.valid(storedVersion) !== null &&
    semver.valid(input.packageVersion) !== null &&
    semver.gt(storedVersion, input.packageVersion)
  ) {
    console.warn(
      `${subject}: the flow is not refreshed: the stored version ${storedVersion} is newer than the image's ` +
        `version ${input.packageVersion} (a downgrade is held back).`,
    );
    return null;
  }
  const storedDigest = storedFlowDigestOrNull(raw);
  const recorded = raw.seededFlowDigest ?? null;
  if (storedDigest === null) {
    console.warn(`${subject}: the flow is not refreshed: the stored flow cannot be read, so it could not be judged.`);
    return null;
  }
  if (recorded !== null && recorded !== storedDigest) {
    console.info(`${subject}: the flow is not refreshed: it was edited on this installation.`);
    return null;
  }
  if (recorded === null && storedVersion !== input.packageVersion) {
    console.warn(
      `${subject}: the flow is not refreshed: the row has no seeded flow digest and its flow (version ${storedVersion}) ` +
        "could not be judged against the version it was installed with; a reinstall records it.",
    );
    return null;
  }

  let image: Awaited<ReturnType<typeof readBundledPackage>>;
  let dependencyColumns: ReturnType<typeof agentPackageDependencyColumns>;
  try {
    image = await readBundledPackage(input);
    if ("absent" in image) return null;
    // The install's dependency projection over the same manifest (dynamic: a static cycle otherwise).
    const { parseManifestDependencyEdges, versionConstraintToRange } = await import(
      "@cinatra-ai/extensions/manifest-dependencies"
    );
    dependencyColumns = agentPackageDependencyColumns(
      parseManifestDependencyEdges(image.rawManifest, { packageName: input.packageName }).edges,
      (image.manifest.cinatra as { agentDependencies?: Record<string, string> }).agentDependencies ?? {},
      versionConstraintToRange,
    );
  } catch (err) {
    console.warn(
      `${subject}: the flow is not refreshed: the image's version ${input.packageVersion} was refused by the install ` +
        `checks, the stored flow stays: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  const patch = agentPackageUpdatePatch({
    seed: image.seed,
    packageVersion: input.packageVersion,
    ...dependencyColumns,
    status: raw.status as "draft" | "published" | "active",
    // The instance operator's install: no organization or owner to record, as a platform install passes none.
    orgId: undefined,
    ownerLevel: undefined,
    ownerId: undefined,
  });
  // agentDependencies is the runtime dependency backfill's at boot (it runs after this phase and merges the
  // anchor's edges in): the refresh leaves the column as stored, so a person's edit of it survives too.
  delete patch.agentDependencies;
  // The digested columns the update would leave on the row (columns the patch leaves unchanged included):
  // the flow, name, description, executionProvider and the compiled row columns.
  const nextDigest = digestOfStoredFlow({ ...raw, ...digestedColumnsOfPatch(patch) });
  const stillAsRead = (row: TemplateRow) =>
    isPlatformInstallRow(row) &&
    (row.seededFlowDigest ?? null) === recorded &&
    row.packageVersion === storedVersion &&
    storedFlowDigestOrNull(row) === storedDigest;

  if (recorded === null) {
    if (nextDigest !== storedDigest) {
      console.info(
        `${subject}: the flow is not refreshed: it differs from the flow of version ${storedVersion}, the version it was ` +
          "installed with, so it counts as edited.",
      );
      return null;
    }
    // Untouched and nothing differs: record the digest only.
    await writeUnderRowLock(raw.id, { recordSeededFlowDigest: true }, null, stillAsRead);
    return null;
  }
  if (nextDigest === storedDigest && storedVersion === input.packageVersion) return null;

  const versionId = randomUUID();
  const written = await writeUnderRowLock(
    raw.id,
    patch,
    { id: versionId, contentHash: image.seed.contentHash, snapshot: image.seed.snapshot },
    stillAsRead,
  );
  if (!written) {
    console.info(`${subject}: the flow is not refreshed: the row changed during this boot.`);
    return null;
  }
  console.info(`${subject}: the untouched flow was refreshed from version ${storedVersion} to version ${input.packageVersion}.`);
  return { templateId: raw.id, versionId, fromVersion: storedVersion };
}

/**
 * Ensure the agent_templates row the chat's run resolver reads exists for one
 * image-shipped agent package.
 *
 * `seedDir` is the image's required-OAS seed root; the caller resolves it (the
 * boot seeder passes the deploy-resolved directory), which also makes this
 * testable without a host.
 */
export async function ensureBundledAgentTemplateRecord(input: {
  packageName: string;
  /** The generated manifest's version for this package (`"0.0.0"` fallback). */
  packageVersion: string;
  seedDir: string;
}): Promise<BundledAgentTemplateSeedOutcome> {
  const existing = await readAgentTemplateByPackageName(input.packageName);
  if (existing) {
    // cinatra#4903: an untouched platform row takes the image's newer flow
    // (its lifecycle declaration included, from the same package).
    const refreshed = await refreshUntouchedFlow(input);
    if (refreshed) return { outcome: "refreshed", ...refreshed, toVersion: input.packageVersion };
    // cinatra#4264 A1b (reviews 1 and 2): image v2 may reconcile new runtime
    // bytes without a step the row's stored list (written from image v1)
    // names. A kept row is not re-seeded from the image (a tenant row is never
    // overwritten by this seeder), but a stale list is ENFORCED, not only
    // logged: it is removed from the stored column (quarantined), so no
    // regenerate path reads a list the mounted flow cannot honour, and the
    // boot reports the package. Text that cannot be read refuses as is (every
    // lifecycle reader already reads it as no declaration). Rows with a NULL
    // column take the early return with no read.
    if (existing.lifecycleConfig !== null && existing.lifecycleConfig !== undefined) {
      const packageDir = bundledAgentPackageDir(input.seedDir, input.packageName);
      const oas = packageDir === null ? null : await readJsonIfPresent(join(packageDir, "cinatra", "oas.json"));
      const subject = `[seed-bundled-agent-template] ${input.packageName} (existing row, image flow)`;
      try {
        assertStoredRegenerateHonoured(existing.lifecycleConfig, oas ?? {}, subject);
      } catch (err) {
        const stale = await quarantineStaleRegenerate(existing);
        if (stale) {
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}. The stored regenerate list was removed ` +
              "from the row (quarantined); reinstall the package to declare a list its flow honours.",
          );
        }
        throw err;
      }
    }
    return { outcome: "exists" };
  }

  const image = await readBundledPackage(input);
  if ("absent" in image) return { outcome: "absent", reason: image.absent };
  const { seed } = image;

  const claimed = await claimAgentTemplateIdentity(
    { packageName: input.packageName, claim: PLATFORM_IDENTITY_CLAIM },
    {
      insert: () =>
        createLocalAgentTemplateVersion({
          seed: {
            name: seed.name,
            description: seed.description,
            sourceNl: seed.sourceNl,
            compiledPlan: seed.compiledPlan,
            inputSchema: seed.inputSchema,
            outputSchema: seed.outputSchema,
            approvalPolicy: seed.approvalPolicy,
            type: seed.type,
            taskSpec: seed.taskSpec,
            snapshot: seed.snapshot,
            packageName: input.packageName,
            packageVersion: input.packageVersion,
            hitlScreens: seed.hitlScreens,
            lgGraphCode: seed.lgGraphCode,
            lgGraphId: seed.lgGraphId,
            executionProvider: seed.executionProvider ?? undefined,
            lifecycleConfig: seed.lifecycleConfig,
            hasArtifactBindings: seed.hasArtifactBindings,
            artifactBindings: seed.artifactBindings,
            publishingSteps: seed.publishingSteps,
            publishRows: seed.publishRows,
            // The image's catalogue is the instance's OWN published set — the
            // chat resolves and dispatches what the instance publishes, and a
            // draft row is not offered there. A tenant-owned row is never
            // reached: the claim adopts it instead of writing.
            status: "published",
          },
        }),
    },
  );

  return claimed.mode === "created"
    ? { outcome: "created", templateId: claimed.created.templateId, versionId: claimed.created.versionId }
    : { outcome: "adopted", templateId: claimed.row.id };
}

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { accessSync, constants, existsSync, lstatSync, readlinkSync, type BigIntStats } from "node:fs";
import path from "node:path";
import type { SkillPackageDefinition } from "@cinatra-ai/sdk-extensions";
import { AgentAuthPolicySchema } from "@cinatra-ai/agents/auth-policy";
import type { AgentAuthPolicy, AgentAuthPolicyVisibility } from "@cinatra-ai/agents/auth-policy";
// Type-only (erased at runtime, so no import cycle with skills-store).
import type { PersistedSkill, PersistedSkillPackage, SkillLevel } from "./skills-store";
import { buildSkillSourceForWrite, computeSkillSourceRevision, type UpsertBundleFile } from "./skill-source";

// No third-party skill packages ship bundled in the monorepo anymore.
// Operators install skill packages at runtime via the GitHub upload flow at
// /configuration/extensions/upload, which calls
// installSkillPackageFromRepository() and persists rows in cinatra.skill_packages
// with isCustom: true.
export const installedSkillPackages: SkillPackageDefinition[] = [];

// ---------------------------------------------------------------------------
// Canonical skill access-policy helpers (multi-scope access W4, #1073).
//
// Co-located in this already-graph-reachable skill-package module (rather than a
// new file) so the change adds NO new node to the locked route bundles
// (route-graph ratchet) while keeping skills-store.ts under its size ceiling
// (file-size ratchet). Pure functions, no store/DB coupling.
// ---------------------------------------------------------------------------

/**
 * Preserve a persisted `accessPolicy` blob across catalog normalization. The
 * catalog normalizers previously DROPPED this field, so every canonical-policy
 * reader saw `null` after a `syncInstalledSkillsToDatabase` round-trip and
 * enforcement silently fell back to the lossy `(level, scope)` tuple. Validate
 * through the canonical schema (coercing stored scalar visibility to the
 * one-element array form) and keep the parsed policy; drop only genuinely
 * malformed blobs. `null`/absent → undefined.
 */
export function normalizeStoredAccessPolicy(raw: unknown): AgentAuthPolicy | undefined {
  if (raw == null || typeof raw !== "object") return undefined;
  const parsed = AgentAuthPolicySchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Resolve a skill's EFFECTIVE access policy: the skill's own `accessPolicy`
 * override when set, else the parent package's `accessPolicy`, else null. This
 * is the inheritance rule enforcement must honour (mirrors the read-side default
 * in loadSkillPermissionsContext), so every enforcement/filter site that builds
 * a resource ref threads the result onto `buildSkillResourceRef({ accessPolicy })`
 * — the `(level, scope)` tuple then survives only as a label/index hint.
 *
 * `null` (no override AND no package policy) leaves the ref's `policy` undefined,
 * so `requireResourceAccess` uses the transitional tuple fallback for rows not
 * yet carrying a canonical policy.
 */
export function resolveEffectiveSkillAccessPolicy(
  skill: { packageId?: string; accessPolicy?: AgentAuthPolicy | null },
  // Structural: accepts PersistedSkillPackage[] AND the read-side
  // SkillPackageManifest[] (which projects `packageId` + `accessPolicy` but not
  // the internal row `id`) so every reader can resolve inheritance without a
  // second catalog read.
  skillPackages: readonly {
    id?: string;
    packageId?: string;
    accessPolicy?: AgentAuthPolicy | null;
  }[],
): AgentAuthPolicy | null {
  if (skill.accessPolicy) return skill.accessPolicy;
  const pkg = skill.packageId
    ? skillPackages.find((p) => p.packageId === skill.packageId || p.id === skill.packageId)
    : undefined;
  return pkg?.accessPolicy ?? null;
}

/**
 * Maps an AgentAuthPolicyVisibility token to the (level, scope) columns used by
 * the persisted skill catalog. Lossless round-trip for the supported variant
 * set. The compatibility projection writeSkillAccessPolicy / updateSkillVisibility
 * write alongside the canonical accessPolicy so tuple readers keep working.
 */
export function visibilityToLevelScope(
  visibility: string,
  ownerUserId: string | undefined,
): { level: SkillLevel; scope: string | undefined } {
  if (visibility === "owner") return { level: "personal", scope: ownerUserId };
  if (visibility === "org" || visibility.startsWith("org:")) {
    return { level: "organization", scope: "org" };
  }
  if (visibility.startsWith("team:")) {
    return { level: "team", scope: visibility.slice("team:".length) };
  }
  if (visibility.startsWith("project:")) {
    return { level: "project", scope: visibility.slice("project:".length) };
  }
  if (visibility === "workspace") return { level: "workspace", scope: undefined };
  if (visibility === "admin") return { level: "system", scope: undefined };
  // Fallback — keep personal
  return { level: "personal", scope: ownerUserId };
}

// ---------------------------------------------------------------------------
// Multi-token (level, scope) projection (cinatra#1416, AC1).
// ---------------------------------------------------------------------------

/** Level-precedence rank for the tuple projection. `admin` deliberately ranks
 * BELOW every positive grant: mixed with real grants it adds nothing the
 * platform_admin bypass doesn't already give, so it never drives the label. */
function projectionRank(token: AgentAuthPolicyVisibility): number {
  if (token === "workspace") return 5;
  if (token === "org" || token.startsWith("org:")) return 4;
  if (token.startsWith("team:")) return 3;
  if (token.startsWith("project:")) return 2;
  if (token === "owner") return 1;
  return 0; // admin / unrecognized
}

/**
 * Project a canonical visibility SELECTION (the multi-scope token array) onto
 * the legacy `(level, scope)` tuple — the #1073 contract keeps the tuple a
 * deterministic LABEL/INDEX HINT, never an enforcement source.
 *
 * Rules (cinatra#1416, AC1):
 *   - the single BROADEST granted level wins, by the precedence
 *     workspace > organization > team > project > personal;
 *   - when several tokens share the broadest level, `scope` comes from the
 *     FIRST token in a stable canonical sort (lexicographic ascending on the
 *     token string — deterministic across writers);
 *   - removing every grant (an owner-only selection) restores
 *     `level="personal", scope=ownerUserId`;
 *   - a selection of EXACTLY `["admin"]` keeps the legacy `system` projection;
 *     `admin` mixed with real grants never drives the label.
 *
 * Single-token selections reproduce `visibilityToLevelScope` exactly, so every
 * pre-multi-scope writer is behaviour-identical through this function.
 */
export function projectSelectionToLevelScope(
  selection: readonly AgentAuthPolicyVisibility[],
  ownerUserId: string | undefined,
): { level: SkillLevel; scope: string | undefined } {
  const ranked = [...selection].filter((t) => projectionRank(t) > 0);
  if (ranked.length === 0) {
    // No positive grant tokens. An admin-only selection keeps the legacy
    // `system` projection ONLY for package-shipped rows (no durable owner);
    // anything else (empty / unrecognized) restores the personal baseline.
    if (selection.length > 0 && selection.every((t) => t === "admin")) {
      // SECURITY (cinatra#1416, AC1/AC8): a user-authored (personal) skill —
      // identified by its durable `ownerUserId` — must NEVER project to
      // level="system". system skills are delivered UNCONDITIONALLY to every
      // agent run (agents-store.getAssignedSkillIdsForAgent), so an admin-only
      // projection would leak a personal skill's content into non-admin LLM
      // execution. Collapse admin-only-on-an-owned-skill to the personal
      // baseline (owner-only) instead; only the whole platform (no owner) may
      // legitimately be system-level.
      if (ownerUserId) return { level: "personal", scope: ownerUserId };
      return visibilityToLevelScope("admin", ownerUserId);
    }
    return { level: "personal", scope: ownerUserId };
  }
  const best = Math.max(...ranked.map(projectionRank));
  const candidates = ranked
    .filter((t) => projectionRank(t) === best)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return visibilityToLevelScope(candidates[0]!, ownerUserId);
}

// ---------------------------------------------------------------------------
// Catalog read/rebuild split (cinatra#1364, lifecycle A4).
//
// The legacy `readSkillsCatalog()` delegates to the rebuild ENGINE
// (`syncInstalledSkillsToDatabase`): every catalog read may GitHub-sync,
// disk-scan, rewrite the DB, and enqueue prefill jobs. This section is the
// PARALLEL split surface, co-located in this already-graph-reachable module
// (route-graph ratchet) because skills-store.ts sits at its file-size ceiling:
//
//   - `readSkillsCatalogSnapshot()` — PURE read of the persisted catalog. No
//     GitHub sync, no disk scan, no DB write, no job enqueue. Freshness across
//     processes is carried by the generation token every catalog writer bumps
//     transactionally (see readSkillCatalogFromDatabase, src/lib/database.ts).
//   - `rebuildSkillsCatalog()` — the EXPLICIT lifecycle operation: runs the
//     engine under an in-process single-flight (with one queued rerun, so a
//     trigger during a running rebuild is never absorbed into a scan that
//     predates it) plus a cross-process metadata lease, then records the
//     completeness fence (`readSkillsCatalogRebuildState`).
//
// Wiring (this slice): boot after extension activation/materialization, the
// dev extensions watcher, install/uninstall paths, and the MCP package
// handlers. Call-site migration is tracked per site in
// config/skills-catalog-read-inventory.json; deleting the legacy
// read-triggers-rebuild path is the LAST step (S8, cinatra#1358).
//
// RE-ENTRANCY RULE: never call `rebuildSkillsCatalog()` from code reachable
// from the engine itself (github auto-sync, scanner, prefill enqueue) — the
// single-flight would hand the inner caller its OWN in-flight promise and
// deadlock. ENFORCED: the engine runs inside an AsyncLocalStorage context and
// a re-entrant call throws loudly instead of deadlocking.
//
// LOCK SEMANTICS: the lease serializes explicit rebuilds cross-process, and
// on THIS locked path catalog integrity is fenced end-to-end: the engine's
// catalog write is one DB transaction (+ generation-token bump) whose FIRST
// statement locks the lease row (`FOR UPDATE`, held to COMMIT) and aborts
// unless it still carries our token — a rebuild that outlived its TTL can
// never overwrite a stealer's fresher catalog (the causally-classified abort
// retries ONCE behind the stealer with a fresh lease + fresh scan, so the
// returned catalog always comes from a committed run of our own), and a steal
// can never interleave mid-write (the stealer's CAS blocks on the row lock). The
// completeness fence is likewise written through a SINGLE statement guarded
// on the lease row still carrying our token, so a stolen run never stamps a
// fence over the stealer's (no check-then-write window). Only the LEGACY
// read-triggers-rebuild path (unmigrated call sites, deleted in S8) still
// writes unguarded last-writer-wins.
//
// All host-store access is via dynamic import so this module stays a
// statically-pure leaf (existing tests import it without mocking the DB), and
// so there is no static cycle with ./skills-store.
// ---------------------------------------------------------------------------

type SkillsStoreModule = typeof import("./skills-store");
type DatabaseModule = typeof import("@/lib/database");

// Memoized dynamic imports: exactly ONE `import()` invocation per module,
// shared by every caller. Concurrent first-time dynamic imports of the same
// module race in vitest's mocked-module registry (one caller can receive the
// UNMOCKED module), and memoizing is also marginally cheaper at runtime.
let dbModulePromise: Promise<DatabaseModule> | null = null;
function loadDb(): Promise<DatabaseModule> {
  if (!dbModulePromise) dbModulePromise = import("@/lib/database") as Promise<DatabaseModule>;
  return dbModulePromise;
}
let skillsStoreModulePromise: Promise<SkillsStoreModule> | null = null;
function loadSkillsStore(): Promise<SkillsStoreModule> {
  if (!skillsStoreModulePromise) skillsStoreModulePromise = import("./skills-store") as Promise<SkillsStoreModule>;
  return skillsStoreModulePromise;
}

export type SkillsCatalogSnapshot = {
  skillPackages: PersistedSkillPackage[];
  skills: PersistedSkill[];
};

/** Merged catalog shape the rebuild engine returns (scanner + custom rows). */
export type RebuiltSkillsCatalog = Awaited<
  ReturnType<SkillsStoreModule["syncInstalledSkillsToDatabase"]>
>;

export const SKILLS_CATALOG_REBUILD_STATE_METADATA_KEY = "skills_catalog_rebuild_state";
export const SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY = "skills_catalog_rebuild_lease";

/**
 * PURE catalog read (cinatra#1364): the persisted skills catalog, normalized
 * through the same canonical normalizers the legacy read path applies to
 * stored rows. NO write/scan/network/enqueue side effects — the DB state is
 * kept current by explicit `rebuildSkillsCatalog()` calls at lifecycle points
 * and by the catalog writers themselves.
 */
export async function readSkillsCatalogSnapshot(): Promise<SkillsCatalogSnapshot> {
  const db = await loadDb();
  const store = await loadSkillsStore();
  const current = db.readSkillCatalogFromDatabase();
  return {
    skillPackages: current.skillPackages
      .map((row) => store.normalizeStoredSkillPackage(row))
      .filter((row): row is PersistedSkillPackage => row !== null),
    skills: current.skills
      .map((row) => store.normalizeStoredSkill(row))
      .filter((row): row is PersistedSkill => row !== null),
  };
}

// ---------------------------------------------------------------------------
// EXTENSION PROVENANCE (cinatra#2398) — the rebuild's second preservation key.
//
// `syncInstalledSkillsToDatabase` merges two sources: the legacy disk scanner
// (which walks `data/skills`, never `extensions/**` and never the canonical
// `data/skill-store/workspace` mirror) and the DB rows it decides to KEEP. It
// used to keep exactly the `isCustom` rows — and because `upsertSkill` stamped
// `isCustom: true` on EVERY row it wrote, an image-bundled extension's
// co-located skill survived the rebuild only by wearing the user-authored
// flag. That is the flag the shared assignability predicate reads as "a user
// wrote this", so those rows were refused as `not-globally-visible`.
//
// The fix is to say the true thing on the row and preserve it for the true
// reason: an extension-registered row is NOT custom (`isCustom: false`), and it
// survives the rebuild because it carries the EXPLICIT extension provenance the
// two registrars — and only they — write.
//
// These predicates are the single definition of that key, co-located here (a
// pure, already-graph-reachable module) so the store's merge and the boot
// registrar's sweep can never disagree about which rows the platform owns.
// ---------------------------------------------------------------------------

/**
 * Deterministic catalog ordering + the signature the rebuild engine compares to
 * decide whether it must write at all. Pure; extracted from skills-store.ts (its
 * only caller) to keep that file under the file-size ratchet — behaviour is
 * identical, and co-locating them with the preservation key below keeps every
 * pure decision the merge makes in one place.
 */
export function sortCatalog<T extends { id: string }>(items: T[]) {
  return [...items].sort((left, right) => left.id.localeCompare(right.id));
}

export function catalogSignature(input: {
  skillPackages: PersistedSkillPackage[];
  skills: PersistedSkill[];
}) {
  return JSON.stringify({
    skillPackages: sortCatalog(input.skillPackages),
    skills: sortCatalog(input.skills),
  });
}

/** The recorded `source.origin` that marks an extension-registered catalog row. */
export const EXTENSION_SKILL_SOURCE_ORIGIN = "extension" as const;

/**
 * True iff this SKILL row was written by an extension registrar — i.e. it
 * carries the explicitly RECORDED extension provenance.
 *
 * Deliberately reads the STORED `source` blob rather than re-deriving it:
 * `resolveSkillSource` classifies any legacy row whose packageId is neither
 * `custom:`/`github:`/`verdaccio:` as "extension", and a derived guess must
 * never decide either preservation or retirement.
 */
export function isExtensionRegisteredSkill(skill: {
  source?: { origin?: unknown } | null;
}): boolean {
  return skill.source?.origin === EXTENSION_SKILL_SOURCE_ORIGIN;
}

/** True iff this PACKAGE row was created by an extension registrar. */
export function isExtensionRegisteredSkillPackage(pkg: { origin?: unknown }): boolean {
  return pkg.origin === EXTENSION_SKILL_SOURCE_ORIGIN;
}

/** Code-unit order by id: the same in every locale, no ties (ids are unique). */
function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * The snapshot in a FIXED order. The persisted rows are read without an ORDER
 * BY, so any row update can move a row between two reads, and a page cursor over
 * them would repeat one entry and skip another. The order keeps the two groups
 * the rebuild engine returns: what the folder scan produces first, then the rows
 * that only the database has. Within a group the id decides.
 *
 * A saved skill is recognised by its recorded `source`, which the scan never
 * writes (or by the `custom:` package an older save gave it). `isCustom` does
 * not tell: the scan sets it on a package without a plugin manifest too.
 */
export function orderCatalogSnapshot(snapshot: SkillsCatalogSnapshot): SkillsCatalogSnapshot {
  const isSavedSkill = (skill: PersistedSkill) =>
    Boolean(skill.source) || skill.packageId.startsWith("custom:");
  const extensionPackageIds = new Set(
    snapshot.skills.filter(isExtensionRegisteredSkill).map((skill) => skill.packageId),
  );
  const isKeptPackage = (pkg: PersistedSkillPackage) =>
    Boolean(pkg.isCustom) || extensionPackageIds.has(pkg.packageId);
  return {
    skillPackages: [...snapshot.skillPackages].sort(
      (a, b) => Number(isKeptPackage(a)) - Number(isKeptPackage(b)) || compareIds(a, b),
    ),
    skills: [...snapshot.skills].sort(
      (a, b) => Number(isSavedSkill(a)) - Number(isSavedSkill(b)) || compareIds(a, b),
    ),
  };
}

export type SkillsCatalogRebuildState = { completedAt: string; reason: string } | null;

/**
 * Completeness fence: the marker written after the last SUCCESSFUL explicit
 * rebuild. `null` means no explicit rebuild has completed yet (fresh install /
 * pre-cutover process) — boot wiring runs one after extension materialization.
 */
export async function readSkillsCatalogRebuildState(): Promise<SkillsCatalogRebuildState> {
  const db = await loadDb();
  const stored = db.readMetadataValueFromDatabase<{ completedAt?: unknown; reason?: unknown } | null>(
    SKILLS_CATALOG_REBUILD_STATE_METADATA_KEY,
    null,
  );
  if (!stored || typeof stored.completedAt !== "string") return null;
  return {
    completedAt: stored.completedAt,
    reason: typeof stored.reason === "string" ? stored.reason : "unspecified",
  };
}

export interface RebuildSkillsCatalogOptions {
  /** Recorded on the completeness fence — name the lifecycle trigger. */
  reason?: string;
  /** Test seams. Defaults: ttl 300s (a slow first GitHub clone), wait 330s (> ttl, so a crashed holder always expires within the wait), poll 500ms. */
  leaseTtlMs?: number;
  leaseWaitMs?: number;
  leasePollIntervalMs?: number;
}

let inFlightRebuild: Promise<RebuiltSkillsCatalog> | null = null;
let queuedRebuild: Promise<RebuiltSkillsCatalog> | null = null;
// Re-entrancy tripwire: set for the duration of the ENGINE run. A rebuild
// call from inside the engine would await its own in-flight promise forever;
// throwing here turns that silent deadlock into a loud bug report.
const engineContext = new AsyncLocalStorage<true>();

/**
 * EXPLICIT catalog rebuild (cinatra#1364): GitHub auto-sync (first call),
 * disk scan, merge, conditional DB rewrite, prefill enqueue — the exact legacy
 * engine — made an explicit, locked lifecycle operation.
 *
 * Locking: in-process single-flight coalesces concurrent callers onto the
 * running rebuild, EXCEPT that a call arriving while one is in flight queues
 * exactly ONE follow-up run (shared by all such callers) — the running
 * rebuild's scan may predate the new trigger's disk/DB change, so coalescing
 * onto it could lose the change. Cross-process, a metadata lease (CAS +
 * expiry) serializes rebuilds between web and worker processes.
 *
 * Readers never observe a partial rebuild: the engine's catalog write is one
 * DB transaction that also bumps the cross-process generation token.
 */
export async function rebuildSkillsCatalog(
  options: RebuildSkillsCatalogOptions = {},
): Promise<RebuiltSkillsCatalog> {
  if (engineContext.getStore()) {
    throw new Error(
      "[skills-catalog] rebuildSkillsCatalog called from INSIDE the rebuild engine — " +
        "re-entrancy would deadlock the single-flight. Trigger rebuilds from lifecycle callers only.",
    );
  }
  if (inFlightRebuild) {
    if (!queuedRebuild) {
      queuedRebuild = inFlightRebuild
        .catch(() => undefined)
        .then(() => {
          queuedRebuild = null;
          return rebuildSkillsCatalog(options);
        });
    }
    return queuedRebuild;
  }
  inFlightRebuild = runLockedRebuild(options).finally(() => {
    inFlightRebuild = null;
  });
  return inFlightRebuild;
}

async function runLockedRebuild(
  options: RebuildSkillsCatalogOptions,
  isLeaseLostRetry = false,
): Promise<RebuiltSkillsCatalog> {
  const db = await loadDb();
  const leaseToken = await acquireCatalogRebuildLease(db, options);
  try {
    const store = await loadSkillsStore();
    let catalog: RebuiltSkillsCatalog;
    try {
      catalog = await engineContext.run(true, () =>
        store.syncInstalledSkillsToDatabase({
          // Fence the engine's catalog-write TRANSACTION on the lease still
          // being ours: a run that outlived its TTL aborts (rolls back)
          // instead of clobbering the stealer's fresher catalog.
          catalogWriteGuard: {
            guardKey: SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY,
            guardToken: leaseToken,
          },
          // cinatra#2092 (S5): the lifecycle reason labels the reconcile-request
          // row this rebuild's catalog transaction commits, and an
          // uninstall reason additionally schedules the delayed GC row.
          uploadReconcileReason: options.reason ?? "unspecified",
        }),
      );
    } catch (error) {
      // CAUSAL classification: the marker error can only originate from the
      // guard statement itself (an unset namespaced GUC read in the guard's
      // failure arm), so a real engine failure is NEVER swallowed here.
      if (isCatalogWriteLeaseLostAbort(db, error)) {
        if (isLeaseLostRetry) {
          throw new Error(
            "[skills-catalog] rebuild lease lost twice in a row — a stealer keeps outrunning " +
              "this process; giving up so the failure is visible.",
            { cause: error },
          );
        }
        // Our write rolled back and the stealer may not have COMMITTED its
        // catalog yet, so no persisted state can be served as "our" result.
        // Retry ONCE behind the stealer: the fresh acquire waits out its
        // lease, and the fresh engine run re-scans (at-least-as-fresh as the
        // trigger). The returned catalog therefore always comes from a
        // COMMITTED engine run of our own.
        console.warn(
          "[skills-catalog] rebuild outlived its lease — the guarded catalog write aborted; " +
            "retrying once behind the stealer.",
        );
        return await runLockedRebuild(options, true);
      }
      throw error;
    }
    // Completeness fence AFTER the engine's transactional write committed.
    // The write is a SINGLE guarded statement that validates the lease row
    // still carries OUR token — atomic, so a run that outlived its TTL can
    // never stamp its fence over a stealer's (no check-then-write window).
    const fenceWritten = db.writeMetadataValueIfGuardTokenHeldToDatabase(
      SKILLS_CATALOG_REBUILD_STATE_METADATA_KEY,
      { completedAt: new Date().toISOString(), reason: options.reason ?? "unspecified" },
      SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY,
      leaseToken,
    );
    if (!fenceWritten) {
      console.warn(
        "[skills-catalog] rebuild outlived its lease (stolen by another process) — skipped the completeness-fence write.",
      );
    }
    return catalog;
  } finally {
    releaseCatalogRebuildLease(db, leaseToken);
  }
}

// Constant released-lease sentinel. Bootstrap uses INSERT-IF-ABSENT (never an
// unconditional upsert): a delayed bootstrapper can therefore never clobber a
// lease another process already CAS-acquired; the CAS elects one winner.
const RELEASED_LEASE = { token: null, expiresAt: null };

function parseLeaseRaw(raw: string): { token: unknown; expiresAt: unknown } {
  try {
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown } | null;
    return { token: parsed?.token ?? null, expiresAt: parsed?.expiresAt ?? null };
  } catch {
    // Unparsable row → treat as released (fail open to TTL-steal semantics —
    // the CAS still guarantees a single winner).
    return { token: null, expiresAt: null };
  }
}

/** One CAS attempt. Returns the winning lease token, or null (held / lost race). */
function tryAcquireCatalogRebuildLease(db: DatabaseModule, ttlMs: number): string | null {
  let raw = db.readRawMetadataStringFromDatabase(SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY);
  if (raw === null) {
    // INSERT-IF-ABSENT: a racer that already seeded (or CAS-acquired) the row
    // is never clobbered by this delayed bootstrap.
    db.writeMetadataValueIfAbsentToDatabase(SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY, RELEASED_LEASE);
    raw = db.readRawMetadataStringFromDatabase(SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY);
    if (raw === null) return null;
  }
  const parsed = parseLeaseRaw(raw);
  const now = Date.now();
  const held =
    typeof parsed.token === "string" &&
    typeof parsed.expiresAt === "string" &&
    Date.parse(parsed.expiresAt) > now;
  if (held) return null;
  const token = randomUUID();
  const swapped = db.compareAndSwapMetadataValueFromDatabase(
    SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY,
    { token, expiresAt: new Date(now + ttlMs).toISOString() },
    raw,
  );
  return swapped ? token : null;
}

async function acquireCatalogRebuildLease(
  db: DatabaseModule,
  options: RebuildSkillsCatalogOptions,
): Promise<string> {
  const ttlMs = options.leaseTtlMs ?? 300_000;
  const waitMs = options.leaseWaitMs ?? 330_000;
  const pollMs = options.leasePollIntervalMs ?? 500;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const token = tryAcquireCatalogRebuildLease(db, ttlMs);
    if (token) return token;
    if (Date.now() >= deadline) {
      throw new Error(
        "[skills-catalog] rebuild lease wait timed out — another process holds the rebuild lease " +
          "(or a crashed holder's lease has not yet expired).",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * True iff `error` is the catalog-write lease guard ABORTING because the lease
 * was stolen mid-run. CAUSAL: the guard's failure arm raises by reading the
 * deliberately-unset `cinatra.skills_catalog_rebuild_lease_lost` GUC, so the
 * marker appears in an error message ONLY when the guard statement itself
 * fired — no coincidental engine error (nor a generic Postgres error class)
 * can be misclassified as a lease loss.
 */
function isCatalogWriteLeaseLostAbort(db: DatabaseModule, error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes(db.CATALOG_WRITE_LEASE_LOST_ERROR_MARKER)
  );
}

/**
 * Run `fn` holding the SAME cross-process catalog-rebuild lease
 * `rebuildSkillsCatalog` takes (cinatra#2398).
 *
 * The boot registrar drives one `upsertSkill` per bundled skill, and each of
 * those is a read-merge-REPLACE of the WHOLE catalog. Two instances booting at
 * once would interleave those replaces — and interleave them with a leased
 * rebuild — so the registrar runs inside the lease and RELEASES it before the
 * boot phase's `rebuildSkillsCatalog` re-acquires it (sequential acquisitions;
 * nothing nests, so there is no self-deadlock: `upsertSkill`'s internal
 * `readSkillsCatalog()` runs the LEGACY engine, which never takes the lease).
 *
 * Stated honestly, this NARROWS a window rather than closing one, in two named
 * ways:
 *
 *   - it serializes only LEASE-PARTICIPATING work. An unrelated `upsertSkill`
 *     in another process (the lazy resolver, the llm-bridge mount) still writes
 *     the whole catalog last-writer-wins, exactly as it did before;
 *   - the lease is NOT renewed and the callback is NOT fenced. A pass that
 *     outlives its TTL keeps writing while a new holder owns the lease — the
 *     same exposure `rebuildSkillsCatalog` has, except that its catalog write
 *     is additionally guarded by the lease token. What makes the residual
 *     tolerable here is that the registrar is content-idempotent: a clobbered
 *     pass is re-derived, byte-for-byte, by the next boot.
 *
 * The TTL is a caller input for the same reason the rebuild's is — a registrar
 * pass is a different length of work than a rebuild.
 */
export async function withSkillsCatalogRebuildLease<T>(
  fn: () => Promise<T>,
  options: RebuildSkillsCatalogOptions = {},
): Promise<T> {
  const db = await loadDb();
  const leaseToken = await acquireCatalogRebuildLease(db, options);
  try {
    return await fn();
  } finally {
    releaseCatalogRebuildLease(db, leaseToken);
  }
}

/** Best-effort release; an expired-and-stolen lease is left alone (CAS-guarded). */
function releaseCatalogRebuildLease(db: DatabaseModule, leaseToken: string): void {
  try {
    const raw = db.readRawMetadataStringFromDatabase(SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY);
    if (raw === null) return;
    if (parseLeaseRaw(raw).token !== leaseToken) return; // expired + re-acquired elsewhere
    db.compareAndSwapMetadataValueFromDatabase(
      SKILLS_CATALOG_REBUILD_LEASE_METADATA_KEY,
      RELEASED_LEASE,
      raw,
    );
  } catch {
    // Never mask the rebuild result — an unreleased lease self-expires by TTL.
  }
}

// ---------------------------------------------------------------------------
// Personal-skill access-configuration + ownership authorization helpers
// (cinatra#1416). Co-located in this already route-graph-reachable module (the
// same 0-route-graph-delta pattern the W4/#1073 access helpers above use) so the
// extraction from skills-store.ts adds ZERO new modules to any route's reachable
// graph. Behavior is identical to the inline logic these replace — pure
// decisions over an already-read catalog row, no I/O.
// ---------------------------------------------------------------------------

/**
 * Access-configuration preservation on an EXISTING-skill upsert (AC1/AC8): a
 * metadata / markdown edit of an existing skill must never clobber its canonical
 * accessPolicy nor the (level, scope) tuple projected from it — otherwise
 * "share → edit → grants gone" (silent narrowing). When the existing row carries
 * a canonical policy, carry the policy forward and keep the projected tuple; rows
 * without a policy keep the legacy write shape.
 *
 * `ownerUserId` is persisted separately by the caller as the DURABLE owner
 * identity; the projected `scope` here stays a legacy label/index hint. For a
 * personal skill without a policy, requireResourceAccess keys owner identity off
 * `scope`, so the ownerUserId is projected there too (the read path no longer
 * relies on the legacy back-fill).
 */
export function resolveUpsertAccessConfig(
  existingSkill: PersistedSkill | undefined,
  inputType: SkillLevel,
  isPersonal: boolean,
  ownerUserId: string | undefined,
): { accessPolicy: PersistedSkill["accessPolicy"]; level: SkillLevel; scope: string | undefined } {
  return {
    accessPolicy: existingSkill?.accessPolicy ?? undefined,
    level: existingSkill?.accessPolicy ? (existingSkill.level ?? inputType) : inputType,
    scope: existingSkill?.accessPolicy
      ? existingSkill.scope
      : isPersonal
        ? ownerUserId
        : undefined,
  };
}

/**
 * Ownership authorization for the personal-skill write path (upsertCustomSkill),
 * cinatra#1416 AC1. Throws (fail-closed) when the caller may not update the
 * existing row. `existing` is the already-read catalog row (undefined = create,
 * always allowed). Defense-in-depth behind the action layer.
 *
 * Fail closed in three cases:
 *   1. The row is NOT user-authored (a package/team/org row) — reassigning it
 *      through the personal path would silently downgrade its ownership level
 *      and let an authenticated user claim it via a forged form skillId.
 *   2. The row is user-authored but carries NO verifiable owner identity.
 *   3. The row is user-authored but owned by someone other than the caller.
 */
export function assertPersonalSkillOwnership(
  existing: PersistedSkill | undefined,
  callerUserId: string,
  skillId: string,
): void {
  // DURABLE personal-skill identity: a user-authored skill is recognized by its
  // persisted `isCustomSkill` flag / `ownerUserId` — NOT by the mutable
  // (level, scope) tuple, which the access-policy projection rewrites when the
  // owner broadens the skill (a shared personal skill may carry level
  // "team"/"organization"/"workspace" while remaining personally owned and
  // personally editable).
  const isUserAuthored =
    existing !== undefined &&
    (existing.isCustomSkill === true || existing.level === "personal");
  if (existing && !isUserAuthored) {
    throw new Error(
      `upsertCustomSkill: skill ${skillId} is level "${existing.level}", not a personal skill — refusing update through personal-skill code path.`,
    );
  }
  if (existing && isUserAuthored) {
    // Owner identity: the durable ownerUserId when present; the legacy `scope`
    // back-fill ONLY for old rows that never persisted ownerUserId (for those,
    // scope still holds the owner id — the projection never ran on them; consult
    // scope only when level is still "personal", i.e. the tuple was never projected).
    const ownerIdentity =
      typeof existing.ownerUserId === "string" && existing.ownerUserId.length > 0
        ? existing.ownerUserId
        : existing.level === "personal" && typeof existing.scope === "string" && existing.scope.length > 0
          ? existing.scope
          : null;
    if (ownerIdentity === null) {
      throw new Error(
        `upsertCustomSkill: personal skill ${skillId} has no owner identity — refusing to update.`,
      );
    }
    if (ownerIdentity !== callerUserId) {
      throw new Error(
        `upsertCustomSkill: caller ${callerUserId} is not the owner of personal skill ${skillId}.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Co-owner ROW store — the persisted sharing rows for skill packages and for
// individual skills (cinatra#3204 leg 3).
//
// Moved out of skills-store.ts, which was over its file-size ceiling, and
// co-located HERE for the same reason the access-policy helpers above are: this
// module is ALREADY reachable from every locked route bundle, so the extraction
// adds NO new node to the route graph (a new sibling file measured +1 module on
// /api/a2a, /api/llm-bridge, /api/mcp and /chat, and a route ceiling may only
// ever shrink). skills-store.ts re-exports every name below unchanged, so no
// call site moves.
//
// These are the pure-SQL readers and writers of the two dedicated tables —
// `cinatra.skill_package_co_owners` (package-level sharing) and
// `cinatra.skill_co_owners` (per-skill sharing) — plus the polymorphic
// `extension_co_owners` / `extension_access_policy` cleanup a skill-package
// uninstall owes those rows. The tables are the only persisted state for
// co-ownership; the ACCESS POLICY itself lives in the catalog payload, so its
// readers and writers stay in skills-store.ts where the catalog read/rewrite
// lives, and only the row access moves here.
// ---------------------------------------------------------------------------

/**
 * Lazy DB coupling for the row helpers below.
 *
 * They are the ONLY database-coupled code in this module, and this module is
 * imported by many pure resolution paths that never touch a table. A STATIC
 * `@/lib/database` import drags drizzle + pg into every one of them (measured:
 * it doubled the skills suite's module-import time), so the coupling is loaded
 * on FIRST CALL instead. ESM caches the module, so the cost is paid once and
 * only by a caller that actually reads or writes the co-owner tables.
 */
async function rowStore() {
  const [{ getPostgresConnectionString, postgresSchema }, { runPostgresQueriesSync }] =
    await Promise.all([import("@/lib/database"), import("@/lib/postgres-sync")]);
  return {
    connectionString: getPostgresConnectionString(),
    schema: postgresSchema,
    runPostgresQueriesSync,
  };
}

export type SkillPackageCoOwnerRow = {
  packageId: string;
  userId: string;
  grantedBy: string;
  grantedAt: Date;
};

export async function readSkillPackageCoOwners(
  packageId: string,
): Promise<SkillPackageCoOwnerRow[]> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  const [result] = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `SELECT package_id, user_id, granted_by, granted_at
               FROM "${schema.replaceAll('"', '""')}"."skill_package_co_owners"
               WHERE package_id = $1
               ORDER BY granted_at ASC`,
        values: [packageId],
      },
    ],
  });
  type Row = { package_id: string; user_id: string; granted_by: string; granted_at: string | Date };
  const rows = (result?.rows ?? []) as Row[];
  return rows.map((r) => ({
    packageId: r.package_id,
    userId: r.user_id,
    grantedBy: r.granted_by,
    grantedAt: r.granted_at instanceof Date ? r.granted_at : new Date(r.granted_at),
  }));
}

export async function addSkillPackageCoOwner(
  packageId: string,
  userId: string,
  grantedBy: string,
): Promise<{ ok: boolean }> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `INSERT INTO "${schema.replaceAll('"', '""')}"."skill_package_co_owners"
                 (package_id, user_id, granted_by)
               VALUES ($1, $2, $3)
               ON CONFLICT (package_id, user_id) DO NOTHING`,
        values: [packageId, userId, grantedBy],
      },
    ],
  });
  return { ok: true };
}

export async function removeSkillPackageCoOwner(
  packageId: string,
  userId: string,
): Promise<{ ok: boolean }> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."skill_package_co_owners"
               WHERE package_id = $1 AND user_id = $2`,
        values: [packageId, userId],
      },
    ],
  });
  return { ok: true };
}

/**
 * Remove ALL co-owner rows for a package.
 *
 * Used by `uninstallSkillPackage()` to explicitly clean up the sibling
 * `skill_package_co_owners` rows BEFORE the catalog's package row is
 * deleted by `replaceSkillCatalogInDatabase()`. The FK changed from
 * CASCADE to RESTRICT (so the catalog rewrite no longer silently wipes
 * co-owners), and explicit uninstall — by user intent — should also clear
 * the sharing entries.
 */
export async function removeAllSkillPackageCoOwners(packageId: string): Promise<void> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."skill_package_co_owners"
               WHERE package_id = $1`,
        values: [packageId],
      },
    ],
  });
}

/**
 * Remove ALL skill-level co-owner rows for every
 * skill belonging to the given package.
 *
 * `skill_co_owners.skill_id` is FK to `cinatra.skills(id)` with
 * ON DELETE RESTRICT. When a package is uninstalled, its skill rows are
 * dropped by the catalog rewrite. If any of those skills still have
 * skill-level co-owners, the FK rejects the rewrite and the transaction rolls
 * back. Call this first to clear the sibling rows by user intent.
 */
export async function removeAllSkillCoOwnersForPackage(packageId: string): Promise<void> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  // Delete by joining through the skills payload — co-owner rows whose
  // skill_id matches any skill whose payload.packageId is the uninstalled
  // package. payload is text holding JSON; cast to jsonb for `->>` lookup.
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."skill_co_owners"
               WHERE skill_id IN (
                 SELECT id FROM "${schema.replaceAll('"', '""')}"."skills"
                 WHERE (payload::jsonb)->>'packageId' = $1
               )`,
        values: [packageId],
      },
    ],
  });
}

/**
 * Remove ALL polymorphic
 * `extension_co_owners` + `extension_access_policy` rows for every skill
 * belonging to the given package.
 *
 * The polymorphic backend has no FK on `resource_id` (one FK
 * can't span multiple kind-specific resource tables), so an
 * uninstallSkillPackage must also clean polymorphic rows keyed by
 * `resource_kind='skill'` for each child skill — otherwise those rows
 * orphan and could re-apply grants if the same skill id is later reused.
 */
export async function removeAllPolymorphicSkillPermissionsForPackage(packageId: string): Promise<void> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."extension_co_owners"
               WHERE resource_kind = 'skill'
                 AND resource_id IN (
                   SELECT id FROM "${schema.replaceAll('"', '""')}"."skills"
                   WHERE (payload::jsonb)->>'packageId' = $1
                 )`,
        values: [packageId],
      },
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."extension_access_policy"
               WHERE resource_kind = 'skill'
                 AND resource_id IN (
                   SELECT id FROM "${schema.replaceAll('"', '""')}"."skills"
                   WHERE (payload::jsonb)->>'packageId' = $1
                 )`,
        values: [packageId],
      },
    ],
  });
}

export type SkillCoOwnerRow = {
  skillId: string;
  userId: string;
  grantedBy: string;
  grantedAt: Date;
};

async function runRows(build: (schema: string) => Array<{ text: string; values: unknown[] }>) {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  return runPostgresQueriesSync({ connectionString, queries: build(schema) });
}

export async function readSkillCoOwners(skillId: string): Promise<SkillCoOwnerRow[]> {
  const [result] = await runRows((schema) => [
    {
      text: `SELECT skill_id, user_id, granted_by, granted_at
               FROM "${schema.replaceAll('"', '""')}"."skill_co_owners"
               WHERE skill_id = $1
               ORDER BY granted_at ASC`,
      values: [skillId],
    },
  ]);
  type Row = { skill_id: string; user_id: string; granted_by: string; granted_at: string | Date };
  const rows = (result?.rows ?? []) as Row[];
  return rows.map((r) => ({
    skillId: r.skill_id,
    userId: r.user_id,
    grantedBy: r.granted_by,
    grantedAt: r.granted_at instanceof Date ? r.granted_at : new Date(r.granted_at),
  }));
}

export async function addSkillCoOwner(
  skillId: string,
  userId: string,
  grantedBy: string,
): Promise<{ ok: boolean }> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `INSERT INTO "${schema.replaceAll('"', '""')}"."skill_co_owners"
                 (skill_id, user_id, granted_by)
               VALUES ($1, $2, $3)
               ON CONFLICT (skill_id, user_id) DO NOTHING`,
        values: [skillId, userId, grantedBy],
      },
    ],
  });
  return { ok: true };
}

export async function removeSkillCoOwner(
  skillId: string,
  userId: string,
): Promise<{ ok: boolean }> {
  const { connectionString, schema, runPostgresQueriesSync } = await rowStore();
  runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `DELETE FROM "${schema.replaceAll('"', '""')}"."skill_co_owners"
               WHERE skill_id = $1 AND user_id = $2`,
        values: [skillId, userId],
      },
    ],
  });
  return { ok: true };
}

/** The marker a guarded catalog write fails with; see buildPrivateSkillUnchangedGuard. */
export const PRIVATE_SKILL_CHANGED = "cinatra.private_skill_changed";

export async function runSkillGuard(queries: Array<{ text: string; values: unknown[] }>): Promise<void> {
  await runRows(() => queries);
}

/**
 * Statements a catalog write runs first, under its own lock (cinatra#6807): the
 * write is aborted unless the skill is still the row that was read (owner,
 * agent, name, description, text) and is still read by its owner alone (access labels, access
 * policy of its own or its package's, co-owners). The row lock also holds back a
 * new co-owner row, which references the skill row, until the write commits.
 */
export function buildPrivateSkillUnchangedGuard(
  schema: string,
  read: { id: string; ownerUserId: string; agentId: string; name: string; content: string; description: string },
): Array<{ text: string; values: unknown[] }> {
  const s = `"${schema.replaceAll('"', '""')}"`;
  return [
    { text: `SELECT id FROM ${s}."skills" WHERE id = $1 FOR UPDATE`, values: [read.id] },
    {
      text:
        `SELECT CASE WHEN EXISTS (` +
        `SELECT 1 FROM ${s}."skills" k ` +
        `CROSS JOIN LATERAL (SELECT k.payload::jsonb AS j) r ` +
        `LEFT JOIN ${s}."skill_packages" p ON p.id = r.j->>'packageId' ` +
        `CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(r.j->'accessPolicy', 'null'::jsonb), p.payload::jsonb->'accessPolicy')->'runListVisibility' AS grants) a ` +
        `WHERE k.id = $1 AND r.j->>'ownerUserId' = $2 AND COALESCE(r.j->>'agentId', '') = $3 AND r.j->>'name' = $4 AND r.j->>'content' = $5 ` +
        `AND COALESCE(r.j->>'description', '') = $6 ` +
        `AND r.j->>'level' = 'personal' AND COALESCE(NULLIF(r.j->>'scope', ''), $2) = $2 ` +
        `AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE jsonb_typeof(a.grants) WHEN 'array' THEN a.grants WHEN 'string' THEN jsonb_build_array(a.grants) ELSE '[]'::jsonb END) g(token) WHERE g.token <> 'owner') ` +
        `AND NOT EXISTS (SELECT 1 FROM ${s}."skill_co_owners" c WHERE c.skill_id = k.id AND c.user_id <> $2)` +
        `) THEN 1 ELSE current_setting('${PRIVATE_SKILL_CHANGED}')::int END AS private_skill_guard`,
      values: [read.id, read.ownerUserId, read.agentId, read.name, read.content, read.description ?? ""],
    },
  ];
}

export function buildSkillAbsentGuard(schema: string, id: string): Array<{ text: string; values: unknown[] }> {
  const s = `"${schema.replaceAll('"', '""')}"`;
  return [{
    text: `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM ${s}."skills" WHERE id = $1) THEN 1 ELSE current_setting('${PRIVATE_SKILL_CHANGED}')::int END AS private_skill_guard`,
    values: [id],
  }];
}

// Override inherited package grants on creation.
export const OWNER_ONLY_SKILL_ACCESS: { accessPolicy: AgentAuthPolicy } = {
  accessPolicy: { runListVisibility: ["owner"], runDataVisibility: ["owner"], runExecuteVisibility: ["owner"], allowRunSharing: false },
};

/** The guard for one catalog write. Read the snapshot it is built from AFTER this call. */
export async function readSkillCatalogUnmovedGuard(): Promise<Array<{ text: string; values: unknown[] }>> {
  const metadata = await import("@/lib/database-metadata");
  const { postgresSchema } = await import("@/lib/database");
  return [metadata.buildSkillCatalogUnmovedGuardQuery(postgresSchema, metadata.readSkillCatalogGenerationTokenInternal())];
}

/** Runs a guarded catalog write again, from a fresh snapshot, while other writers got there first. */
export async function retryWhileSkillCatalogMoves<T>(write: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (err) {
      const { SKILL_CATALOG_MOVED } = await import("@/lib/database-metadata");
      if (!(err instanceof Error && err.message.includes(SKILL_CATALOG_MOVED))) throw err;
      if (attempt >= attempts) {
        throw new Error("The skill was not saved: other skills kept changing while it was being written. Save it again.", { cause: err });
      }
    }
  }
}

/** The answer when the file for a skill's text belongs to another stored skill. */
export const SKILL_FILE_IN_USE = "Another skill uses the same file, so this skill was not changed.";

/** The answer when the place of a skill in the store is not one that a save can write. */
export const SKILL_FILE_NOT_WRITABLE = "The file of this skill cannot be written at its place in the store, so this skill was not changed.";

/** The path with every link followed to its end, also to one that leads to nothing. */
function withoutLinks(filePath: string): string {
  const start = path.resolve(filePath);
  let real = path.parse(start).root;
  const names = start.slice(real.length).split(path.sep);
  for (let links = 0; names.length > 0; ) {
    const next = path.join(real, names.shift()!);
    let target: string | undefined;
    try {
      target = readlinkSync(next);
    } catch {
      // Not a link, or missing.
    }
    if (target === undefined) {
      real = next;
      continue;
    }
    if ((links += 1) > 40) return start;
    const end = path.resolve(real, target);
    real = path.parse(end).root;
    names.unshift(...end.slice(real.length).split(path.sep));
  }
  return real;
}

/**
 * The one check of the place that a save of a stored skill writes, made before
 * the catalog is written, so that a save that cannot write its file changes
 * nothing. Below the store, each folder is a folder or missing, and the file is a
 * regular file or missing: a link is refused, wherever it leads. The file can be
 * written, and no other stored skill has it, by its path, by a link (also to the
 * missing file) or by a hard link. No file is read.
 */
export function assertSkillFileCanBeSaved(skills: readonly PersistedSkill[], skillId: string, filePath: string, storeRoot: string): void {
  const root = path.resolve(storeRoot);
  const stored = path.resolve(filePath);
  if (!stored.startsWith(root + path.sep)) throw new Error(SKILL_FILE_NOT_WRITABLE);
  const realRoot = withoutLinks(root);
  const file = path.join(realRoot, stored.slice(root.length));
  let found: BigIntStats | undefined;
  try {
    let folder = realRoot;
    for (const name of path.relative(realRoot, path.dirname(file)).split(path.sep)) {
      folder = path.join(folder, name);
      const entry = lstatSync(folder, { throwIfNoEntry: false });
      if (!entry) break;
      if (!entry.isDirectory()) throw new Error(SKILL_FILE_NOT_WRITABLE);
    }
    // The path as the save writes it.
    found = lstatSync(stored, { bigint: true, throwIfNoEntry: false });
    if (found && !found.isFile()) throw new Error(SKILL_FILE_NOT_WRITABLE);
    if (found) accessSync(stored, constants.W_OK);
    else {
      let last = path.dirname(stored);
      while (!existsSync(last)) {
        // The store itself can be a link, but not one to nothing.
        if (lstatSync(last, { throwIfNoEntry: false })) throw new Error(SKILL_FILE_NOT_WRITABLE);
        last = path.dirname(last);
      }
      accessSync(last, constants.W_OK | constants.X_OK);
      // Each missing name has to be one that the file system takes.
      for (const name of path.relative(last, stored).split(path.sep)) lstatSync(path.join(last, name), { throwIfNoEntry: false });
    }
  } catch {
    throw new Error(SKILL_FILE_NOT_WRITABLE);
  }
  for (const other of skills) {
    if (other.id === skillId || !other.sourcePath) continue;
    const otherFile = withoutLinks(other.sourcePath);
    let used: BigIntStats | undefined;
    try {
      used = found && lstatSync(otherFile, { bigint: true, throwIfNoEntry: false });
    } catch {
      // A file that cannot be looked at: its path decides.
    }
    if (otherFile === file || (found && used && used.dev === found.dev && used.ino === found.ino)) throw new Error(SKILL_FILE_IN_USE);
  }
}

/**
 * A stored skill with a new text and description, all the rest of its row as it
 * is, and its recorded files for the new revision. The record decides, not the
 * folder: a rollback leaves the folder as it was. Undefined when the file of the
 * skill lies outside the store: such a skill gets a file in the store.
 */
export async function readStoredSkillForEdit(
  stored: PersistedSkill | undefined,
  storeRoot: string,
  edit: { content: string; description?: string },
): Promise<{ skill: PersistedSkill; filePath: string; bundleFiles?: readonly UpsertBundleFile[] } | undefined> {
  const filePath = path.resolve(stored?.sourcePath ?? "");
  if (!stored || path.basename(filePath) !== "SKILL.md" || !filePath.startsWith(path.resolve(storeRoot) + path.sep)) return undefined;
  const { content } = edit;
  const source = stored.source ?? buildSkillSourceForWrite({ ...stored, content });
  const { readCurrentSkillBundleFromDatabase } = await import("@/lib/skill-bundle-store");
  return {
    skill: {
      ...stored,
      content,
      description: edit.description?.trim() || stored.description,
      source: source && { ...source, revision: { ...source.revision, value: computeSkillSourceRevision(content) } },
    },
    filePath,
    bundleFiles: readCurrentSkillBundleFromDatabase(stored.id)?.files,
  };
}

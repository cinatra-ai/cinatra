import "server-only";
import "@/lib/register-connection-ownership-readers";

// Static-bundle lifecycle seeding (manifest-completeness for bundled
// `serverEntry` extensions AND bundled required-in-prod extensions).
//
// The StaticBundleLoader's activation gate is a strict allow-list: a bundled
// `serverEntry` package activates ONLY when a live (active|locked)
// `installed_extension` row exists (see static-bundle-loader.ts). Bundled
// packages have no install pipeline — their bytes ship in the image — so this
// module makes them lifecycle-tracked: at boot (invoked by the loader BEFORE
// its status read) it ensures ONE platform-scoped ANCHOR row per bundled
// serverEntry package, written through the canonical lifecycle primitive.
//
// Required-in-prod packages WITHOUT a serverEntry (skills, artifacts, agents,
// schema-config connectors — 21 of the 33-entry required set today) are
// anchored too: the prod acquisition path (`cinatra setup prod`) materializes
// their SOURCE but inserts no canonical rows, and the extension-closure boot
// gate (extension-closure-boot-gate.ts) fails a prod boot closed when a
// required package has no live row. Anchoring the full bundled required set
// here is what makes that gate's premise true — a violating prod boot is a
// REAL defect (drifted image, row surgery, uninstall tombstone), not a
// bootstrapping gap. Anchors carry the generated manifest's dependency edges
// so the closure scan can actually validate bundled rows (pre-existing anchor
// rows created before this change keep their persisted edges — refreshing
// them is deliberately out of scope; new installs/anchors are complete).
//
// The anchor is the durable "lifecycle-tracked" memory that lets "no row" be
// read unambiguously, and it must NEVER resurrect an operator's
// archive/uninstall decision. Per package:
//   - anchor row exists (any status)   → authoritative lifecycle memory — the
//                                        STATUS is never touched (an archived
//                                        tombstone from `uninstall` stays
//                                        archived; lifecycle-primitive.ts); a
//                                        LIVE anchor's PROVENANCE is refreshed
//                                        when the image's version/digest
//                                        drifted (cinatra#795), so the row
//                                        keeps describing the running image;
//   - a platform-scoped NON-anchor row → ADOPTED as the anchor via
//     exists (the platform identity      `sourceSwitchExtension` (STATUS
//     slot is unique)                    PRESERVED: active stays active,
//                                        archived stays archived) — creating a
//                                        second platform row would violate the
//                                        identity index, and a later uninstall
//                                        of a non-anchor row would hard-delete
//                                        the lifecycle memory;
//   - no rows at all                   → never tracked → seed a LIVE anchor
//                                        (required-in-prod auto-locks in prod);
//   - only non-platform rows, NONE live→ retired before it was anchor-tracked
//                                        → seed the anchor DIRECTLY archived
//                                        (tombstone seed; no live-row window).
//
// WHICH FLEET THE IMAGE CARRIES decides the seed set (engineering#666). The
// image records its fleet at build time and this module reads it through
// `@/lib/bundled-fleet` (fail-soft: anything but a marker that says `dev` reads
// as `required`, so a deployment can never be widened by an unreadable file):
//   - `required` — the road EVERY real deployment takes — seeds exactly the set
//     above and nothing else: bundled serverEntry + bundled required-in-prod +
//     every bundled connector (cinatra#5317: core learns of a connector only
//     from its install record), plus their transitive required closure; and the
//     bundled agents that declare an assistant (cinatra#1927), where that touches
//     no other record and leaves no closure broken.
//   - `dev` — a preview / proof instance, built with the development fleet —
//     ALSO anchors every other record of the image's own manifest, of every
//     kind, so the instance's catalogue knows the packs the instance ships; and
//     for kind `agent` it additionally seeds the `agent_templates` row the
//     chat's run resolver reads, because an `installed_extension` anchor is a
//     different row in a different table and does not satisfy that read. That
//     row is built by the install path's own derivation over the image's own OAS
//     seed (see @cinatra-ai/agents/seed-bundled-agent-template) — never a
//     hand-written template — and is created ONLY for a package this seeder
//     positively established as live this run, so neither an operator's archive
//     decision nor a failed anchor write is papered over by a new write road.
//
// Soft-failing: a per-package failure is logged loudly and never blocks boot —
// the loader's own fail-open path and the post-boot required-set activation
// assertion of the registration cutover are the backstops.

import { findBrokenClosures, isInstallBlockingEdge } from "@cinatra-ai/extensions/dependency-closure";
import type { NormalizedExtensionRecord } from "@cinatra-ai/sdk-extensions";
import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

import {
  STATIC_EXTENSION_RECORDS,
} from "@/lib/generated/extensions.server";

/**
 * The transitive REQUIRED-dependency closure of a seed set, over the bundled
 * registry's dependency edges.
 *
 * The boot closure gate (extension-closure-boot-gate.ts → dependency-closure.ts
 * `findBrokenClosures`/`computeClosure`) fails a prod boot closed when an
 * `active|locked` row holds an INSTALL-BLOCKING edge (a `required`, non-`peer`
 * runtime/install-time edge — `isInstallBlockingEdge`) whose target has no live
 * row. A bundled serverEntry/required-in-prod record is anchored (seeded) and so
 * gets a live row; but its OWN install-blocking targets are not necessarily
 * seeded by the base filter — a target with `serverEntry=null` that is not
 * itself required-in-prod (e.g. a host-only OAuth/UI connector) gets no anchor,
 * so the seeded dependent's edge to it is unsatisfiable and the boot throws.
 *
 * Seeding the transitive install-blocking closure of the seed set closes that
 * gap PRINCIPALLY: every package the boot gate would walk as a required edge
 * from a seeded row is itself anchored, so seeding and the assert agree. We key
 * on the SAME predicate (`isInstallBlockingEdge`) and the SAME edge source
 * (`record.dependencies`, an `ExtensionDependency[]`) the boot gate uses — peer
 * and optional edges are deliberately NOT followed (they are never
 * install/boot-blocking), so this never over-anchors. Cycles are handled (the
 * visited set), and edges to packages outside the bundled registry are ignored
 * (an unbundled target cannot be anchored from here — the boot gate surfaces it
 * the same way regardless).
 */
export function transitiveRequiredClosure(
  seedPackageNames: Iterable<string>,
  records: readonly NormalizedExtensionRecord[],
): Set<string> {
  const byName = new Map(records.map((r) => [r.packageName, r] as const));
  const closure = new Set<string>();
  const stack: string[] = [];
  for (const name of seedPackageNames) {
    if (byName.has(name) && !closure.has(name)) {
      closure.add(name);
      stack.push(name);
    }
  }
  while (stack.length > 0) {
    const rec = byName.get(stack.pop()!);
    if (!rec) continue;
    for (const dep of rec.dependencies ?? []) {
      // Only follow edges the boot closure gate would treat as blocking
      // (required, non-peer). Optional/peer edges never break a boot, so
      // following them would anchor records the gate does not require.
      if (!isInstallBlockingEdge(dep)) continue;
      if (!byName.has(dep.packageName)) continue; // unbundled target — cannot anchor here
      if (closure.has(dep.packageName)) continue; // cycle / already queued
      closure.add(dep.packageName);
      stack.push(dep.packageName);
    }
  }
  return closure;
}

export type StaticBundleLifecycleResult = {
  /** Packages whose anchor was created/adopted live (active, or locked in prod). */
  seededLive: string[];
  /** Packages whose anchor was created/adopted archived (retired state preserved). */
  seededArchived: string[];
  /**
   * LIVE anchor rows whose provenance was refreshed to the image's current
   * version/digest (cinatra#795) — status untouched.
   */
  refreshed: string[];
  /** Packages whose anchor could not be ensured (logged; boot continues). */
  failed: string[];
  /**
   * Packages whose EXISTING live anchor failed its provenance refresh — the
   * package stays anchored (activation unaffected); the row keeps its stale
   * version/digest until a later boot succeeds. Kept apart from `failed`,
   * whose contract is "no anchor could be ensured".
   */
  refreshFailed: string[];
  /**
   * Connector packages whose access DECLARATION (cinatra#951) could not be
   * resolved (invalid bundled cinatra/config.json) or cached — logged loudly;
   * the anchor itself is unaffected but the registration record keeps its
   * previous (possibly null) cached declaration, so the W2 resolver stays on
   * the last-known-good truth rather than a half-validated one.
   */
  accessDeclarationFailed: string[];
  /**
   * Connector packages whose declared connection fields (cinatra#5317) could not
   * be stamped on the install record — logged loudly; the anchor is unaffected
   * and the record keeps its previous value.
   */
  connectionDeclarationFailed: string[];
  assistantDeclarationFailed: string[];
  /**
   * Bundled AGENT packages for which the chat-resolvable `agent_templates` row
   * was created at boot (dev-fleet images only; empty on every required-fleet
   * image, which is every real deployment).
   */
  seededAgentTemplates: string[];
  /**
   * Bundled agent packages whose `agent_templates` row could not be seeded —
   * logged loudly; the anchor row is unaffected, so the package stays
   * lifecycle-tracked and only its chat dispatch is missing.
   */
  agentTemplateFailed: string[];
};

/**
 * Ensure every bundled serverEntry package AND every bundled required-in-prod
 * package has a static-bundle anchor row.
 * Idempotent per package; safe under concurrent boots (an insert race is
 * re-read and treated as benign when an anchor now exists). NOTE: this runs
 * lock-free at boot, before any user-driven lifecycle action can execute in
 * this process (server actions/MCP only serve after boot); a concurrent
 * dispatcher install in ANOTHER process can transiently overwrite an adopted
 * row's provenance when it finalizes — the package stays lifecycle-tracked
 * either way.
 */
export async function ensureStaticBundleLifecycleAnchors(): Promise<StaticBundleLifecycleResult> {
  const result: StaticBundleLifecycleResult = {
    seededLive: [],
    seededArchived: [],
    refreshed: [],
    failed: [],
    refreshFailed: [],
    accessDeclarationFailed: [],
    connectionDeclarationFailed: [],
    assistantDeclarationFailed: [],
    seededAgentTemplates: [],
    agentTemplateFailed: [],
  };

  const { readInstalledExtensionsByPackageName } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  const { installExtensionManifest, sourceSwitchExtension, recordExtensionAccessDeclaration } =
    await import("@cinatra-ai/extensions/lifecycle-primitive");
  const { parseConnectorAccessConfig, resolveAbsentConnectorAccessConfig } = await import(
    "@cinatra-ai/sdk-extensions/access-config"
  );
  const { isStaticBundleAnchorSource, staticBundleAnchorSource } = await import(
    "@cinatra-ai/extensions/static-bundle-anchor"
  );
  const { isPackageRequiredInProd } = await import("@cinatra-ai/extensions/required-in-prod");
  const { isExtensionKind } = await import("@cinatra-ai/extensions/canonical-types");
  const { randomUUID } = await import("node:crypto");

  // Image-recorded bundled digests (cinatra#795) — the `<digest>` half of the
  // bundled identity. Fail-soft empty map on dev boots / read problems (the
  // reader never throws). The digest an anchor row carries must describe
  // EXACTLY the payload the image ships, so a recorded entry is used only when
  // its version AND kind match the generated record for the same tree.
  const { readRecordedBundledDigests } = await import("@/lib/bundled-digests");
  const recordedDigests = readRecordedBundledDigests();
  const digestFor = (rec: (typeof STATIC_EXTENSION_RECORDS)[number]): string | undefined => {
    const entry = recordedDigests.get(rec.packageName);
    if (!entry) return undefined;
    if (entry.version !== (rec.version ?? "0.0.0") || (entry.kind ?? null) !== (rec.kind ?? null)) {
      console.warn(
        `[static-bundle-lifecycle] recorded digest for ${rec.packageName} does not match the ` +
          `generated record (recorded ${entry.kind ?? "?"}@${entry.version}, record ` +
          `${rec.kind ?? "?"}@${rec.version ?? "0.0.0"}) — anchoring without a digest`,
      );
      return undefined;
    }
    return entry.digest;
  };

  // HOST CONFIG READER at boot registration (cinatra#951): resolve a bundled
  // connector's access declaration from the generated record's RAW
  // `accessConfig` pass-through (the SAME bytes the image ships — never a
  // repo-path re-read), through the single SDK validator with INSTALL-surface
  // absence semantics. Non-connector kinds resolve null. A throw is handled
  // per-record below (loud, anchor-preserving, accessDeclarationFailed).
  const resolveRecordAccessDeclaration = (rec: (typeof STATIC_EXTENSION_RECORDS)[number]) => {
    if (rec.kind !== "connector") return null;
    const raw = rec.accessConfig ?? null;
    return raw === null
      ? resolveAbsentConnectorAccessConfig({ packageName: rec.packageName, surface: "install" })
      : parseConnectorAccessConfig(raw, { packageName: rec.packageName });
  };
  type DeclarationShape = {
    formatVersion: number;
    mode: string;
    scope: string;
    source: string;
  };
  const declarationsEqual = (
    a: DeclarationShape | null | undefined,
    b: DeclarationShape | null,
  ): boolean =>
    !!a && !!b && a.formatVersion === b.formatVersion && a.mode === b.mode &&
    a.scope === b.scope && a.source === b.source;
  // Cache the resolved declaration on the registration record when it drifts
  // (once per image change — no per-boot write churn). Best-effort per record:
  // a failure is loud + recorded, never an anchor/boot blocker.
  const ensureDeclarationCached = async (
    rec: (typeof STATIC_EXTENSION_RECORDS)[number],
    rowId: string,
    current: DeclarationShape | null | undefined,
  ): Promise<void> => {
    if (rec.kind !== "connector") return;
    try {
      const resolved = resolveRecordAccessDeclaration(rec);
      if (resolved === null || declarationsEqual(current, resolved)) return;
      await recordExtensionAccessDeclaration(rowId, resolved, {
        actor: { source: "static-bundle-lifecycle" },
        reason: "connector access declaration cache @ boot registration (cinatra#951)",
      });
    } catch (err) {
      result.accessDeclarationFailed.push(rec.packageName);
      console.error(
        `[static-bundle-lifecycle] could not resolve/cache the access declaration for ` +
          `${rec.packageName} — the registration record keeps its previous cached value:`,
        err instanceof Error ? err.message : err,
      );
    }
  };

  // THE DECLARED CONNECTION FIELDS at boot registration (cinatra#5317, step 1):
  // what a built-in connector's own manifest declares about its tools and its
  // connection (the generated map, the SAME bytes the image ships) is stamped on
  // its install record, as the access declaration is above. Written only when it
  // drifted from the row (no per-boot write churn); a failure is loud and never
  // an anchor or boot blocker (the row keeps its previous value).
  const ensureConnectionDeclarationStamped = async (
    rec: (typeof STATIC_EXTENSION_RECORDS)[number],
    rowId: string,
    current: Record<string, unknown> | null | undefined,
  ): Promise<void> => {
    if (rec.kind !== "connector") return;
    try {
      await stampBuiltInConnectionDeclaration(rec.packageName, rowId, current, "boot registration");
    } catch (err) {
      result.connectionDeclarationFailed.push(rec.packageName);
      console.error(
        `[static-bundle-lifecycle] could not stamp the declared connection fields of ` +
          `${rec.packageName} — the install record keeps its previous value:`,
        err instanceof Error ? err.message : err,
      );
    }
  };

  const ensureAssistantDeclarationStamped = async (
    rec: (typeof STATIC_EXTENSION_RECORDS)[number],
    rowId: string,
    current: InstalledExtension["assistantDeclaration"],
  ): Promise<void> => {
    if (rec.kind !== "agent") return;
    try {
      const { packageName } = rec;
      const { GENERATED_ASSISTANT_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
      const { parseAssistantDeclaration } = await import("@cinatra-ai/sdk-extensions/assistant-declaration");
      const declared = Object.hasOwn(generated, packageName)
        ? parseAssistantDeclaration(generated[packageName], { packageName })
        : null;
      if (sameJsonValue(current ?? null, declared)) return;
      const { recordExtensionAssistantDeclaration } = await import("@cinatra-ai/extensions/lifecycle-primitive");
      await recordExtensionAssistantDeclaration(rowId, declared, {
        actor: { source: "static-bundle-lifecycle" },
        reason: "assistant declaration at boot",
      });
    } catch (err) {
      result.assistantDeclarationFailed.push(rec.packageName);
      console.error(`[static-bundle-lifecycle] failed to stamp assistant declaration for ${rec.packageName}`, err);
    }
  };

  // Base seed set: bundled serverEntry packages + bundled required-in-prod
  // packages (unchanged from PR #204) + EVERY bundled connector (cinatra#5317,
  // step 1: core learns of a connector only from its install record, so each
  // built-in connector gets its record at boot, on the production set too).
  const baseSeed = STATIC_EXTENSION_RECORDS.filter(
    (r) =>
      (typeof r.serverEntry === "string" && r.serverEntry.length > 0) ||
      isPackageRequiredInProd(r.packageName) ||
      r.kind === "connector",
  );
  // Transitive REQUIRED-closure seeding: a record is ALSO anchored when it is a
  // required (non-peer, non-optional) dependency — transitively — of any
  // base-seed record. This makes serverEntry-less required targets (e.g. a
  // host-only OAuth connector that a seeded connector requires) get a DB anchor,
  // so the boot closure gate's required edge to them resolves instead of failing
  // closed (fixes the linkedin-oauth-connector boot crash; see PR #204, #253).
  // We follow the SAME install-blocking edge predicate and edge source the boot
  // gate uses, so seeding and the assert agree and nothing is over-anchored.
  // WHICH FLEET THIS IMAGE CARRIES (engineering#666). Fail-soft: absent /
  // malformed / unknown reads as `required`, so the deployment road's seed set
  // is the default AND the fallback.
  const { BUNDLED_FLEET_DEV, readBundledFleet } = await import("@/lib/bundled-fleet");
  const fleet = readBundledFleet();

  // A DEV-FLEET image anchors its WHOLE manifest — every record of every kind
  // the image actually carries — so a preview instance's catalogue knows the
  // packs it ships. A required-fleet image anchors the base seed (every bundled
  // connector included, cinatra#5317) plus its transitive required closure.
  const fleetNames =
    fleet === BUNDLED_FLEET_DEV
      ? new Set(STATIC_EXTENSION_RECORDS.map((r) => r.packageName))
      : transitiveRequiredClosure(
          baseSeed.map((r) => r.packageName),
          STATIC_EXTENSION_RECORDS,
        );
  // THE AGENTS TAKEN FOR THE ASSISTANT THEY DECLARE (cinatra#1927), whatever else
  // they ship, each with its required closure. They are optional, so nothing an
  // operator installed or retired is touched and no start may fail for them:
  //   - an agent without any record is taken when, with it and the missing members
  //     of its closure seeded, the boot closure gate would find nothing broken;
  //   - an agent with a live anchor is taken when the image declares an assistant,
  //     or when the record still holds a declaration the image dropped.
  const closureOf = (packageName: string) => transitiveRequiredClosure([packageName], STATIC_EXTENSION_RECORDS);
  const optionalNames = new Set<string>();
  try {
    const { GENERATED_ASSISTANT_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    const installed = await listInstalledExtensions();
    for (const { packageName, kind } of STATIC_EXTENSION_RECORDS) {
      if (kind !== "agent" || fleetNames.has(packageName)) continue;
      const declares = Object.hasOwn(generated, packageName);
      const own = installed.filter((r) => r.packageName === packageName);
      const anchor = own.find((r) => isStaticBundleAnchorSource(r.source));
      const closure = closureOf(packageName);
      if (anchor) {
        const live = anchor.status === "active" || anchor.status === "locked";
        if (!live || (!declares && !anchor.assistantDeclaration)) continue;
      } else {
        if (!declares || own.length > 0) continue;
        const seeded = STATIC_EXTENSION_RECORDS.filter(
          (r) => closure.has(r.packageName) && !installed.some((row) => row.packageName === r.packageName),
        ).map(
          (r) =>
            ({
              id: r.packageName, packageName: r.packageName, kind: r.kind, version: r.version ?? "0.0.0",
              status: "active", organizationId: null, dependencies: r.dependencies ?? [],
              source: staticBundleAnchorSource(r.packageName, r.version ?? "0.0.0"),
            }) as unknown as InstalledExtension,
        );
        const broken = findBrokenClosures([...installed, ...seeded]).find((b) => b.packageName === packageName);
        if (broken) {
          result.assistantDeclarationFailed.push(packageName);
          console.error(
            `[static-bundle-lifecycle] ${packageName} declares an assistant and gets no record — its required ` +
              `dependencies are not all live: ${[...broken.missingRequired, ...broken.rangeViolations].join(", ")}`,
          );
          continue;
        }
      }
      for (const name of closure) if (!fleetNames.has(name)) optionalNames.add(name);
    }
  } catch (err) {
    console.error(
      "[static-bundle-lifecycle] could not work out which optional agents need a record for the assistant " +
        "they declare — a later boot does it:",
      err instanceof Error ? err.message : err,
    );
  }
  // A dependency comes before its dependent: its closure is the smaller one.
  const records = [
    ...STATIC_EXTENSION_RECORDS.filter((r) => fleetNames.has(r.packageName)),
    ...STATIC_EXTENSION_RECORDS.filter((r) => optionalNames.has(r.packageName)).sort(
      (a, b) => closureOf(a.packageName).size - closureOf(b.packageName).size,
    ),
  ];
  if (records.length === 0) return result;

  // Packages this run POSITIVELY established as live — a live anchor it found,
  // a live platform row it adopted, or an anchor it seeded live. The dev-fleet
  // agent-template seed below runs for these and ONLY these.
  //
  // The set is positive, not a not-live blacklist, because the loop leaves a
  // package's state unestablished on more paths than it declares one: the
  // recovery re-read in the outer catch continues on ANY anchor row it finds
  // (archived tombstones included), and a package whose anchor write failed
  // outright ends the iteration with no row at all. A blacklist records none of
  // those, so a retired or unanchored agent would fall through it and be given
  // a chat-resolvable published template row — resurrecting exactly the
  // operator decision this module must never resurrect. Anything this loop did
  // not prove live is left alone.
  const liveAnchored = new Set<string>();

  const actorOpts = {
    actor: { source: "static-bundle-lifecycle" },
    reason: "static-bundle anchor seed (bundled serverEntry or required-in-prod package)",
  };

  for (const rec of records) {
    try {
      const rows = await readInstalledExtensionsByPackageName(rec.packageName);
      const version = rec.version ?? "0.0.0";
      const digest = digestFor(rec);

      // Already anchored (any status) — the anchor is authoritative lifecycle
      // memory. STATUS is never touched here; but a LIVE anchor's PROVENANCE
      // must keep describing the image actually running (cinatra#795): an
      // image upgrade changes version/payload, and the required-in-prod
      // verifier reads the anchored version. Refresh live rows on real drift
      // only (once per image change, no per-boot write churn); archived
      // TOMBSTONES are historical retirement records — never rewritten.
      const anchored = rows.find((r) => isStaticBundleAnchorSource(r.source));
      if (anchored) {
        if (anchored.status !== "active" && anchored.status !== "locked") continue;
        liveAnchored.add(rec.packageName);
        const src = anchored.source;
        if (!isStaticBundleAnchorSource(src)) continue; // unreachable; narrows the type
        // Keep the cached access declaration current on every live anchor
        // (drift-gated write — see ensureDeclarationCached).
        await ensureDeclarationCached(rec, anchored.id, anchored.accessDeclaration);
        await ensureConnectionDeclarationStamped(rec, anchored.id, anchored.connectorConnectionDeclaration);
        await ensureAssistantDeclarationStamped(rec, anchored.id, anchored.assistantDeclaration);
        const versionDrift = src.version !== version;
        const digestDrift = digest !== undefined && src.digest !== digest;
        if (!versionDrift && !digestDrift) continue;
        // On a version bump with no (matching) recorded digest, the stale
        // digest is DROPPED — a digest describing the previous payload would
        // be a false identity claim. Same version + no recorded digest never
        // reaches here (digestDrift is false), so a known-good digest is
        // never stripped by a mere dev boot.
        const nextDigest = digest ?? (versionDrift ? undefined : src.digest);
        // Refresh failures are handled HERE (refreshFailed) and never fall
        // through to the outer catch: its anchored-row re-read would misread
        // "anchor exists" as a benign insert race and swallow the failure.
        try {
          await sourceSwitchExtension(
            anchored.id,
            staticBundleAnchorSource(rec.packageName, version, nextDigest),
            {
              ...actorOpts,
              liveOnly: true,
              reason: "static-bundle anchor provenance refresh (image version/digest changed)",
            },
          );
          result.refreshed.push(rec.packageName);
        } catch (err) {
          result.refreshFailed.push(rec.packageName);
          console.error(
            `[static-bundle-lifecycle] provenance refresh failed for ${rec.packageName} — the ` +
              `anchor row stays live with stale version/digest until a later boot succeeds:`,
            err instanceof Error ? err.message : err,
          );
        }
        continue;
      }

      if (optionalNames.has(rec.packageName)) {
        // Installed or retired by an operator: the record stays as it is.
        if (rows.length > 0) continue;
        const failed = result.failed.filter((name) => closureOf(rec.packageName).has(name));
        if (failed.length > 0) throw new Error(`required dependencies have no record: ${failed.join(", ")}`);
      }

      const anchorSource = staticBundleAnchorSource(rec.packageName, version, digest);

      // The platform identity slot (owner_level, owner_id, package_name) is
      // UNIQUE for organization_id IS NULL rows — if a platform-scoped row
      // already exists, a second platform row cannot be inserted, and that
      // row IS the package's platform lifecycle state. Adopt it as the anchor
      // (provenance switch only; STATUS PRESERVED — an archived platform row
      // stays archived, so adoption can never resurrect a retired package).
      const platformRow = rows.find((r) => r.ownerLevel === "platform");
      if (platformRow) {
        const live = platformRow.status === "active" || platformRow.status === "locked";
        await sourceSwitchExtension(platformRow.id, anchorSource, {
          ...actorOpts,
          liveOnly: live,
          reason: "static-bundle anchor adoption (existing platform row)",
        });
        await ensureDeclarationCached(rec, platformRow.id, platformRow.accessDeclaration);
        await ensureConnectionDeclarationStamped(rec, platformRow.id, platformRow.connectorConnectionDeclaration);
        if (live) {
          liveAnchored.add(rec.packageName);
          await ensureAssistantDeclarationStamped(rec, platformRow.id, platformRow.assistantDeclaration);
        }
        (live ? result.seededLive : result.seededArchived).push(rec.packageName);
        continue;
      }

      // No platform row. If OTHER rows exist and none are live, the package
      // was retired before it was anchor-tracked — seed the anchor DIRECTLY
      // archived (tombstone seed: no live-row window a concurrent boot could
      // activate, no fallible install-then-archive two-step). Otherwise (no
      // rows at all, or a live non-platform row) seed it live.
      const hasAny = rows.length > 0;
      const hasLive = rows.some((r) => r.status === "active" || r.status === "locked");
      const legacyRetired = hasAny && !hasLive;
      const requiredInProd = isPackageRequiredInProd(rec.packageName);
      if (legacyRetired && requiredInProd) {
        console.warn(
          `[static-bundle-lifecycle] ${rec.packageName} is required-in-prod but retired ` +
            `(rows exist, none live) — anchoring it ARCHIVED to preserve that state; the ` +
            `required-set activation assertion will flag it until it is restored.`,
        );
      }

      const seededId = `iext_${randomUUID().slice(0, 12)}`;
      await installExtensionManifest(
        {
          id: seededId,
          packageName: rec.packageName,
          ownerLevel: "platform",
          ownerId: null,
          organizationId: null,
          kind: isExtensionKind(rec.kind) ? rec.kind : "connector",
          source: anchorSource,
          requiredInProd,
          // Real edges from the generated manifest — the closure boot gate
          // validates bundled rows through these (was: [] — which made the
          // closure scan vacuous for every anchored package).
          dependencies: rec.dependencies ?? [],
          manifestHash: null,
          status: legacyRetired ? "archived" : "active",
        },
        actorOpts,
      );
      await ensureDeclarationCached(rec, seededId, null);
      await ensureConnectionDeclarationStamped(rec, seededId, null);
      if (!legacyRetired) {
        liveAnchored.add(rec.packageName);
        await ensureAssistantDeclarationStamped(rec, seededId, null);
      }
      (legacyRetired ? result.seededArchived : result.seededLive).push(rec.packageName);
    } catch (err) {
      // Concurrent boot may have anchored the package between our read and
      // write — re-read before treating this as a failure.
      try {
        const rows = await readInstalledExtensionsByPackageName(rec.packageName);
        const recovered = rows.find((r) => isStaticBundleAnchorSource(r.source));
        if (recovered) {
          // A concurrent boot won the insert. Establish liveness from the row
          // it actually wrote, by the SAME predicate the main loop uses, so a
          // live agent recovered here is not silently denied its template row;
          // an archived tombstone still establishes nothing.
          if (recovered.status === "active" || recovered.status === "locked") {
            liveAnchored.add(rec.packageName);
            await ensureAssistantDeclarationStamped(rec, recovered.id, recovered.assistantDeclaration);
          }
          continue;
        }
      } catch {
        // fall through to the failure report
      }
      result.failed.push(rec.packageName);
      console.error(
        `[static-bundle-lifecycle] failed to ensure the lifecycle anchor for ${rec.packageName} ` +
          `— without a live row the strict activation gate will skip it:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // ── the chat-resolvable AGENT record, dev-fleet images only ───────────────
  //
  // The run resolver reads `agent_templates` by package name; the anchor rows
  // above are `installed_extension`. On a dev-fleet image both are needed, so
  // every LIVE bundled agent record also gets its template row seeded from the
  // image's own OAS seed through the install path's own derivation. Per-package
  // soft-failing, exactly like the anchors: a package that cannot be seeded is
  // reported and the boot continues.
  if (fleet === BUNDLED_FLEET_DEV) {
    const agentRecords = records.filter(
      (r) => r.kind === "agent" && liveAnchored.has(r.packageName),
    );
    if (agentRecords.length > 0) {
      // The module loads and the seed-directory resolution share ONE error
      // boundary, because they share one outcome: without both, no agent can
      // get a template row this boot. They sit INSIDE the boundary rather than
      // above it so this function keeps the module's soft-failing contract — a
      // rejecting dynamic import (a missing export condition in a traced
      // standalone build, a throwing module initializer) must be reported and
      // must not discard the anchor results already collected above.
      let seeder: typeof import("@cinatra-ai/agents/seed-bundled-agent-template").ensureBundledAgentTemplateRecord | null =
        null;
      let seedDir: string | null = null;
      try {
        ({ ensureBundledAgentTemplateRecord: seeder } = await import(
          "@cinatra-ai/agents/seed-bundled-agent-template"
        ));
        const { resolveRequiredOasSeedDir } = await import("@/lib/required-extension-materialize");
        seedDir = resolveRequiredOasSeedDir().seedDir;
      } catch (err) {
        seeder = null;
        seedDir = null;
        console.error(
          "[static-bundle-lifecycle] the bundled agent-template seeder could not be prepared " +
            "(module load or image OAS seed resolution) — no bundled agent gets its " +
            "chat-resolvable template row this boot; the anchors above are unaffected:",
          err instanceof Error ? err.message : err,
        );
      }
      for (const rec of agentRecords) {
        // The seeder could not be prepared (logged above) — no agent gets a
        // template row this boot; the anchors above are unaffected.
        if (seedDir === null || seeder === null) break;
        try {
          const outcome = await seeder({
            packageName: rec.packageName,
            packageVersion: rec.version ?? "0.0.0",
            seedDir,
          });
          if (outcome.outcome === "created") {
            result.seededAgentTemplates.push(rec.packageName);
          } else if (outcome.outcome === "absent") {
            console.warn(
              `[static-bundle-lifecycle] ${rec.packageName} is a bundled agent but the image's ` +
                `OAS seed carries no package tree for it (${outcome.reason}) — the chat cannot ` +
                `resolve it until the seed carries it`,
            );
          }
        } catch (err) {
          result.agentTemplateFailed.push(rec.packageName);
          console.error(
            `[static-bundle-lifecycle] could not seed the agent template row for ` +
              `${rec.packageName} — it stays anchored, but a chat dispatch will answer ` +
              `"Template not found":`,
            err instanceof Error ? err.message : err,
          );
        }
      }
    }
  }

  if (result.seededAgentTemplates.length > 0) {
    console.info(
      `[static-bundle-lifecycle] seeded the chat-resolvable agent template row for ` +
        `${result.seededAgentTemplates.length} bundled agent(s): ` +
        result.seededAgentTemplates.join(", "),
    );
  }
  if (result.agentTemplateFailed.length > 0) {
    console.error(
      `[static-bundle-lifecycle] ${result.agentTemplateFailed.length} bundled agent(s) have an ` +
        `anchor but NO chat-resolvable template row — a chat dispatch of them answers ` +
        `"Template not found": ${result.agentTemplateFailed.join(", ")}`,
    );
  }

  if (result.seededLive.length > 0 || result.seededArchived.length > 0) {
    console.info(
      `[static-bundle-lifecycle] anchored ${result.seededLive.length + result.seededArchived.length} ` +
        `bundled serverEntry/required-in-prod package(s)` +
        (result.seededLive.length ? ` live: ${result.seededLive.join(", ")}` : "") +
        (result.seededArchived.length ? ` archived: ${result.seededArchived.join(", ")}` : ""),
    );
  }
  if (result.refreshed.length > 0) {
    console.info(
      `[static-bundle-lifecycle] refreshed anchor provenance (image version/digest) for ` +
        `${result.refreshed.length} package(s): ${result.refreshed.join(", ")}`,
    );
  }
  if (result.failed.length > 0) {
    console.error(
      `[static-bundle-lifecycle] ${result.failed.length} bundled serverEntry/required-in-prod ` +
        `package(s) could NOT be anchored — serverEntry packages will be skipped by the strict ` +
        `activation gate unless the status read itself fails open; required-in-prod packages ` +
        `without a live row fail the prod closure boot gate: ${result.failed.join(", ")}`,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// The installed-connector view (cinatra#5317, step 1)
//
// Core learns of a connector only from what is installed, on every installation
// type and road. Readers that need an answer at once (a synchronous check, a
// list on every request) will read this view instead of a list in core: the live
// (`active` | `locked`) installed_extension rows of kind `connector`, each with
// the connection fields its own manifest declares (the
// `connector_connection_declaration` column, stamped at install finalize, at the
// boot registration above and at dev setup). It lives in this module, next to
// the boot registration that gives every built-in connector its record.
//
//   - Loaded at boot by the static-bundle loader, after the anchors above.
//   - Refreshed in this process on every install-record write — install,
//     uninstall, archive, restore, provenance switch, metadata stamp — through
//     the lifecycle primitive's change signal (`onInstalledExtensionChanged`).
//   - Another process does not see that signal: a reader that misses a package
//     reads it through from the database (`readInstalledConnector`).
//
// The owner of a connection key is read here too (`readConnectionKeyDeclarers`,
// `readConnectionKeyOwner`): the installed connector whose manifest declares the
// key in `cinatra.connectionKeys`. That reading takes the install records
// themselves, not the view. Core holds no list of keys.
// ---------------------------------------------------------------------------

/**
 * Stamp what a built-in connector's own manifest declares (the generated map, the
 * bytes this image ships) on its install record, when the record holds anything else.
 */
async function stampBuiltInConnectionDeclaration(
  packageName: string,
  rowId: string,
  current: Record<string, unknown> | null | undefined,
  at: string,
): Promise<void> {
  const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
  const declared = Object.hasOwn(generated, packageName) ? generated[packageName] : null;
  // Compared by value: Postgres hands jsonb keys back in its own order.
  if (sameJsonValue(current ?? null, declared ?? null)) return;
  const { recordExtensionConnectorConnectionDeclaration } = await import(
    "@cinatra-ai/extensions/lifecycle-primitive"
  );
  await recordExtensionConnectorConnectionDeclaration(rowId, declared, {
    actor: { source: "static-bundle-lifecycle" },
    reason: `declared connection fields @ ${at} (cinatra#5317)`,
  });
}

/**
 * A built-in connector that is live again after a restore. The boot registration
 * leaves an archived anchor as it is, so its record can hold no declaration (it
 * was written before the column) or the one of an earlier image. The version a
 * restore brings back is the one this image ships: its declaration is stamped
 * now. `rows` are the package's install records; a package without a live
 * built-in connector anchor is left alone (an install from a registry or an
 * upload is stamped by the install pipeline, which its restore runs again).
 */
export async function stampRestoredBuiltInConnector(rows: readonly InstalledExtension[]): Promise<void> {
  const { isStaticBundleAnchorSource } = await import("@cinatra-ai/extensions/static-bundle-anchor");
  const anchor = rows.find(
    (r) =>
      r.kind === "connector" &&
      (r.status === "active" || r.status === "locked") &&
      isStaticBundleAnchorSource(r.source),
  );
  // A connector this image does not ship has nothing to read a declaration from.
  if (!anchor || !STATIC_EXTENSION_RECORDS.some((r) => r.packageName === anchor.packageName)) return;
  await stampBuiltInConnectionDeclaration(
    anchor.packageName,
    anchor.id,
    anchor.connectorConnectionDeclaration,
    "restore",
  );
}

/** Two JSON values are equal by value, whatever the order of their object keys. */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** One live install record of a connector, as the view holds it. */
export type InstalledConnectorEntry = {
  rowId: string;
  packageName: string;
  version: string;
  status: "active" | "locked";
  ownerLevel: string;
  organizationId: string | null;
  isDefault: boolean;
  /** The fields the connector's own manifest declares; `null` = declares none, or not stamped yet. */
  connectionDeclaration: Record<string, unknown> | null;
};

type ViewState = {
  byPackage: Map<string, InstalledConnectorEntry[]>;
  loaded: boolean;
  /** The tail of the reload queue (see `enqueue`). */
  queue: Promise<void>;
  unsubscribe: (() => void) | null;
};

const VIEW_KEY = Symbol.for("cinatra.installed-connector-view");
type GlobalWithView = typeof globalThis & { [VIEW_KEY]?: ViewState };

function state(): ViewState {
  const g = globalThis as GlobalWithView;
  g[VIEW_KEY] ??= { byPackage: new Map(), loaded: false, queue: Promise.resolve(), unsubscribe: null };
  return g[VIEW_KEY];
}

/** The view's entry of one live connector row; `null` for any other row. */
export function toInstalledConnectorEntry(row: InstalledExtension): InstalledConnectorEntry | null {
  if (row.kind !== "connector") return null;
  if (row.status !== "active" && row.status !== "locked") return null;
  return {
    rowId: row.id,
    packageName: row.packageName,
    version: row.version ?? "0.0.0",
    status: row.status,
    ownerLevel: row.ownerLevel,
    organizationId: row.organizationId,
    isDefault: row.isDefault ?? true,
    connectionDeclaration: row.connectorConnectionDeclaration ?? null,
  };
}

function group(rows: readonly InstalledExtension[]): Map<string, InstalledConnectorEntry[]> {
  const byPackage = new Map<string, InstalledConnectorEntry[]>();
  for (const row of rows) {
    const entry = toInstalledConnectorEntry(row);
    if (!entry) continue;
    const bucket = byPackage.get(entry.packageName);
    if (bucket) bucket.push(entry);
    else byPackage.set(entry.packageName, [entry]);
  }
  return byPackage;
}

async function readAllConnectorRows(): Promise<InstalledExtension[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  return listInstalledExtensions({ kind: "connector" });
}

async function readPackageRows(packageName: string): Promise<InstalledExtension[]> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  return readInstalledExtensionsByPackageName(packageName);
}

/**
 * Every reload of the view runs in ONE queue, in the order it was asked for, so
 * an older read can never land after a newer one (two overlapping reloads of the
 * same package, or a package reload overlapping a full one).
 */
function enqueue(run: () => Promise<void>): Promise<void> {
  const s = state();
  const next = s.queue.then(run, run);
  s.queue = next.catch(() => undefined);
  return next;
}

function reloadAll(): Promise<void> {
  return enqueue(async () => {
    const s = state();
    s.byPackage = group(await readAllConnectorRows());
    s.loaded = true;
  });
}

function reloadPackage(packageName: string): Promise<void> {
  return enqueue(async () => {
    const entries = group(await readPackageRows(packageName)).get(packageName) ?? [];
    const s = state();
    if (entries.length > 0) s.byPackage.set(packageName, entries);
    else s.byPackage.delete(packageName);
  });
}

async function listen(): Promise<void> {
  if (state().unsubscribe) return;
  const { onInstalledExtensionChanged } = await import("@cinatra-ai/extensions/lifecycle-primitive");
  if (state().unsubscribe) return;
  state().unsubscribe = onInstalledExtensionChanged(({ packageName }) => {
    const refresh = packageName === null ? reloadAll() : reloadPackage(packageName);
    refresh.catch((err) =>
      console.warn(
        `[installed-connector-view] refresh after a change of ${packageName ?? "an install record"} failed; ` +
          "the next change or a read-through corrects it:",
        err instanceof Error ? err.message : err,
      ),
    );
  });
}

/**
 * Load the view from the install records and start listening to their changes.
 * Called at boot; safe to call again (it reloads). Throws when the records cannot
 * be read — the caller logs it, and readers then read through.
 */
export async function loadInstalledConnectorView(): Promise<void> {
  await listen();
  await reloadAll();
}

/** Whether the view has been loaded in this process. */
export function isInstalledConnectorViewLoaded(): boolean {
  return state().loaded;
}

/** Every live connector install record of the view (a copy). */
export function listInstalledConnectors(): InstalledConnectorEntry[] {
  return [...state().byPackage.values()].flat().map((e) => ({ ...e }));
}

/** The live install records of one connector package from the view (a copy); `[]` when the view holds none. */
export function getInstalledConnector(packageName: string): InstalledConnectorEntry[] {
  return (state().byPackage.get(packageName) ?? []).map((e) => ({ ...e }));
}

/**
 * The live install records of one connector package, read through from the
 * database when the view holds none (another process may have installed it).
 * A found package joins the view.
 */
export async function readInstalledConnector(packageName: string): Promise<InstalledConnectorEntry[]> {
  const held = getInstalledConnector(packageName);
  if (held.length > 0) return held;
  await reloadPackage(packageName);
  return getInstalledConnector(packageName);
}

/** The connection keys one install record's manifest declares (`cinatra.connectionKeys`); `[]` when it declares none. */
export function declaredConnectionKeys(entry: InstalledConnectorEntry): string[] {
  const keys = entry.connectionDeclaration?.connectionKeys;
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string" && k.length > 0) : [];
}

/** The packages that declare a connection key NOW, read from the install records (never the view). */
export { readConnectionKeyDeclarers } from "@/lib/extension-capabilities-registry";
import { readConnectionKeyDeclarers } from "@/lib/extension-capabilities-registry";

/**
 * The connector package that owns a connection key: the one installed connector
 * whose manifest declares the key in `cinatra.connectionKeys`. `null` when no
 * installed connector declares the key, or when more than one package does: the
 * key has no owner then, and the caller fails closed.
 */
export async function readConnectionKeyOwner(connectorKey: string): Promise<string | null> {
  const declarers = await readConnectionKeyDeclarers(connectorKey);
  return declarers.length === 1 ? declarers[0] : null;
}

/** Test seam: forget the view and stop listening. */
export function __resetInstalledConnectorViewForTests(): void {
  const s = state();
  s.unsubscribe?.();
  (globalThis as GlobalWithView)[VIEW_KEY] = undefined;
}

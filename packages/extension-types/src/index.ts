import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

// ---------------------------------------------------------------------------
// SUPPLIED-PACKAGE PROVENANCE (cinatra#3204 D2) — the content digest, its
// canonical-tree encoding, and the explicit source discriminant that replaces
// the name-shape heuristics.
//
// It lives IN this leaf barrel rather than in a sibling module on purpose: the
// route-graph ratchet counts every first-party module reachable from the locked
// routes, and this barrel is already on all of them. A sibling file would have
// added a module to four locked route graphs to hold ~200 lines of
// dependency-free constants — the leaf package is exactly the right home for
// them, and this keeps the graph pressure at zero.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// SUPPLIED-PACKAGE PROVENANCE + THE CONTENT DIGEST (cinatra#3204 D2).
//
// A package the operator SUPPLIES — an archive they hold, or a repository they
// point at — carries no registry attestation. Its two non-registry source types
// (`local`, `git`) could not carry a digest over the delivered bytes at all:
// `git` recorded a `resolvedSha` and `local` a `resolvedCommitOrTreeHash`,
// and both of those are REVISION identifiers. A revision identifier answers
// "which commit was this taken from"; it does NOT answer "are these the bytes
// that were read, previewed and approved". Those are different questions, and
// only the second one is a trust input.
//
// So this module defines ONE digest, common to both supplied source types:
// `contentDigest`. It is deliberately NOT a Git object id (see
// CONTENT_DIGEST_DISTINCTNESS below), and it is deliberately NOT the store's
// `<digest>` path segment (that is a sha512 over the tarball FRAMING; this is a
// hash over the delivered TREE, so it survives a repack).
//
// This file is the dependency-inversion leaf on purpose: the archive reader
// (packages/agents), the dispatcher (packages/extensions) and the skill router
// (packages/skills) all depend on `@cinatra-ai/extension-types` already, and all
// three must agree on one grammar. It uses WebCrypto only — no node: imports —
// so the browser-side upload reader can compute the SAME digest the server
// verifies.
// ---------------------------------------------------------------------------

/** The digest algorithm. Hex-encoded sha256 over the canonical tree encoding. */
export const CONTENT_DIGEST_ALGORITHM = "sha256" as const;

/**
 * The canonical-tree ENCODING id, written into the hashed byte stream as a
 * domain-separation prefix. Bump it (never mutate the encoding in place) if the
 * framing below ever changes, so a digest computed under one encoding can never
 * be mistaken for a digest computed under another.
 */
export const CONTENT_DIGEST_ENCODING_ID = "cinatra-extension-tree-v1" as const;

/**
 * WHY THIS IS NOT A GIT COMMIT SHA (the issue's explicit requirement):
 *
 *   - a Git commit id hashes a commit OBJECT — tree id, parents, author,
 *     committer, timestamps and message — so two identical trees under two
 *     different commits give two different ids, and a force-pushed tag can move
 *     one commit id onto entirely different content;
 *   - a Git TREE id hashes Git's own tree encoding (mode + name + raw object
 *     ids) and only exists for content that is in a Git object database;
 *   - THIS digest hashes exactly the file paths and file bytes that were
 *     delivered, and nothing else. It is computable from an archive that was
 *     never in Git, it is stable across repacking and re-zipping, and it is
 *     comparable between what a preview read and what an install materialized.
 *
 * That is the property the upload roads need: preview and install must be able
 * to prove they saw the same bytes.
 */
export const CONTENT_DIGEST_DISTINCTNESS =
  "sha256 over the canonical delivered-tree encoding — not a Git commit or tree object id" as const;

/** Hex sha256 output. */
export const CONTENT_DIGEST_RE = /^[0-9a-f]{64}$/;

/** True for a well-formed content digest (hex sha256). */
export function isContentDigest(value: unknown): value is string {
  return typeof value === "string" && CONTENT_DIGEST_RE.test(value);
}

/** One delivered file: its POSIX-relative path and its exact bytes. */
export type ContentDigestEntry = { path: string; bytes: Uint8Array };

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function u64be(n: number): Uint8Array {
  const out = new Uint8Array(8);
  let value = n;
  for (let i = 7; i >= 0; i--) {
    out[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return out;
}

/**
 * THE CANONICAL TREE ENCODING (`cinatra-extension-tree-v1`).
 *
 * Byte stream, in this exact order:
 *
 *   1. the encoding id, UTF-8, followed by one 0x0a;
 *   2. the entry COUNT as an 8-byte big-endian unsigned integer;
 *   3. for each entry, in ascending order of the UTF-8 bytes of its path:
 *        a. the path's byte length as 8-byte big-endian,
 *        b. the path's UTF-8 bytes,
 *        c. the content's byte length as 8-byte big-endian,
 *        d. the content bytes, verbatim.
 *
 * Every field is LENGTH-PREFIXED, so no path or content can be crafted to
 * impersonate a different tree by embedding a separator: the encoding has no
 * separators to embed. Paths sort by their UTF-8 bytes (not by a locale
 * collation), so the ordering is the same in every runtime. Duplicate paths are
 * a refusal, not a merge — a tree that names the same path twice has no single
 * meaning, and silently keeping one of the two is exactly how a preview and an
 * install end up disagreeing.
 */
export function encodeCanonicalTree(entries: readonly ContentDigestEntry[]): Uint8Array {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      throw new Error(
        `[content-digest] the tree names "${entry.path}" more than once — a duplicate path has no single canonical encoding; refusing to digest it.`,
      );
    }
    seen.add(entry.path);
  }

  const sorted = [...entries].sort((a, b) => {
    const ab = utf8(a.path);
    const bb = utf8(b.path);
    const n = Math.min(ab.length, bb.length);
    for (let i = 0; i < n; i++) {
      if (ab[i] !== bb[i]) return ab[i] - bb[i];
    }
    return ab.length - bb.length;
  });

  const chunks: Uint8Array[] = [utf8(`${CONTENT_DIGEST_ENCODING_ID}\n`), u64be(sorted.length)];
  for (const entry of sorted) {
    const pathBytes = utf8(entry.path);
    chunks.push(u64be(pathBytes.length), pathBytes, u64be(entry.bytes.length), entry.bytes);
  }

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/** Hex-encode bytes (lower case). */
function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Compute the content digest over a delivered tree: hex sha256 of
 * `encodeCanonicalTree(entries)`.
 *
 * WebCrypto only, so the same function runs in the upload form's browser bundle
 * and in the host — one implementation, therefore one answer. A host that has no
 * WebCrypto is a refusal, not a fallback to a weaker hash.
 */
export async function computeContentDigest(
  entries: readonly ContentDigestEntry[],
): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "[content-digest] WebCrypto (crypto.subtle) is unavailable — refusing to compute a supplied package's content digest without it.",
    );
  }
  const encoded = encodeCanonicalTree(entries);
  const digest = await subtle.digest("SHA-256", encoded as unknown as ArrayBuffer);
  return toHex(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// EXPLICIT PROVENANCE — the replacement for the name-shape heuristics
// ---------------------------------------------------------------------------

/**
 * A package the operator supplied, with the digest over what was delivered.
 *
 * `local`  — an archive supplied by file. `path` names where the immutable
 *            snapshot was staged; it is NOT an identity (two uploads of the
 *            same bytes stage at two paths and share one `contentDigest`).
 * `git`    — a repository on a git host, pinned to `resolvedSha`. `host` names the
 *            server the reader parsed the link from (a bare host name, with an
 *            optional port); core writes no default for it. The SHA says which
 *            commit was fetched; `contentDigest` says which bytes arrived.
 *
 * `contentDigest` is REQUIRED on both. A supplied source without one cannot be
 * driven through the install pipeline (see the host's supplied entry) — which is
 * the whole point: honest provenance means provenance you can check.
 */
export type SuppliedPackageProvenance =
  | {
      type: "local";
      path: string;
      contentDigest: string;
      /** Carried through when the snapshot came from a working tree that had one. */
      resolvedCommitOrTreeHash?: string;
    }
  | {
      type: "git";
      host: string;
      repo: string;
      ref: string;
      resolvedSha: string;
      contentDigest: string;
      path?: string;
    };

/** Provenance a `PackageRef` may DECLARE — registry, or one of the supplied kinds. */
export type PackageRefProvenance = { type: "verdaccio" } | SuppliedPackageProvenance;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * The grammar of a source host (cinatra#5070): a lowercase DNS name with an
 * optional port, never a scheme, a path or user info. A LITERAL MIRROR of
 * `SOURCE_HOST_RE` in `packages/extensions/src/canonical-types.ts` (parity-tested
 * there) and of the CLI's `HOST_RE` in `extension-source-hosts.mjs`.
 */
export const SOURCE_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?$/;

/**
 * The ONE canonical spelling of a source host (cinatra#5070): lower case, and the
 * default https port dropped (`github.com:443` is `github.com`, as the URL parser
 * reads it). Every writer of a host records this form and every reader that
 * compares two hosts compares this form on both sides.
 */
export function canonicalSourceHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(":443") ? lower.slice(0, -4) : lower;
}

/** True when two recorded hosts name the same endpoint. */
export function sameSourceHost(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && canonicalSourceHost(a) === canonicalSourceHost(b);
}

/** True for a bare host name a git source may carry. */
export function isSourceHost(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && SOURCE_HOST_RE.test(value);
}

/** Structural check for supplied provenance, digest grammar included. */
export function isSuppliedPackageProvenance(value: unknown): value is SuppliedPackageProvenance {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (!isContentDigest(v.contentDigest)) return false;
  if (v.type === "local") return nonEmpty(v.path);
  if (v.type === "git") {
    return isSourceHost(v.host) && nonEmpty(v.repo) && nonEmpty(v.ref) && nonEmpty(v.resolvedSha);
  }
  return false;
}

/** Structural check for any declared ref provenance. */
export function isPackageRefProvenance(value: unknown): value is PackageRefProvenance {
  if (!value || typeof value !== "object") return false;
  if ((value as Record<string, unknown>).type === "verdaccio") return true;
  return isSuppliedPackageProvenance(value);
}

/**
 * The one-line human description of where a package came from. Never says
 * "registry" for a supplied package — provenance is reported as it is, not as
 * the shape the row happens to be stored in.
 */
export function describeSuppliedProvenance(provenance: SuppliedPackageProvenance): string {
  return provenance.type === "local"
    ? `supplied file (content digest ${provenance.contentDigest})`
    : `${provenance.repo} at ${provenance.resolvedSha} (content digest ${provenance.contentDigest})`;
}

// ---------------------------------------------------------------------------
// Public types shared by extension packages for dependency inversion.
// ---------------------------------------------------------------------------

export type PackageRef = {
  registryUrl: string;
  packageName: string;
  version?: string;
  /**
   * EXPLICIT provenance (cinatra#3204 D2). When a caller knows where the
   * package came from it SAYS SO here, and every router downstream switches on
   * this discriminant instead of guessing from the package NAME.
   *
   * The guess it replaces classified a ref as registry-backed when the name was
   * scoped OR a version was present, so a scoped local package — or any local
   * ref carrying a version — was misread as registry-backed. A name is not a
   * source; this field is.
   *
   * Absent means "the caller did not say", and the legacy name-shape fallback
   * still applies for those refs, unchanged. It is a compatibility path, not a
   * discriminator.
   */
  provenance?: PackageRefProvenance;
};

export type ValidationResult = {
  valid: boolean;
  errors?: string[];
};

export type Actor = PrimitiveActorContext;

/**
 * Minimal projection of an `installed_extension` manifest row — the UNIFORM
 * active-gate identity the runtime-discovery dispatcher hands to a kind's
 * reader facet. The full canonical row lives in `@cinatra-ai/extensions`; this
 * leaf type stays dependency-free for the dep-inversion boundary.
 *
 * `status` is the effective lifecycle status; the dispatcher only ever passes
 * rows in the DISCOVERABLE set (`active` | `locked`).
 */
export type ActiveExtensionManifest = {
  id: string;
  packageName: string;
  /** One of the five canonical kinds: agent | connector | artifact | skill | workflow. */
  kind: string;
  ownerLevel: string;
  ownerId: string | null;
  organizationId: string | null;
  status: string;
};

/**
 * The RESOLVED visibility scope a reader facet uses to choose which native rows
 * the actor may see. It is deliberately NOT derived from `Actor`
 * (`PrimitiveActorContext` is an audit/actor envelope, not a membership
 * envelope): the host resolves this from the session + Better Auth + vendor
 * config and passes it into discovery. A missing/empty scope must FAIL CLOSED to
 * public/platform-only visibility — never "all active".
 *
 * The `installed_extension` active gate is only a coarse *lifecycle* candidate
 * set ("is this package/kind live?"); per-kind native readers are the authority
 * for "may this actor see this row?" and apply this scope.
 */
export type ExtensionDiscoveryScope = {
  userId: string | null;
  organizationId: string | null;
  teamIds: string[];
  projectIds?: string[];
  /** npm vendor scope whose private rows the actor may see (e.g. "@acme-private"). */
  vendorScope?: string | null;
  platformRole?: "platform_admin" | "member";
  /**
   * The actor's Better Auth role in their active org. Threaded through so the
   * manifest gate admits an org_owner/org_admin to EVERY row anchored to their
   * org (organization / team / user owner levels) — the catalog/list-side mirror
   * of the P1 evaluator's `hasAdminStandingOverExtension`. Absent ⇒ treated as a
   * plain member (fail closed: no admin standing).
   */
  orgRole?: "org_owner" | "org_admin" | "member";
};

export interface ExtensionTypeHandler {
  typeId: string;
  /** options.destination selects the publish registry ("private" | "public").
   *  The parameter is optional for backward compatibility; implementations
   *  that do not need destination routing can omit it. */
  install(
    ref: PackageRef,
    actor: Actor,
    options?: {
      destination?: "private" | "public";
      /**
       * The PLANNED canonical row anchor (cinatra#2696) the dispatcher already
       * threads. Declared here (cinatra#3204 criterion 16) so a handler may
       * anchor its OWN native row at the scope the operator chose, instead of
       * deriving a second, disagreeing anchor from the actor's active
       * organization. Structural on purpose: this leaf carries no dependency on
       * the canonical-types package that names the tuple.
       */
      rowOwnership?: {
        ownerLevel: string;
        ownerId: string | null;
        organizationId: string | null;
      };
    },
  ): Promise<void>;
  update(ref: PackageRef, actor: Actor): Promise<void>;
  uninstall(ref: PackageRef, actor: Actor): Promise<void>;
  archive(ref: PackageRef, actor: Actor): Promise<void>;
  restore(ref: PackageRef, actor: Actor): Promise<void>;
  validate?(spec: unknown): Promise<ValidationResult>;

  // -------------------------------------------------------------------------
  // Reader facet (true-IoC re-scope).
  //
  // Runtime discovery of "what capabilities are active" flows EXCLUSIVELY
  // through the active-manifest dispatcher → these methods. A kind's native
  // store (agent_templates / skills catalog / object registry / workflow_template)
  // remains the capability authority, but it is read ONLY for the manifests the
  // uniform `installed_extension` gate reports active — never discovered
  // independently (the split-brain guard). `TActive` is the kind's NATIVE
  // descriptor shape (agent template / skill descriptor / object-artifact
  // descriptor / workflow+dashboard descriptor / connector capability set).
  //
  // Optional during the per-kind cutover: a handler that has not yet adopted the
  // facet simply contributes no dynamically-discovered capabilities (its surface
  // stays on the legacy static path until migrated). When every kind implements
  // it and the static lists are deleted, the system is extensible by construction.
  // -------------------------------------------------------------------------

  /**
   * Return this kind's native descriptors that are BOTH visible to `scope` AND
   * lifecycle-live per `manifests` (the coarse status-candidate set). The reader
   * is the VISIBILITY AUTHORITY: it must choose visible rows via the actor's
   * resolved `scope` (e.g. the kind's own vendor/owner-level reader), then keep
   * only those whose package is in the lifecycle-live `manifests` set. It must
   * NOT trust `manifests` for visibility (the manifest gate cannot answer "may
   * this actor see this row").
   */
  listActive?(input: {
    actor: Actor;
    scope: ExtensionDiscoveryScope;
    manifests: ActiveExtensionManifest[];
  }): Promise<unknown[]>;

  /**
   * Archived twin of `listActive` (cinatra#948 — the Installed-extensions
   * management surface lists archived rows for every kind, not just agents).
   * Return this kind's descriptors that are BOTH visible to `scope` AND
   * lifecycle-ARCHIVED per `manifests` (the coarse archived-candidate set,
   * already excluding identities that are still live elsewhere — "live wins").
   * The same visibility-authority contract as `listActive` applies: the reader
   * owns "may this actor see this row"; it must never trust `manifests` for
   * visibility. A kind whose native store retains no archived rows (e.g. the
   * in-memory artifact registry, which deregisters on archive) may fall back to
   * package-level descriptors derived from the scope-visible manifests — that
   * preserves exactly the visibility its `listActive` applies (the shared
   * owner-scope gate), so archived rows are never MORE visible than active ones.
   */
  listArchived?(input: {
    actor: Actor;
    scope: ExtensionDiscoveryScope;
    manifests: ActiveExtensionManifest[];
  }): Promise<unknown[]>;

  /** Return the native descriptor for a single lifecycle-live manifest if it is
   *  visible to `scope`, else null. */
  readActive?(input: {
    actor: Actor;
    scope: ExtensionDiscoveryScope;
    manifest: ActiveExtensionManifest;
  }): Promise<unknown | null>;
}

// ---------------------------------------------------------------------------
// Shared visibility gate for reader facets.
//
// Every kind's reader facet must answer "is this manifest's owner-scope visible
// to the actor?" identically — the manifest gate is a coarse lifecycle-live
// candidate set, and a facet must NOT surface another owner's row just because
// the package name happens to be live somewhere. This leaf-level helper is the
// single source of truth for that rule so connector / artifact / skill / workflow
// readers (whose native catalogs carry no per-owner visibility of their own) all
// gate identically. It FAILS CLOSED: an unknown owner level is never visible.
// ---------------------------------------------------------------------------

/**
 * Does `scope` hold ADMIN STANDING over a manifest owned by `manifestOrgId`?
 * The catalog-side mirror of the P1 evaluator's `hasAdminStandingOverExtension`
 * (`@cinatra-ai/extensions`), expressed purely over the leaf
 * `ExtensionDiscoveryScope` so this package imports no server code:
 *   - a `platform_admin` holds standing over every manifest; and
 *   - an `org_owner`/`org_admin` holds standing over every manifest anchored to
 *     THEIR active org.
 * Keyed on the MANIFEST's own org (not merely the actor's), so it is cross-org
 * safe: an admin of org A never gains standing over an org-B manifest. A manifest
 * with no org (platform/workspace) yields standing only for a platform admin —
 * there is no org to be an admin of (fail closed).
 */
export function scopeHasAdminStandingOverManifest(
  scope: ExtensionDiscoveryScope,
  manifestOrgId: string | null,
): boolean {
  if (scope.platformRole === "platform_admin") return true;
  return (
    manifestOrgId != null &&
    scope.organizationId != null &&
    manifestOrgId === scope.organizationId &&
    (scope.orgRole === "org_owner" || scope.orgRole === "org_admin")
  );
}

/**
 * True iff `manifest`'s owner scope is visible to `scope`.
 *
 * - ADMIN STANDING (checked first): a platform admin, or an org_owner/org_admin
 *   of the manifest's owning org, sees EVERY row of that org regardless of owner
 *   level — so two admins of the same org see the identical catalog. Independent
 *   of the installer pointer / owner level, role-derived (a newly-promoted admin
 *   needs no per-row grant; a demotion reverts it).
 * - `platform` / `workspace`: deployment-wide rows (e.g. bundled, locked
 *   extensions, or the implicit Workspace tier) — visible to every actor.
 * - `organization`: visible only when the actor's active org matches.
 * - `team`: visible only when the actor's active org matches AND the actor
 *   belongs to the owning team.
 * - `user`: visible only to the owning user.
 * - anything else: fail closed (not visible).
 */
export function manifestVisibleToScope(
  manifest: ActiveExtensionManifest,
  scope: ExtensionDiscoveryScope,
): boolean {
  // platform_admin sees every row (mirrors the P1 evaluator's isPlatformAdmin
  // short-circuit, which admits platform admins ahead of every tier check).
  if (scope.platformRole === "platform_admin") return true;

  // org_owner/org_admin standing over the manifest's OWN org. Applied ONLY
  // inside the org-anchored owner levels below (team / user) — an unknown or
  // corrupt owner level stays fail-closed even for an admin (the default case).
  // For `organization` rows the standing is redundant (every same-org member
  // already sees them), so the org-match branch carries it.
  const orgAdminStanding = scopeHasAdminStandingOverManifest(
    scope,
    manifest.organizationId,
  );

  switch (manifest.ownerLevel) {
    case "platform":
    case "workspace":
      // Deployment-wide. The Workspace tier is the implicit platform-instance
      // level (no per-row owner); platform rows are the bundled/locked set.
      return true;
    case "organization":
      return (
        manifest.organizationId != null &&
        scope.organizationId != null &&
        manifest.organizationId === scope.organizationId
      );
    case "team":
      return (
        orgAdminStanding ||
        (manifest.organizationId != null &&
          scope.organizationId != null &&
          manifest.organizationId === scope.organizationId &&
          manifest.ownerId != null &&
          scope.teamIds.includes(manifest.ownerId))
      );
    case "user":
      return (
        orgAdminStanding ||
        (manifest.ownerId != null &&
          scope.userId != null &&
          manifest.ownerId === scope.userId)
      );
    default:
      return false;
  }
}

/**
 * The set of package names from `manifests` that are visible to `scope`. Reader
 * facets intersect their native catalog against this set so a row is surfaced
 * only when it is BOTH lifecycle-live (in `manifests`) AND owner-visible.
 */
export function visibleManifestPackageNames(
  manifests: ActiveExtensionManifest[],
  scope: ExtensionDiscoveryScope,
): Set<string> {
  const names = new Set<string>();
  for (const manifest of manifests) {
    if (manifestVisibleToScope(manifest, scope)) {
      names.add(manifest.packageName);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Skill ROLE — the manifest-carried cinatra semantics (cinatra#2089, epic
// #2086 S2).
//
// An Anthropic-clean `SKILL.md` carries only Anthropic-valid frontmatter, so
// every cinatra semantic that used to live there moves to the extension
// manifest. The role is the first of them and the one the injection contract
// (S4, cinatra#2091) binds to:
//
//   - `injectable` — a knowledge/behaviour skill. Counts toward the hard
//     injection cap and is eligible for upload to a provider.
//   - `matcher`    — consumed by artifact/agent MATCHING, never injected as
//     prose into a run.
//   - `internal`   — pipeline-consumed (e.g. the HITL prompt drive core reads
//     by path). NEVER injected, NEVER uploaded.
//
// Declared as `cinatra.skillRole` on a `kind:"skill"` package. The shared
// packaging verdict rejects any other value at CI, store install and publish.
// ---------------------------------------------------------------------------

/** The three roles a skill extension may declare. */
export const SKILL_EXTENSION_ROLES = ["injectable", "matcher", "internal"] as const;

export type SkillExtensionRole = (typeof SKILL_EXTENSION_ROLES)[number];

/**
 * Resolve a skill extension's role from its `cinatra` manifest block.
 *
 * DEFAULT is `injectable`: a skill extension exists to be used by a run, and
 * defaulting to the most restricted role would silently stop today's skills
 * from being delivered. The two restricted roles are opt-in and explicit.
 *
 * TRANSITIONAL: the pre-S2 convention was a boolean `internal: true` on the
 * manifest. That flag is honoured as `internal` so a package that has not yet
 * migrated keeps its meaning; an explicit `skillRole` always wins. (The
 * `chat-hitl-prompt-drive` bundle that motivated the flag now ships in
 * `@cinatra-ai/hitl-prompt-drive-skill` with an explicit
 * `skillRole:"internal"` and is consumed by capability, not by path —
 * cinatra#2090 S3.)
 *
 * An UNKNOWN `skillRole` value resolves to `null` — the caller decides, and the
 * packaging verdict has already refused such a package at every install and
 * publish point, so a null here means a manifest that bypassed the gate.
 */
export function resolveSkillExtensionRole(
  cinatra: Record<string, unknown> | null | undefined,
): SkillExtensionRole | null {
  if (!cinatra || typeof cinatra !== "object") return "injectable";
  const declared = (cinatra as { skillRole?: unknown }).skillRole;
  if (typeof declared === "string") {
    return (SKILL_EXTENSION_ROLES as readonly string[]).includes(declared)
      ? (declared as SkillExtensionRole)
      : null;
  }
  if (declared !== undefined) return null;
  if ((cinatra as { internal?: unknown }).internal === true) return "internal";
  return "injectable";
}

// ---------------------------------------------------------------------------
// THE SUPPLIED-PACKAGE TREE (cinatra#3204 D3, generalized in leg 2) — ONE kind
// resolution, shared by every road a supplied package can arrive on.
//
// The archive reader (packages/agents) read a ZIP; the repository intake
// (packages/skills) reads a Git tree. Neither of those differences reaches the
// question they both have to answer, which is: what does this package SAY it
// is, does it actually carry what that kind needs, and what exactly was
// delivered? That question has one answer, so it has one implementation, and it
// lives here — in the leaf both packages already depend on — rather than being
// re-typed on each road, where the two copies would drift the first time a kind
// is added.
//
// A road supplies only two things: the delivered entries, and the NOUN it wants
// its refusals to use ("archive" for an upload, "repository" for a Git tree), so
// an operator is told what they actually handed over.
// ---------------------------------------------------------------------------

/**
 * The intake caps. They are generous for a real extension package and ruinous
 * for a decompression bomb or a repository somebody pointed at a mirror of the
 * Linux kernel. Both roads enforce THESE numbers: a cap that is only enforced on
 * one road is not a cap, it is a suggestion with a second door.
 */
export const MAX_SUPPLIED_TREE_ENTRIES = 20_000;
export const MAX_SUPPLIED_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_SUPPLIED_TREE_BYTES = 128 * 1024 * 1024;

/**
 * Refuse an entry name that could write outside the extraction root.
 *
 * Three shapes, all refused: an ABSOLUTE path (`/etc/...`, or a Windows drive
 * or UNC path), any `..` PATH SEGMENT, and a BACKSLASH anywhere. The backslash
 * rule is not paranoia about Windows — it is that a name containing one is
 * ambiguous about where its segments divide, and an ambiguous path is exactly
 * what a traversal check has to be certain about.
 *
 * `rootNoun` only names the root in the refusal text. It changes no rule: the
 * repository road and the archive road refuse exactly the same names.
 */
export function suppliedEntryNameRefusal(name: string, rootNoun = "archive"): string | null {
  if (name.length === 0) return "an entry with an empty name";
  if (name.includes("\\")) {
    return `entry "${name}" contains a backslash, so where its path segments divide is ambiguous`;
  }
  if (name.startsWith("/") || /^[A-Za-z]:[/]/.test(name)) {
    return `entry "${name}" is an absolute path`;
  }
  if (name.split("/").some((segment) => segment === "..")) {
    return `entry "${name}" traverses out of the ${rootNoun} root`;
  }
  return null;
}

/**
 * The four kinds the product can actually install. `workflow` is NOT among them:
 * its host handler was removed and the literal survives in the canonical union
 * only until the in-app consumer narrowing completes, so accepting a workflow
 * package here would promise an install that has nowhere to go. It is refused BY
 * NAME rather than falling into the "unknown kind" bucket, because "we retired
 * this" and "we have never heard of this" are different things to be told.
 */
export const SUPPLIED_PACKAGE_KINDS = ["agent", "skill", "connector", "artifact"] as const;
export type SuppliedPackageKind = (typeof SUPPLIED_PACKAGE_KINDS)[number];

/** The retired kinds, refused by name. */
export const RETIRED_SUPPLIED_PACKAGE_KINDS: readonly string[] = ["workflow"];

/** The manifest fields the kind resolution reads. Nothing else is interpreted. */
export type SuppliedPackageManifest = {
  name?: unknown;
  version?: unknown;
  cinatra?: {
    kind?: unknown;
    entrypoint?: unknown;
    uiSurface?: unknown;
    serverEntry?: unknown;
    /**
     * An artifact's inline declaration. Read for PRESENCE only — the artifact
     * handler's own `validate()` parses it against the descriptor schema, and
     * that division is deliberate.
     */
    artifact?: unknown;
  };
};

export type ResolvedSuppliedPackageTree = {
  /** The kind the package DECLARED and whose payload was found. */
  kind: SuppliedPackageKind;
  /** The declared package name, validated against the delivered contents. */
  packageName: string;
  /** The declared version. */
  version: string;
  /** package.json text (always present — a supplied package must declare itself). */
  packageJson: string;
  /**
   * The payload this kind requires, by delivery-relative path. Which paths those
   * are is the kind's own business (see resolveSuppliedKindPayload); the
   * reader's job is to prove they are THERE, not to interpret them.
   */
  payload: Map<string, string>;
  /** The content digest over the delivered tree (cinatra#3204 D2). */
  contentDigest: string;
  /** The single top-level folder that was stripped, or null. */
  strippedPrefix: string | null;
  /**
   * EXACTLY the entries the digest was computed over, prefix stripped. A road
   * that goes on to pack these bytes packs THIS map, so the digest it declared
   * and the tree it delivered cannot be two different things.
   */
  deliveredEntries: Map<string, Uint8Array>;
};

/** How a road wants its refusals worded. It changes no rule. */
export type SuppliedTreeSubject = {
  /** "archive", "repository" — the noun in `Invalid <noun>: ...`. */
  noun: string;
  /** How an EMPTY delivery is described. */
  emptyDescription: string;
};

export const SUPPLIED_ARCHIVE_SUBJECT: SuppliedTreeSubject = {
  noun: "archive",
  emptyDescription: "the ZIP file contains no files",
};

export const SUPPLIED_REPOSITORY_SUBJECT: SuppliedTreeSubject = {
  noun: "repository",
  emptyDescription: "the repository tree contains no files",
};

/** The one file that holds an agent package's definition (cinatra#4920). */
export const AGENT_DEFINITION_PATH = "cinatra/oas.json";

/**
 * Resolve the payload a KIND requires, or say what is missing.
 *
 * Each kind's requirement is the one its own installer already depends on, so a
 * package that resolves here is a package that has what the install road will
 * later look for — and a package that does not is refused at intake instead of
 * halfway through an install:
 *
 *   agent     — the OAS Flow document `cinatra/oas.json`, and no other file:
 *               a `cinatra.entrypoint` may name only that file, and a root
 *               `agent.json` is not read (cinatra#4920).
 *   skill     — at least one `SKILL.md` (the catalog is built from these).
 *   connector — the declared `cinatra.serverEntry` (the module the pipeline
 *               later hot-loads; its presence is checkable, and checking it is
 *               NOT running it).
 *   artifact  — the inline `cinatra.artifact` block in package.json, which is
 *               the one place the artifact installer ever reads. A DECLARED
 *               `cinatra.entrypoint` is still resolved FIRST and still
 *               strictly (a named file the delivery does not carry is refused
 *               by name), and the conventional `cinatra/artifact.json` stays a
 *               valid alternative.
 */
export function resolveSuppliedKindPayload(
  kind: SuppliedPackageKind,
  pkg: SuppliedPackageManifest,
  get: (name: string) => string | undefined,
  names: readonly string[],
): { payload: Map<string, string> } | { missing: string } {
  const payload = new Map<string, string>();
  const norm = (p: string) => p.replace(/^\.\//, "");
  const entrypoint = typeof pkg.cinatra?.entrypoint === "string" ? norm(pkg.cinatra.entrypoint) : null;

  if (kind === "agent") {
    if (entrypoint) {
      // cinatra#4920: an agent's definition is cinatra/oas.json and nothing else.
      // The install road reads only that file, so a package whose entrypoint names
      // another file would pass intake and fail at install; it is refused here.
      if (entrypoint !== AGENT_DEFINITION_PATH) {
        return {
          missing: `${AGENT_DEFINITION_PATH} as the agent definition: package.json "cinatra.entrypoint" names "${entrypoint}", and an agent definition is ${AGENT_DEFINITION_PATH} only`,
        };
      }
      const doc = get(entrypoint);
      if (doc === undefined) {
        return { missing: `the entrypoint "${entrypoint}" that package.json names` };
      }
      payload.set(entrypoint, doc);
      return { payload };
    }
    const conventional = get("cinatra/oas.json");
    if (conventional !== undefined) {
      payload.set("cinatra/oas.json", conventional);
      return { payload };
    }
    return {
      missing:
        'an OAS Flow document: put the agent definition in cinatra/oas.json (a package.json "cinatra.entrypoint" may name only that file); a root agent.json is no longer read',
    };
  }

  if (kind === "skill") {
    let found = false;
    for (const name of names) {
      if (name === "SKILL.md" || name.endsWith("/SKILL.md")) {
        const text = get(name);
        if (text !== undefined) {
          payload.set(name, text);
          found = true;
        }
      }
    }
    return found ? { payload } : { missing: "a SKILL.md" };
  }

  if (kind === "connector") {
    const serverEntry = typeof pkg.cinatra?.serverEntry === "string" ? norm(pkg.cinatra.serverEntry) : null;
    if (!serverEntry) {
      return { missing: 'a package.json "cinatra.serverEntry"' };
    }
    const serverModule = get(serverEntry);
    if (serverModule === undefined) {
      return { missing: `the serverEntry "${serverEntry}" that package.json names` };
    }
    // READ, never run. The module's TEXT is carried so the caller can show what
    // the package ships; nothing imports or evaluates it here.
    payload.set(serverEntry, serverModule);
    return { payload };
  }

  // artifact — resolved in a FIXED order, chosen so no rule already enforced
  // here is weakened.
  //
  // (a) A DECLARED entrypoint must still resolve, and is still refused BY NAME
  //     when the delivery does not carry it: a package that names a file and
  //     does not ship it is lying whatever else it declares. DECLARED means
  //     declared as a string at all — an empty or "./" entrypoint normalises to
  //     "" and is still refused by name here, exactly as before this change,
  //     rather than falling through to a form the package did not declare.
  if (entrypoint !== null) {
    const declaredDescriptor = get(entrypoint);
    if (declaredDescriptor === undefined) {
      return { missing: `the entrypoint "${entrypoint}" that package.json names` };
    }
    payload.set(entrypoint, declaredDescriptor);
    return { payload };
  }
  // (b) Otherwise the inline `cinatra.artifact` block IS the declaration, which
  //     is what the install road reads and the only place it looks (the artifact
  //     handler's validate() and the post-finalization type registration both
  //     key on it). Presence is proven here; the schema stays the handler's
  //     business. The payload carries package.json's own text under its own
  //     path — the truthful location of the declaration, and a file the content
  //     digest already covers.
  const manifestText = get("package.json");
  if (pkg.cinatra?.artifact != null && manifestText !== undefined) {
    payload.set("package.json", manifestText);
    return { payload };
  }
  // (c) Otherwise the conventional descriptor file, exactly as before.
  const conventionalDescriptor = get("cinatra/artifact.json");
  if (conventionalDescriptor !== undefined) {
    payload.set("cinatra/artifact.json", conventionalDescriptor);
    return { payload };
  }
  // (d) Otherwise the package declares a kind whose declaration it does not
  //     carry in ANY of the three accepted forms, named inline block first.
  return {
    missing:
      'an artifact declaration (a package.json "cinatra.artifact" block, a package.json "cinatra.entrypoint", or a cinatra/artifact.json)',
  };
}

/**
 * Read a SUPPLIED package tree of ANY of the four live kinds, from ANY road.
 *
 * The reader does not decide in advance what the delivery must be: it reads what
 * the package SAYS it is and then proves the package actually contains what that
 * kind needs. A package declaring a kind whose payload is absent is refused
 * naming both — what was declared and what was not found — because "invalid
 * package" tells an operator nothing they can act on.
 *
 * REFUSALS, each by name: no declared kind; an unknown kind; a retired kind; a
 * missing or unparseable package.json; a missing `name` or `version`; a name
 * that disagrees with the delivery's own top-level folder; and the kind's
 * missing payload. Every one of them happens before anything is written
 * anywhere — this function has no filesystem, no network and no execution, so a
 * refusal here cannot have left a trace.
 */
export async function resolveSuppliedPackageTree(
  entries: Map<string, Uint8Array>,
  subject: SuppliedTreeSubject = SUPPLIED_ARCHIVE_SUBJECT,
): Promise<ResolvedSuppliedPackageTree> {
  const { noun } = subject;
  if (entries.size === 0) {
    throw new Error(`Invalid ${noun}: ${subject.emptyDescription}.`);
  }

  // Single top-level folder tolerance. Both roads decide it the same way, so
  // both agree about what "the root" means.
  const topSegments = new Set<string>();
  for (const name of entries.keys()) {
    const slash = name.indexOf("/");
    topSegments.add(slash < 0 ? "" : name.slice(0, slash));
  }
  let strippedPrefix: string | null = null;
  if (topSegments.size === 1) {
    const [segment] = topSegments;
    if (segment !== "" && entries.has(`${segment}/package.json`)) strippedPrefix = segment;
  }
  const prefix = strippedPrefix === null ? "" : `${strippedPrefix}/`;

  assertPackageJsonSize(entries.get(`${prefix}package.json`));

  const td = new TextDecoder("utf-8");
  const deliveredEntries = new Map<string, Uint8Array>();
  const files = new Map<string, string>();
  const names: string[] = [];
  for (const [name, bytes] of entries) {
    if (prefix !== "" && !name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    if (rel.length === 0) continue;
    deliveredEntries.set(rel, bytes);
    files.set(rel, td.decode(bytes));
    names.push(rel);
  }
  const get = (name: string) => files.get(name);

  const packageJson = get("package.json");
  if (packageJson === undefined) {
    throw new Error(
      `Invalid ${noun}: no package.json found. A supplied extension package must declare itself.`,
    );
  }
  let pkg: SuppliedPackageManifest;
  try {
    pkg = JSON.parse(packageJson) as SuppliedPackageManifest;
  } catch {
    throw new Error(`Invalid ${noun}: package.json is not valid JSON.`);
  }

  // KIND. Undeclared, retired and unknown are three different refusals, and each
  // says what is accepted.
  const accepted = SUPPLIED_PACKAGE_KINDS.join(", ");
  const declaredKind = pkg.cinatra?.kind;
  if (declaredKind === undefined || declaredKind === null || declaredKind === "") {
    throw new Error(
      `Invalid ${noun}: package.json declares no cinatra.kind. Accepted kinds are ${accepted}.`,
    );
  }
  if (typeof declaredKind !== "string") {
    throw new Error(
      `Invalid ${noun}: package.json declares a non-string cinatra.kind. Accepted kinds are ${accepted}.`,
    );
  }
  if (RETIRED_SUPPLIED_PACKAGE_KINDS.includes(declaredKind)) {
    throw new Error(
      `Invalid ${noun}: "${declaredKind}" is a retired extension kind and cannot be installed. Accepted kinds are ${accepted}.`,
    );
  }
  if (!(SUPPLIED_PACKAGE_KINDS as readonly string[]).includes(declaredKind)) {
    throw new Error(
      `Invalid ${noun}: "${declaredKind}" is not an extension kind this product installs. Accepted kinds are ${accepted}.`,
    );
  }
  const kind = declaredKind as SuppliedPackageKind;

  // IDENTITY: name and version must be declared, and the name must agree with
  // the delivery's own top-level folder when it has one. A package whose folder
  // says one thing and whose manifest says another is refused rather than
  // silently believed, because whichever of the two a later step trusts, the
  // other one was a lie.
  const packageName = typeof pkg.name === "string" ? pkg.name.trim() : "";
  const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
  if (packageName === "") {
    throw new Error(`Invalid ${noun}: package.json declares no name.`);
  }
  if (version === "") {
    throw new Error(`Invalid ${noun}: package.json for "${packageName}" declares no version.`);
  }
  if (strippedPrefix !== null) {
    const unscoped = packageName.includes("/") ? packageName.slice(packageName.indexOf("/") + 1) : packageName;
    if (strippedPrefix !== packageName && strippedPrefix !== unscoped) {
      throw new Error(
        `Invalid ${noun}: package.json declares the name "${packageName}", but the ${noun}'s top-level folder is "${strippedPrefix}".`,
      );
    }
  }

  // PAYLOAD (and the cross-kind smuggling case): a payload of kind A that
  // DECLARES kind B is refused here, because kind B's required payload is not
  // the one the delivery carries.
  const resolved = resolveSuppliedKindPayload(kind, pkg, get, names);
  if ("missing" in resolved) {
    throw new Error(
      `Invalid ${noun}: this package declares kind "${kind}" but does not contain ${resolved.missing}.`,
    );
  }

  // CONTENT DIGEST over the DELIVERED tree — the same encoding the canonical row
  // records and the install pipeline re-verifies. Computed over the bytes as
  // they arrived (prefix stripped, so the same package delivered under a
  // different folder name gives the same digest).
  const digestEntries: ContentDigestEntry[] = [];
  for (const [path, bytes] of deliveredEntries) digestEntries.push({ path, bytes });
  const contentDigest = await computeContentDigest(digestEntries);

  return {
    kind,
    packageName,
    version,
    packageJson,
    payload: resolved.payload,
    contentDigest,
    strippedPrefix,
    deliveredEntries,
  };
}

// ---------------------------------------------------------------------------
// Declared license (cinatra#6986): every road reads the same value and carries
// the same license files. Any type of license is accepted; only a missing one
// is refused (packages/extensions/src/license-detection.ts).
// ---------------------------------------------------------------------------

/** Above this many characters a declaration is unclear, whatever it holds. */
export const MAX_LICENSE_DECLARATION_LENGTH = 1000;

/** A package.json above this size is refused, not cut and not accepted unread. */
export const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
export const PACKAGE_JSON_TOO_LARGE =
  "The package.json is larger than 1 MiB, so its license is not read. Make the file smaller.";

/** Each road calls this with the raw file, before it parses it and before it writes one of its own. */
export function assertPackageJsonSize(raw: { length: number } | null | undefined): void {
  if (raw && raw.length > MAX_PACKAGE_JSON_BYTES) throw new Error(PACKAGE_JSON_TOO_LARGE);
}

/** Root files that count as the license text of a package (compared without regard to case). */
export const LICENSE_TEXT_FILE_NAMES: readonly string[] = ["license", "license.md", "license.txt", "copying"];

/** Does the text hold a character a person can see? Spaces, controls, invisible characters and lone marks do not count. */
export function hasVisibleText(text: string): boolean {
  return /[^\p{Z}\p{C}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

/**
 * The license a package.json declares, trimmed, or "" when it declares none.
 * Reads the `license` string, the deprecated object form (`{"type":"MIT"}`) and
 * the deprecated array; several entries of an array are a choice, which npm
 * writes as `(MIT OR Apache-2.0)`.
 */
export function readDeclaredLicense(packageJson: unknown): string {
  if (packageJson === null || typeof packageJson !== "object") return "";
  const pkg = packageJson as { license?: unknown; licenses?: unknown };
  const raw = pkg.license ?? pkg.licenses;
  const nameOf = (entry: unknown): string => {
    const name = entry !== null && typeof entry === "object" ? (entry as { type?: unknown }).type : entry;
    if (typeof name !== "string" || !hasVisibleText(name)) return "";
    // The length is judged as declared: a value above the limit is handed on untouched.
    return name.length > MAX_LICENSE_DECLARATION_LENGTH ? name : name.trim();
  };
  if (!Array.isArray(raw)) return nameOf(raw);
  const names = raw.map(nameOf).filter((name) => name !== "");
  return names.length > 1 ? `(${names.join(" OR ")})` : (names[0] ?? "");
}

/**
 * The file a `SEE LICENSE IN <file>` declaration names, as npm describes it: a
 * file at the top level of the package. Everything after IN is the name, taken
 * whole. `undefined`: the declaration has another form. `null`: it names no
 * file that may be a license text (none, one with a folder in its name, an env
 * file, or a file with a meaning of its own).
 */
export function licenseFileNamedBy(declared: string): string | null | undefined {
  if (declared.length > MAX_LICENSE_DECLARATION_LENGTH) return undefined;
  let rest = declared.trim();
  for (const words of [["see"], ["license", "licence"], ["in"]]) {
    const word = words.find((candidate) => rest.toLowerCase().startsWith(candidate));
    if (word === undefined || /[\p{L}\p{N}]/u.test(rest.charAt(word.length))) return undefined;
    rest = rest.slice(word.length).trimStart();
  }
  const quoted = ["<>", '""', "''"].some((pair) => rest.length > 2 && rest[0] === pair[0] && rest.endsWith(pair[1]));
  let file = quoted ? rest.slice(1, -1).trim() : rest;
  if (file.startsWith("./")) file = file.slice(2);
  if (file === "" || file === "." || file === ".." || /[\\/\p{C}]/u.test(file)) return null;
  const name = file.toLowerCase();
  return name.startsWith(".env") || ["package.json", "manifest.json", "agent.json"].includes(name) ? null : file;
}

/** npm's word for "no license is granted": the terms stand in a license text of the package. */
export function isUnlicensed(declared: string): boolean {
  return ["unlicensed", "unlicenced"].includes(declared.toLowerCase());
}

/**
 * The root files that may hold the license text, at most eight: a package can
 * carry many spellings of one name, and each is read.
 */
export function licenseTextFileNames(rootNames: Iterable<string>): string[] {
  return [...new Set(rootNames)].filter((name) => LICENSE_TEXT_FILE_NAMES.includes(name.toLowerCase())).sort().slice(0, 8);
}

/** The license files among a package's root files: the well-known ones, and the one its declaration names. */
export function packageLicenseFileNames(rootNames: Iterable<string>, packageJson: unknown): string[] {
  const present = [...rootNames];
  const named = licenseFileNamedBy(readDeclaredLicense(packageJson));
  const others = present.filter((name) => name === ".spdx" || name === named);
  return [...new Set([...licenseTextFileNames(present), ...others])];
}

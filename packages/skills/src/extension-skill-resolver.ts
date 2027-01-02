import "server-only";

// Generic, install/uninstall-aware skill registration.
//
// Before this module, every prod consumer of an extension's skill (blog
// generation, the chat runner, skill-prefill) carried its OWN hardcoded
// "self-heal": a literal skill-id list, a literal `@cinatra-ai/<pkg>` package
// name, and literal `extensions/<vendor>/<pkg>/skills/<slug>/SKILL.md` candidate
// paths, then called `registerExtensionSkill` to push the SKILL.md body into the
// `cinatra.skills` catalog. That is exactly the static extension-INSTANCE
// coupling the `core-extension-instance-coupling-ban` gate exists to kill: core
// naming a specific extension by package + on-disk path.
//
// The reason those self-heals existed: the generic boot scan
// (`loadAllSkillPackagesAtBoot`) is DEV-ONLY (gated on
// `CINATRA_RUNTIME_MODE==="development"`), so in prod nothing populated the
// skill BODY in the catalog until each consumer registered it on demand.
//
// This module replaces all of them with ONE generic, kind-agnostic, prod-safe,
// idempotent lazy resolver. A caller names either:
//   - a stable, package-OWNED capability key (e.g. `blog.generate-ideas`), which
//     the resolver maps to the active extension declaring it via
//     `cinatra.capabilities` in that extension's package.json — so core never
//     names the extension, its package, or its disk path; or
//   - a concrete skillId, which the resolver locates by deriving each active
//     skill extension's skill-ids and matching.
//
// Discovery is filesystem-driven (the install/uninstall-aware substrate for
// bundled + marketplace extensions): an uninstalled extension's directory is
// gone, so it stops resolving. On top of that, the coarse `installed_extension`
// lifecycle gate IS applied at the resolver entry points (the live runtime
// installer has shipped): an extension whose canonical rows exist but are ALL
// retired (effective status "archived") is skipped — the explicit-tombstone
// semantics proven by the StaticBundleLoader's `gateRetiredStaticRecords`. A
// package with NO rows is KEPT (bundled extensions are not necessarily
// lifecycle-tracked — "no row" must not read as "retired", so unseeded prod
// rows cannot regress), and a failed status read keeps everything (fail-open).

import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";

import { resolveInstalledVendorName } from "@cinatra-ai/registries";
import path from "node:path";
import { revalidatePath } from "next/cache";
import { replaceSkillCatalogInDatabase } from "@/lib/database";
import { registerExtensionSkill } from "./register-extension-skill";
import { resolveSkillOwnerPackageCandidates } from "./manifest-identity";
import { commitSkillChange } from "./storage/git-commit";
import {
  getSkillStoreRootPath,
  getSkillsDataRootPath,
  isRealpathContained,
  readSkillsCatalog,
  type PersistedSkill,
} from "./skills-store";

// ---------------------------------------------------------------------------
// Skill-ID derivation (canonical home — re-exported by the dev watcher).
// ---------------------------------------------------------------------------

export type SkillRegistration = { packageName: string; skillId: string };

/**
 * The FOUR injectable chat successor packages of the retired
 * `@cinatra-ai/assistant-skills` pack (cinatra#2090 S3 fold). Their bundles
 * register under the `@cinatra-ai/chat:` namespace so they stay consistent
 * with the runner's chat skill-ids and the auth-policy carve-out (which
 * matches the `@cinatra-ai/chat:chat-` prefix — a security-sensitive auth
 * boundary + DB row key; do NOT change).
 *
 * SECURITY: this is an EXACT (manifest-name, dir) allowlist. Matching the
 * dir basename alone (the pre-fold `assistant-skills` special case) would let
 * a foreign package mint privileged `@cinatra-ai/chat:chat-*` ids just by
 * sitting in a directory with the right name; membership therefore requires
 * BOTH the canonical dir basename AND the manifest `name` equal to that
 * basename under the first-party vendor scope — i.e. exactly the four
 * (`@cinatra-ai/<dir>`, `<dir>`) pairs, nothing wider. The fifth fold
 * successor, the extension-authoring skill, left this set with cinatra#6322:
 * it is no longer a chat skill but the drafting knowledge the author agent
 * declares as its dependency, so it registers under its own scoped name. Expressed as
 * dir-basename + scope-equality (not literal scoped names) per the
 * instance-coupling gate: core carries no extension package-name literal;
 * the semantics are the same exact-pair allowlist. The internal
 * hitl-prompt-drive package is deliberately NOT here — it registers under
 * its own scoped namespace and is resolved by capability, never by
 * chat-namespace id.
 */
const CHAT_NAMESPACE_DIR_BASENAMES: ReadonlySet<string> = new Set([
  "chat-assistant-core-skill",
  "automation-authoring-skill",
  "company-research-skill",
  "blog-content-skill",
]);
const CHAT_NAMESPACE_VENDOR_SCOPE = "@cinatra-ai/";

/**
 * Skill-ID derivation. The four injectable chat successor packages (exact
 * scoped-name allowlist above) register under the `@cinatra-ai/chat:`
 * namespace; every other skill package uses its own scoped name as the id
 * prefix.
 *
 * RESERVED-NAMESPACE guard: `@cinatra-ai/chat` is a privileged VIRTUAL
 * namespace (the auth carve-out reads `@cinatra-ai/chat:chat-*`), never a
 * real installable package. Without this guard a foreign package could mint
 * carve-out ids by simply NAMING itself `@cinatra-ai/chat` (or the bare
 * `cinatra-ai/chat`, which the normalization below would @-prefix) — the
 * generic branch would emit the privileged prefix verbatim. Such a package
 * is refused outright (throws); the fail-soft registration loop skips it.
 *
 * The way back, from an id to its package, is not derivable: several packages
 * share the chat namespace. So every row written under a derived id records the
 * package it came from, and `readInstallations` in `run-skill.ts` reads that.
 *
 * The storage path (separate from the skillId namespace) mirrors the on-disk
 * source package path; that mapping lives in `register-extension-skill.ts`.
 */
export function deriveSkillRegistration(
  pkgName: string,
  pkgDirName: string,
  slug: string,
): SkillRegistration {
  if (
    CHAT_NAMESPACE_DIR_BASENAMES.has(pkgDirName) &&
    pkgName === `${CHAT_NAMESPACE_VENDOR_SCOPE}${pkgDirName}`
  ) {
    return { packageName: "@cinatra-ai/chat", skillId: `@cinatra-ai/chat:${slug}` };
  }
  const packageName = pkgName.startsWith("@") ? pkgName : `@${pkgName}`;
  if (packageName === "@cinatra-ai/chat") {
    throw new Error(
      `deriveSkillRegistration: package "${pkgName}" (dir "${pkgDirName}") claims the reserved ` +
        `@cinatra-ai/chat namespace but is not an allowlisted successor package — refusing to mint a privileged skill id.`,
    );
  }
  return { packageName, skillId: `${packageName}:${slug}` };
}

/**
 * Scan-loop-safe variant: a package the reserved-namespace guard refuses
 * yields `null` (skip THIS package) instead of aborting the surrounding
 * extension scan — an installed impostor must degrade only itself, never all
 * skill delivery.
 */
function safeDeriveSkillRegistration(
  pkgName: string,
  pkgDirName: string,
  slug: string,
): SkillRegistration | null {
  try {
    return deriveSkillRegistration(pkgName, pkgDirName, slug);
  } catch {
    return null;
  }
}

/**
 * Register every co-located `<pkgDir>/skills/<slug>/SKILL.md` at WORKSPACE
 * level via `registerExtensionSkill`. Shared by the dev boot/watcher scan and
 * the lazy resolver below. Fail-soft per skill (one bad SKILL.md never aborts
 * the rest); returns the skill-ids that ACTUALLY registered (callers that only
 * need a count use `.length`). Returning the id set — not just a count — lets
 * the lazy resolver verify the SPECIFIC requested skill registered rather than
 * trusting that any sibling did. Missing `skills/` dir ⇒ [].
 */
export async function registerColocatedWorkspaceSkills(input: {
  pkgDir: string;
  pkgName: string;
  pkgDirName: string;
  /** The folder is an installed version in the package store, see the descriptor. */
  installed?: boolean;
}): Promise<string[]> {
  const skillsRoot = path.join(input.pkgDir, "skills");
  if (!existsSync(skillsRoot)) return [];
  let slugEntries;
  try {
    slugEntries = await readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const registered: string[] = [];
  for (const slugEntry of slugEntries) {
    if (!slugEntry.isDirectory()) continue;
    const slug = slugEntry.name;
    const skillMdPath = path.join(skillsRoot, slug, "SKILL.md");
    if (!existsSync(skillMdPath)) continue;
    try {
      // Inside the fail-soft frame: the reserved-namespace guard in
      // `deriveSkillRegistration` throws for a package impersonating
      // `@cinatra-ai/chat`, and that refusal must skip THIS package's slug,
      // never abort the whole scan.
      const { packageName, skillId } = deriveSkillRegistration(
        input.pkgName,
        input.pkgDirName,
        slug,
      );
      // The install wrote the skills of an installed version, so a shared row that is there stays.
      if (!input.installed || !(await (await import("./skills-registry")).getInstalledSkillById(skillId, { snapshot: true }))) {
        await registerExtensionSkill({ skillId, packageName, skillMdPath, extensionPackage: input.pkgName });
      }
      registered.push(skillId);
    } catch (err) {
      console.warn(
        `[cinatra:skills] skill register skipped (${input.pkgDirName}/${slug}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return registered;
}

// ---------------------------------------------------------------------------
// Generic extension scan + lazy resolver.
// ---------------------------------------------------------------------------

const DEFAULT_ALLOW_KINDS = ["skill"] as const;

/**
 * One `cinatra.dependencies` entry, narrowed to the fields the projection needs.
 *
 * Deliberately re-declared here instead of imported from
 * `@cinatra-ai/extensions`: that package already consumes `@cinatra-ai/skills`,
 * so importing it back would invert the layering (the same reason the lifecycle
 * gate above reaches for it only through a fail-soft dynamic import). The shape
 * is the canonical `ExtensionDependency`; the structural filter below accepts
 * only entries that carry the fields it reads.
 */
export type DeclaredExtensionDependency = {
  packageName: string;
  edgeType: string;
  requirement: string;
  kind?: string;
  /**
   * The edge ROLE (cinatra#2090) — which host surface this skill edge feeds.
   * `matcher` / `authoring` per `DEPENDENCY_SKILL_ROLES`; ABSENT means the
   * plain injectable delivery wave 2 landed. Read as an opaque string here for
   * the same layering reason the rest of this type is re-declared: the
   * canonical vocabulary lives in `@cinatra-ai/extensions`, which already
   * consumes this package.
   */
  role?: string;
};

/** Keep only structurally well-formed `cinatra.dependencies` entries. */
function readDeclaredDependencies(raw: unknown): DeclaredExtensionDependency[] {
  if (!Array.isArray(raw)) return [];
  const out: DeclaredExtensionDependency[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.packageName !== "string" || e.packageName.length === 0) continue;
    if (typeof e.edgeType !== "string" || typeof e.requirement !== "string") continue;
    out.push({
      packageName: e.packageName,
      edgeType: e.edgeType,
      requirement: e.requirement,
      kind: typeof e.kind === "string" ? e.kind : undefined,
      role: typeof e.role === "string" ? e.role : undefined,
    });
  }
  return out;
}

/** A non-empty, trimmed string, or `undefined`. Never an empty label. */
function nonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The self-declared vendor identity NAME from `cinatra.vendor` (cinatra#2348).
 * The generated static manifest models it as `{ key, name }`; a manifest that
 * spells it as a bare string is accepted as the name so the scan does not
 * silently drop a byline the publish gate would have accepted.
 */
function readDeclaredVendorName(raw: unknown): string | undefined {
  if (typeof raw === "string") return nonEmptyString(raw);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return nonEmptyString((raw as { name?: unknown }).name);
}

/**
 * The npm `author` NAME (cinatra#2348). npm allows both the "people" object
 * (`{ name, email, url }`) and the shorthand string `"Name <mail> (url)"`; the
 * registry packument normalizes to the string form, so the shorthand is
 * trimmed back to its leading name segment here rather than rendering an
 * email address in a vendor byline.
 */
function readNpmAuthorName(raw: unknown): string | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return nonEmptyString((raw as { name?: unknown }).name);
  }
  const shorthand = nonEmptyString(raw);
  if (shorthand === undefined) return undefined;
  // Cut at the first `<` (email) or `(` (url) — npm's documented shorthand.
  const cut = shorthand.search(/[<(]/);
  return nonEmptyString(cut >= 0 ? shorthand.slice(0, cut) : shorthand);
}

export type SkillExtensionDescriptor = {
  /** Absolute path to the extension package dir. */
  pkgDir: string;
  /** `package.json` name (lifecycle/package identity). */
  pkgName: string;
  /** Directory basename — drives the `deriveSkillRegistration` special-case. */
  pkgDirName: string;
  /** `cinatra.kind`. */
  kind: string;
  /** True for a version in the package store, which belongs to the installations of that version. */
  installed?: boolean;
  /**
   * `cinatra.skillRole` — the manifest-declared role of a `kind:"skill"`
   * package (`injectable` | `matcher` | `internal`, the #2089 taxonomy).
   * RETAINED here (rather than dropped on the floor with the rest of the
   * manifest) because the shared assignability predicate in
   * `agent-skill-assignability.ts` needs the package's own declaration to take
   * precedence over the role INFERRED from its consumers' dependency edges.
   * `undefined` when the manifest declares none — which the predicate reads as
   * the plain injectable default, the same meaning an unroled edge carries.
   */
  skillRole?: string;
  /**
   * `cinatra.displayName` — the extension's SELF-DECLARED human title
   * (cinatra#2348 S3). RETAINED for the same reason `skillRole` is: the
   * assignable-skills picker labels each result with the OWNING EXTENSION's
   * name, and the scan is the only source that covers BOTH extension roots.
   * The generated static manifest carries the same field, but only for
   * image-bundled packages — a marketplace-installed skill extension appears
   * only in the install-dir root this scan also walks, so reading the static
   * manifest instead would leave every installed skill labelled with its raw
   * npm name.
   *
   * This is the RAW declaration, not a resolved title: the standard
   * display-name resolver (`resolveInstalledDisplayName`) owns the precedence
   * chain and the package-name last resort, and it is applied by the consumer
   * that renders. `undefined` when the manifest declares none.
   */
  displayName?: string;
  /**
   * `cinatra.vendor.name` — the extension's self-declared vendor identity name
   * (cinatra#2348 S3), i.e. the FIRST tier of the standard vendor resolver
   * (`resolveInstalledVendorName`). Retained raw for the same reason as
   * `displayName`; the resolver, not this field, decides what renders.
   * `undefined` when the manifest declares no vendor.
   */
  vendorName?: string;
  /**
   * The npm `author` name (cinatra#2348 S3) — the SECOND tier of the standard
   * vendor resolver, which reads it off the registry packument. The packument
   * `author` is derived from this very field, so reading it from the scanned
   * `package.json` gives the same value without a registry round-trip.
   * Accepts npm's two spellings (`"Name <mail>"` and `{ name }`); `undefined`
   * when absent or malformed.
   */
  author?: string;
  /**
   * The package's DECLARED `cinatra.dependencies` edges, structurally filtered
   * to the well-formed entries (cinatra#2090 S3). Carried on the descriptor so
   * the dependency→injection projection below can read a consumer's declared
   * skill edge from the SAME single filesystem scan the rest of this module
   * uses. `[]` when the manifest declares none / declares them malformed.
   */
  dependencies: DeclaredExtensionDependency[];
  /** `cinatra.capabilities` map: stable capability key → co-located skill slug. */
  capabilities: Record<string, string>;
  /** Co-located `skills/<slug>` dirs that contain a `SKILL.md`. */
  slugs: string[];
};

/** The BUNDLED extension root: the packages shipped in the image. */
function bundledExtensionsRoot(): string {
  return path.join(process.cwd(), "extensions");
}

/**
 * True when the package dir's REAL path lies under the bundled root's real
 * path. A bundled entry that is a symlink to a folder elsewhere (the install
 * mount, an upload) is not inside; an unreadable path is not inside.
 */
function isUnderBundledRoot(pkgDir: string): boolean {
  let realRoot: string;
  let realPkgDir: string;
  try {
    realRoot = realpathSync(bundledExtensionsRoot());
    realPkgDir = realpathSync(pkgDir);
  } catch {
    return false;
  }
  const rel = path.relative(realRoot, realPkgDir);
  return rel.length > 0 && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
}

/**
 * Where a declared-edge CONSUMER may come from. `"bundled"`: only a package
 * whose real dir lies under the bundled root counts as a consumer; a copy of
 * the same name in the install mount (or reached through a symlink out of the
 * bundled root) is not counted, so it neither resolves nor makes the bundled
 * one ambiguous. Unset: every scanned root, as before. Providers are not
 * restricted by this option.
 */
export type DeclaredEdgeConsumerOptions = { consumerRoot?: "bundled" };

/**
 * Resolve the extension roots to scan. Bundled extensions ship in the image at
 * `cwd/extensions` (dev + prod); dynamically-installed (marketplace/git)
 * extensions live under the configured install dir. `@cinatra-ai/skills` must
 * NOT hard-depend on `@cinatra-ai/agents` (agents already depends on skills),
 * so the install-dir resolver is loaded via a fail-soft dynamic import; the
 * bundled `cwd/extensions` root is always present as the floor. Deduped by
 * realpath (the install-dir default IS `cwd/extensions`).
 */
async function resolveExtensionRoots(strict = false): Promise<string[]> {
  const candidates: string[] = [bundledExtensionsRoot()];
  try {
    const { resolveAgentRuntimeMountDir } = await import("@cinatra-ai/agents/agent-runtime-mount");
    candidates.push(resolveAgentRuntimeMountDir());
  } catch (err) {
    // Bundled root is sufficient for image-shipped extensions — EXCEPT under
    // `strict`, where silently scanning one root of two would let a caller
    // conclude the install-dir's packages do not exist (cinatra#2398).
    if (strict) throw err;
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const c of candidates) {
    if (!pathExists(c, strict)) continue;
    let real: string;
    try {
      real = realpathSync(c);
    } catch (err) {
      if (strict) throw err;
      real = c;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push(c);
  }
  return roots;
}

/**
 * `existsSync`, except that under `strict` a probe that fails for a reason
 * OTHER than "not there" (EACCES on a mount, EIO on a bad disk) THROWS instead
 * of reporting absence (cinatra#2398).
 *
 * The distinction is the whole basis of the retirement sweep: absence is only
 * evidence that a bundle was removed if absence could not also mean "the
 * filesystem would not answer".
 */
function pathExists(target: string, strict: boolean): boolean {
  if (!strict) return existsSync(target);
  try {
    statSync(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * skillId → the owning skill extension's SELF-DECLARED `cinatra.displayName`
 * (cinatra#2841). The map is EMPTY of any package that declares none — this
 * function reports the declaration, it does not invent a title.
 *
 * WHY IT EXISTS. A skill's catalog `name` is its SKILL.md frontmatter `name`,
 * which is the slug (`blog-post-matcher`); the human title lives one level up,
 * on the owning extension's manifest (`"Blog Post Matcher Skill"`). Every
 * surface that RENDERS a skill prints the second — the standing platform rule
 * that `resolveInstalledDisplayName` encodes and the assignable-skills picker,
 * the chosen-skills section and the marketplace card all follow. The run-start
 * recommendation chip-row printed the first, which is the graded §V defect.
 *
 * SAME derivation as `buildSkillIdOwnership`: a descriptor's declared skill ids
 * come from `deriveSkillRegistration`, so a package that impersonates the
 * reserved chat namespace degrades only itself (skipped, never thrown) and the
 * ids here are byte-identical to the ones ownership and assignability compute.
 * First declaration wins, matching that function's collision rule.
 *
 * TIER, stated honestly. `resolveInstalledDisplayName` (`@cinatra-ai/extensions`)
 * owns the full precedence chain — native descriptor name, registry packument
 * title, then this manifest declaration, then the raw package name. It is not
 * reachable from here: `@cinatra-ai/extensions` DEPENDS on this package, so a
 * static import would be a cycle. Only the manifest tier applies to a skill
 * anyway — `resolveAssignedSkillDisplay`, the sibling surface that labels a
 * skill through that resolver, already passes `nativeName: null` and
 * `registryTitle: null` — so this returns the raw declaration and leaves the
 * LAST RESORT to the consumer, which is the honest split
 * `assignable-skill-search.ts` already uses for the same field.
 */
export function buildSkillIdDisplayNames(
  descriptors: readonly SkillExtensionDescriptor[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const ext of descriptors) {
    if (ext.kind !== "skill") continue;
    const declared = nonEmptyString(ext.displayName);
    if (declared === undefined) continue;
    for (const slug of ext.slugs) {
      const registration = safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug);
      if (!registration) continue;
      if (!names.has(registration.skillId)) names.set(registration.skillId, declared);
    }
  }
  return names;
}

/**
 * skillId → the owning skill extension's RESOLVED VENDOR BYLINE (cinatra#3047).
 *
 * WHY IT EXISTS. The run page's Skills step prints one pill per skill reading
 * "<Skill name> by <vendor>", and the vendor half is the same question the
 * Installed page, the marketplace card and the assignable-skills picker all ask
 * — so it is answered by the SAME function they call,
 * `resolveInstalledVendorName`, over the SAME two manifest declarations the
 * scan already retains (`cinatra.vendor.name`, then the npm `author`). No
 * format is invented here and the npm scope segment is never pressed into
 * service as a name: a package that declares neither tier gets NO entry, and
 * the pill then prints the skill's name alone.
 *
 * The sibling of `buildSkillIdDisplayNames` in every other respect — the same
 * `deriveSkillRegistration` id derivation, the same skip-don't-throw handling
 * of a package that impersonates the reserved chat namespace, and the same
 * first-declaration-wins collision rule — so the two halves of one pill's label
 * can never be joined from two different packages.
 */
export function buildSkillIdVendorNames(
  descriptors: readonly SkillExtensionDescriptor[],
): Map<string, string> {
  const vendors = new Map<string, string>();
  for (const ext of descriptors) {
    if (ext.kind !== "skill") continue;
    const vendor = resolveInstalledVendorName({
      manifestVendorName: ext.vendorName ?? null,
      author: ext.author ?? null,
    });
    if (vendor === null) continue;
    for (const slug of ext.slugs) {
      const registration = safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug);
      if (!registration) continue;
      if (!vendors.has(registration.skillId)) vendors.set(registration.skillId, vendor);
    }
  }
  return vendors;
}

/**
 * Walk `<root>/<vendor>/<pkg>` across all extension roots and return a
 * descriptor for every package carrying a `cinatra.kind`. Deduped by package
 * dir realpath (bundled root wins over a same-path install root). Fail-soft.
 *
 * `opts.strict` (cinatra#2398) makes the walk COMPLETENESS-BEARING: every
 * enumeration, probe and manifest parse that this function otherwise swallows
 * into "that package is not there" is rethrown instead. Callers that merely
 * REGISTER what they find want the fail-soft default (one unreadable package
 * must never stop the rest from resolving); the caller that RETIRES rows whose
 * bundle is absent needs the strict one, because under the default an fs blip
 * is indistinguishable from a removed bundle — and would license a deletion.
 *
 * `opts.choiceCheck`, set with `strict` by the check of a recorded choice
 * (cinatra#7455): the installed store is walked strict too, and a top-level
 * folder that cannot be listed and that no package scope can name (a volume's
 * `lost+found`) is passed over, because it is no vendor's folder.
 */
export async function scanSkillExtensions(
  opts?: { strict?: boolean; choiceCheck?: boolean },
): Promise<SkillExtensionDescriptor[]> {
  const strict = opts?.strict === true;
  const choiceCheck = opts?.choiceCheck === true;
  const roots = await resolveExtensionRoots(strict);
  const out: SkillExtensionDescriptor[] = [];
  const seenPkgDir = new Set<string>();

  // ONE admission rule for every road a package can arrive by: dedupe by the
  // package dir's realpath (first root wins), read the manifest, keep what
  // declares a `cinatra.kind`.
  const admit = async (pkgDir: string, pkgDirName: string, installed = false): Promise<void> => {
    let realPkgDir: string;
    try {
      realPkgDir = realpathSync(pkgDir);
    } catch (err) {
      if (strict) throw err;
      realPkgDir = pkgDir;
    }
    if (seenPkgDir.has(realPkgDir)) return;
    const descriptor = await readSkillExtensionDescriptor(pkgDir, pkgDirName, strict);
    if (!descriptor) return;
    seenPkgDir.add(realPkgDir);
    out.push(installed ? { ...descriptor, installed } : descriptor);
  };

  for (const root of roots) {
    let vendors;
    try {
      vendors = await readdir(root, { withFileTypes: true });
    } catch (err) {
      if (strict) throw err;
      continue;
    }
    for (const vendor of vendors) {
      if (!vendor.isDirectory() || vendor.name === "node_modules" || vendor.name.startsWith(".")) {
        continue;
      }
      const vendorDir = path.join(root, vendor.name);
      let pkgs;
      try {
        pkgs = await readdir(vendorDir, { withFileTypes: true });
      } catch (err) {
        // A package scope is safe in a URL, so a name that is not names no vendor.
        if (strict && !(choiceCheck && encodeURIComponent(vendor.name) !== vendor.name)) throw err;
        continue;
      }
      for (const pkg of pkgs) {
        if (!pkg.isDirectory() || pkg.name === "node_modules" || pkg.name.startsWith(".")) {
          continue;
        }
        await admit(path.join(vendorDir, pkg.name), pkg.name);
      }
    }
  }

  // THE UNIFIED EXTENSION STORE (cinatra#3204). Every package installed at
  // runtime lives at `<CINATRA_EXTENSION_DATA_ROOT>/skill/<slug>/<digest>/`,
  // which neither root above covers — the authoring tree is the git-native
  // source and the agent mount is the agent kind's own projection. Without this
  // arm an installed skill extension owns no scanned descriptor, so its skill
  // ids never enter the ownership map the assignability predicate and the
  // agent Skills offer both read from, and the offer answers "no matches" for a
  // skill the catalog is listing. Walked LAST so a package that is also present
  // in the authoring tree keeps its authoring descriptor.
  for (const entry of await listStoreInstalledSkillPackageDirs(strict, choiceCheck)) {
    await admit(entry.dir, entry.pkgDirName, true);
  }
  return out;
}

/**
 * The unified extension store's installed skill packages, as
 * `{dir, pkgDirName}` pairs pointing at each package's ACTIVE payload dir.
 *
 * Reached through a lazy, fail-soft dynamic import for the same reason the
 * agent runtime mount above is: `@cinatra-ai/skills` must not take a static
 * dependency on the host app's module graph. Under `strict` the failure is
 * rethrown, because a caller that RETIRES rows on absence must never read "the
 * host module would not load" as "the store holds nothing".
 */
async function listStoreInstalledSkillPackageDirs(
  strict: boolean,
  strictWalk: boolean,
): Promise<{ dir: string; pkgDirName: string }[]> {
  try {
    const { listInstalledStorePackageDirs } = await import(
      "@/lib/extension-data-root"
    );
    return listInstalledStorePackageDirs("skill", { strict: strictWalk }).map((entry) => ({
      dir: entry.dir,
      // The reserved chat-namespace allowlist keys on a package's dir BASENAME,
      // and in the store the payload dir is named by its content digest. The
      // segment carrying the identity is the package name's own last segment, so
      // that is what a store-installed package presents — a first-party successor
      // package then derives exactly the virtual namespace it derives from the
      // authoring tree, and nothing else can reach the allowlist that could not
      // reach it before (the allowlist also requires the manifest name).
      pkgDirName: entry.packageName.split("/").pop() ?? entry.packageName,
    }));
  } catch (err) {
    if (strict) throw err;
    return [];
  }
}

/**
 * Read ONE package dir as a skill-extension descriptor, or `null` when the dir
 * carries no `cinatra.kind` manifest. Shared by every root the scan walks — the
 * git-native authoring tree, the agent runtime mount and the unified extension
 * store — so a package reads identically whichever road installed it.
 * Fail-soft by default; `strict` rethrows every enumeration/parse failure the
 * default swallows into "that package is not there".
 */
async function readSkillExtensionDescriptor(
  pkgDir: string,
  pkgDirName: string,
  strict: boolean,
): Promise<SkillExtensionDescriptor | null> {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!pathExists(pkgJsonPath, strict)) return null;
  let pkgJson: {
    name?: string;
    author?: unknown;
    cinatra?: {
      kind?: string;
      skillRole?: unknown;
      displayName?: unknown;
      vendor?: unknown;
      capabilities?: unknown;
      dependencies?: unknown;
    };
  };
  try {
    pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8"));
  } catch (err) {
    if (strict) throw err;
    return null;
  }
  const kind = pkgJson?.cinatra?.kind;
  if (!kind) return null;
  const rawCaps = pkgJson?.cinatra?.capabilities;
  const capabilities: Record<string, string> = {};
  if (rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps)) {
    for (const [k, v] of Object.entries(rawCaps as Record<string, unknown>)) {
      if (typeof v === "string" && v) capabilities[k] = v;
    }
  }
  const skillsRoot = path.join(pkgDir, "skills");
  let slugs: string[] = [];
  if (pathExists(skillsRoot, strict)) {
    try {
      slugs = (await readdir(skillsRoot, { withFileTypes: true }))
        .filter(
          (e) => e.isDirectory() && pathExists(path.join(skillsRoot, e.name, "SKILL.md"), strict),
        )
        .map((e) => e.name);
    } catch (err) {
      if (strict) throw err;
      slugs = [];
    }
  }
  return {
    pkgDir,
    pkgName: pkgJson.name ?? pkgDirName,
    pkgDirName,
    kind,
    skillRole:
      typeof pkgJson?.cinatra?.skillRole === "string" && pkgJson.cinatra.skillRole
        ? pkgJson.cinatra.skillRole
        : undefined,
    displayName: nonEmptyString(pkgJson?.cinatra?.displayName),
    vendorName: readDeclaredVendorName(pkgJson?.cinatra?.vendor),
    author: readNpmAuthorName(pkgJson?.author),
    dependencies: readDeclaredDependencies(pkgJson?.cinatra?.dependencies),
    capabilities,
    slugs,
  };
}

// ---------------------------------------------------------------------------
// Coarse `installed_extension` lifecycle gate (explicit-tombstone semantics).
// ---------------------------------------------------------------------------
//
// Mirrors the StaticBundleLoader's proven `gateRetiredStaticRecords`: drop a
// scanned extension ONLY when its package has canonical `installed_extension`
// rows AND none are live (effective status "archived"). "No row" is KEPT —
// bundled extensions are not necessarily lifecycle-tracked, so an unseeded
// prod row must never stop skill resolution. The status read goes through a
// FAIL-SOFT dynamic import of `@cinatra-ai/extensions` (same posture as the
// `@cinatra-ai/agents/agent-runtime-mount` import above — skills must not
// hard-depend on the extensions package, which itself consumes skills);
// any import/DB failure keeps every extension (fail-open, like the loader).
//
// Identity drift: `installed_extension.package_name` is not always the npm
// form (slugified rows exist — see manifest-identity.ts), so each extension is
// matched by its candidate-key union from `resolveSkillOwnerPackageCandidates`.

async function readLifecycleStatusFailOpen(
  candidateNames: string[],
): Promise<Map<string, "active" | "archived"> | null> {
  if (candidateNames.length === 0) return new Map();
  try {
    const { readEffectiveStatusByPackageNames } = await import("@cinatra-ai/extensions");
    return await readEffectiveStatusByPackageNames(candidateNames);
  } catch (err) {
    console.warn(
      "[cinatra:skills] lifecycle status read failed — keeping all scanned extensions (fail-open):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Drop scanned extensions that are explicitly RETIRED (tombstoned) in the
 * canonical `installed_extension` lifecycle store. Keep on no-row and on a
 * failed status read. Exported for tests.
 */
export async function filterRetiredSkillExtensions(
  exts: SkillExtensionDescriptor[],
): Promise<SkillExtensionDescriptor[]> {
  if (exts.length === 0) return exts;
  const candidatesByExt = exts.map((ext) =>
    resolveSkillOwnerPackageCandidates({ packageName: ext.pkgName }),
  );
  const statusMap = await readLifecycleStatusFailOpen([...new Set(candidatesByExt.flat())]);
  if (statusMap === null) return exts; // fail-open
  const kept: SkillExtensionDescriptor[] = [];
  for (let i = 0; i < exts.length; i++) {
    const statuses = candidatesByExt[i]!
      .map((c) => statusMap.get(c))
      .filter((s): s is "active" | "archived" => s !== undefined);
    const live = statuses.includes("active");
    const tombstoned = !live && statuses.includes("archived");
    if (tombstoned) {
      console.info(
        `[cinatra:skills] skipping retired (tombstoned) extension "${exts[i]!.pkgName}" — ` +
          "its installed_extension rows are all archived",
      );
      continue;
    }
    kept.push(exts[i]!);
  }
  return kept;
}

/**
 * FAIL-CLOSED liveness check for ONE extension, for the auth carve-out path.
 *
 * Unlike `filterRetiredSkillExtensions` (fail-OPEN: a degraded lifecycle-status
 * read keeps every extension), this denies on ANY of:
 *   - the lifecycle-status read failing (`null` from the fail-open reader), or
 *   - the extension being explicitly tombstoned (`archived` with no `active`).
 *
 * It returns `true` ONLY when the status store affirmatively reports the owning
 * package live — OR reports NO lifecycle rows at all (the bundled-image floor:
 * image-shipped extensions like the WordPress/Drupal connectors have no
 * `installed_extension` rows; the no-row case is "live by being on disk", same
 * rule the scan filter uses, but here a READ FAILURE is NOT conflated with
 * no-rows). The widget carve-out must never widen on a degraded status store.
 */
async function isSkillExtensionLiveFailClosed(
  ext: SkillExtensionDescriptor,
): Promise<boolean> {
  const candidates = resolveSkillOwnerPackageCandidates({ packageName: ext.pkgName });
  const statusMap = await readLifecycleStatusFailOpen([...new Set(candidates)]);
  if (statusMap === null) return false; // read failed → fail CLOSED (deny)
  const statuses = candidates
    .map((c) => statusMap.get(c))
    .filter((s): s is "active" | "archived" => s !== undefined);
  if (statuses.includes("active")) return true; // affirmatively live
  if (statuses.includes("archived")) return false; // tombstoned → deny
  return true; // no lifecycle rows → image-shipped floor (live by being on disk)
}

/**
 * The subset of `skillIds` whose OWNER package is explicitly tombstoned.
 * Owner identity is derived from the skillId's package prefix (`@scope/pkg:slug`)
 * through the same candidate union as the scan filter; the chat successor
 * packages' carve-out prefix (`@cinatra-ai/chat`) has no lifecycle rows →
 * kept, by the no-row rule. Fail-open: a failed status read tombstones nothing.
 */
async function tombstonedSkillIds(skillIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (skillIds.length === 0) return out;
  const candidatesById = new Map(
    skillIds.map((id) => [
      id,
      resolveSkillOwnerPackageCandidates({ packageName: id.split(":")[0] ?? id }),
    ]),
  );
  const statusMap = await readLifecycleStatusFailOpen([
    ...new Set([...candidatesById.values()].flat()),
  ]);
  if (statusMap === null) return out; // fail-open
  for (const [id, candidates] of candidatesById) {
    const statuses = candidates
      .map((c) => statusMap.get(c))
      .filter((s): s is "active" | "archived" => s !== undefined);
    if (!statuses.includes("active") && statuses.includes("archived")) out.add(id);
  }
  return out;
}

// Memoize SUCCESSFUL (and in-flight) registrations per skillId. A miss or a
// zero-registration outcome is NOT cached, so a later install is picked up on
// the next call (guardrail: do not negative-cache misses). A memoized success
// is RE-GATED against the lifecycle store on every call (below): an extension
// archived AFTER its skill registered must stop resolving without a process
// restart, and its dropped memo lets a later RESTORE re-register.
const registrationMemo = new Map<string, Promise<void>>();

// The registration runs that have SETTLED. A memo entry holds its run's promise
// from the moment the run starts, so a memo entry alone does not say that the
// skill is registered: the run can still be in flight, or it can still drop the
// entry when it ends. The read-only accessor below reads both.
const settledRegistrationRuns = new WeakSet<Promise<void>>();

function trackRegistrationRunSettled(run: Promise<void>): void {
  // `run` never rejects (each run catches its own failure), so this only marks.
  void run.then(() => {
    settledRegistrationRuns.add(run);
  });
}

/**
 * READ-ONLY: true exactly when this process has registered EVERY id of
 * `skillIds`: each id has a memoized registration whose run has settled and
 * kept it (a failed id drops its memo entry before its run settles). It
 * starts no registration, reads no store and changes no memo entry. The
 * tool-manifest route (packages/agent-ui-protocol/CONTRACT.md section 5.2,
 * "Read only") reads it instead of registering skills itself.
 */
export function areInstalledSkillsRegistered(skillIds: readonly string[]): boolean {
  return skillIds.every((id) => {
    const run = registrationMemo.get(id);
    return run !== undefined && settledRegistrationRuns.has(run);
  });
}

/**
 * Lazily register the SKILL.md body of whichever active extension provides
 * `skillId` into the `cinatra.skills` catalog. Generic replacement for the
 * per-consumer hardcoded self-heals. Fail-soft: never throws — a subsequent
 * catalog miss in the caller (`installed.get(skillId)`) surfaces the error.
 */
export function ensureInstalledSkillRegistered(
  skillId: string,
  opts?: { allowKinds?: readonly string[] },
): Promise<void> {
  const existing = registrationMemo.get(skillId);
  if (existing) {
    // Live-state re-gate of a memoized success: an extension archived AFTER
    // its skill registered must not keep resolving until process restart.
    // Fail-open (a failed status read trusts the memo). Dropping the memo
    // lets a later RESTORE re-register through the scan path.
    return (async () => {
      if ((await tombstonedSkillIds([skillId])).has(skillId)) {
        if (registrationMemo.get(skillId) === existing) registrationMemo.delete(skillId);
        console.info(
          `[cinatra:skills] memoized registration for "${skillId}" dropped — its owner extension is retired (tombstoned)`,
        );
        return;
      }
      return existing;
    })();
  }
  const allow = new Set(opts?.allowKinds ?? DEFAULT_ALLOW_KINDS);
  const run = (async () => {
    const exts = await filterRetiredSkillExtensions(await scanSkillExtensions());
    for (const ext of exts) {
      if (!allow.has(ext.kind)) continue;
      const provides = ext.slugs.some(
        (slug) => safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug)?.skillId === skillId,
      );
      if (!provides) continue;
      const registered = await registerColocatedWorkspaceSkills({
        pkgDir: ext.pkgDir,
        pkgName: ext.pkgName,
        pkgDirName: ext.pkgDirName,
        installed: ext.installed,
      });
      // Keep the memo ONLY if the SPECIFIC requested skill registered — a
      // sibling succeeding while this one's upsert failed must NOT be cached as
      // done (it would never retry until process restart).
      if (registered.includes(skillId)) return;
      break;
    }
    // The requested skill did not register — drop the memo so a later call
    // (transient fs/DB failure healed, or extension installed) retries.
    registrationMemo.delete(skillId);
    console.warn(
      `[cinatra:skills] ensureInstalledSkillRegistered: no active skill extension provides "${skillId}" — ` +
        "skill delivery will degrade until the providing extension is installed/fixed",
    );
  })().catch((err) => {
    registrationMemo.delete(skillId);
    console.error(
      `[cinatra:skills] ensureInstalledSkillRegistered("${skillId}") failed:`,
      err instanceof Error ? err.message : err,
    );
  });
  registrationMemo.set(skillId, run);
  trackRegistrationRunSettled(run);
  return run;
}

/**
 * Batch variant of {@link ensureInstalledSkillRegistered}: ensure EVERY skillId
 * in `skillIds` is registered, scanning extension roots ONCE and registering
 * each providing package's co-located skills at most once. Per-id memo
 * semantics are preserved exactly — an id whose upsert succeeded is cached, and
 * an id that did NOT register (its package missing, or its own upsert failed
 * while a sibling succeeded) is left uncached so a later call retries it.
 *
 * Use this when a consumer needs a fixed SET of skills present (e.g. the chat
 * runner's `CHAT_SKILL_IDS`, all co-located in one extension package): it avoids
 * the N-full-package-scans-and-re-registrations cost of calling the single-id
 * variant in a loop, while keeping each id independently retryable. Fail-soft:
 * never throws. The returned promise settles once every requested id's
 * registration (in-flight or freshly started here) has completed.
 */
export async function ensureInstalledSkillsRegistered(
  skillIds: readonly string[],
  opts?: { allowKinds?: readonly string[] },
): Promise<void> {
  const allow = new Set(opts?.allowKinds ?? DEFAULT_ALLOW_KINDS);
  const unique = [...new Set(skillIds)];
  // Live-state re-gate of memoized successes (mirrors the single-id entry
  // point, one batched status read): drop the memo of any id whose owner
  // extension is now tombstoned so it is neither trusted as registered nor
  // re-registered (the scan filter excludes its package), and a later restore
  // retries. Fail-open on a failed status read.
  const memoized = unique.filter((id) => registrationMemo.has(id));
  if (memoized.length > 0) {
    for (const id of await tombstonedSkillIds(memoized)) {
      registrationMemo.delete(id);
      console.info(
        `[cinatra:skills] memoized registration for "${id}" dropped — its owner extension is retired (tombstoned)`,
      );
    }
  }
  const pending = unique.filter((id) => !registrationMemo.has(id));

  if (pending.length > 0) {
    const run = (async () => {
      const exts = await filterRetiredSkillExtensions(await scanSkillExtensions());
      const registeredAll = new Set<string>();
      const packagesDone = new Set<string>();
      for (const ext of exts) {
        if (!allow.has(ext.kind)) continue;
        if (packagesDone.has(ext.pkgDir)) continue;
        const provided = ext.slugs.flatMap((slug) => {
          const reg = safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug);
          return reg ? [reg.skillId] : [];
        });
        // Register a package only if it provides at least one still-pending id,
        // and register each providing package at most once.
        if (!pending.some((id) => provided.includes(id))) continue;
        packagesDone.add(ext.pkgDir);
        const registered = await registerColocatedWorkspaceSkills({
          pkgDir: ext.pkgDir,
          pkgName: ext.pkgName,
          pkgDirName: ext.pkgDirName,
          installed: ext.installed,
        });
        for (const id of registered) registeredAll.add(id);
      }
      // Drop the memo for any pending id that did NOT register, so a later call
      // (transient fs/DB failure healed, or extension installed) retries it.
      for (const id of pending) {
        if (registeredAll.has(id)) continue;
        registrationMemo.delete(id);
        console.warn(
          `[cinatra:skills] ensureInstalledSkillsRegistered: no active skill extension ` +
            `registered "${id}" — skill delivery will degrade until the providing extension ` +
            "is installed/fixed",
        );
      }
    })().catch((err) => {
      for (const id of pending) registrationMemo.delete(id);
      console.error(
        "[cinatra:skills] ensureInstalledSkillsRegistered failed:",
        err instanceof Error ? err.message : err,
      );
    });
    // Share the in-flight promise across every pending id (concurrent callers
    // dedupe); the run tail deletes the memo for ids that ultimately failed.
    for (const id of pending) registrationMemo.set(id, run);
    trackRegistrationRunSettled(run);
  }

  // Settle on every requested id — those just started here AND any that were
  // already in-flight from a concurrent caller.
  return Promise.allSettled(
    unique.map((id) => registrationMemo.get(id) ?? Promise.resolve()),
  ).then(() => undefined);
}

/**
 * Resolve the ON-DISK `SKILL.md` source path of whichever active extension
 * provides `skillId`, or null when none does. Same discovery substrate as
 * {@link ensureInstalledSkillRegistered} (scan + derive + match), but returns
 * the path WITHOUT touching the catalog — for consumers that need a raw disk
 * read as a catalog-unavailable fallback (e.g. the chat runner's system-prompt
 * fallback), replacing per-consumer hardcoded extension path candidates.
 */
export async function resolveInstalledSkillSourcePath(
  skillId: string,
  opts?: { allowKinds?: readonly string[] },
): Promise<string | null> {
  const allow = new Set(opts?.allowKinds ?? DEFAULT_ALLOW_KINDS);
  const exts = await scanSkillExtensions();
  for (const ext of exts) {
    if (!allow.has(ext.kind)) continue;
    for (const slug of ext.slugs) {
      if (safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug)?.skillId === skillId) {
        return path.join(ext.pkgDir, "skills", slug, "SKILL.md");
      }
    }
  }
  return null;
}

/**
 * Map a stable, package-OWNED capability key (e.g. `blog.generate-ideas`) to
 * the concrete skillId of the active extension declaring it via
 * `cinatra.capabilities`. Returns null when no active extension provides the
 * capability. This is the indirection that lets core name a capability instead
 * of a specific extension/package/skillId.
 *
 * `opts.unique` (fail-closed ambiguity): when true, MORE than one active
 * extension declaring the capability throws instead of returning the first
 * match. First-match is fine for a delivery the user sees and can correct; a
 * capability that feeds an INTERNAL system prompt (e.g.
 * `chat.hitl-prompt-drive`) must never depend on filesystem scan order to
 * pick between two rival providers.
 */
export async function resolveSkillIdForCapability(
  capabilityKey: string,
  opts?: { allowKinds?: readonly string[]; unique?: boolean },
): Promise<string | null> {
  const allow = new Set(opts?.allowKinds ?? DEFAULT_ALLOW_KINDS);
  const exts = await filterRetiredSkillExtensions(await scanSkillExtensions());
  const matches: { pkgName: string; skillId: string }[] = [];
  for (const ext of exts) {
    if (!allow.has(ext.kind)) continue;
    const slug = ext.capabilities[capabilityKey];
    if (!slug) continue;
    const skillId = safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug)?.skillId;
    if (!skillId) continue;
    if (!opts?.unique) return skillId;
    matches.push({ pkgName: ext.pkgName, skillId });
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(
      `Capability "${capabilityKey}" is declared by ${matches.length} active extensions ` +
        `(${matches.map((m) => m.pkgName).join(", ")}) — refusing an order-dependent pick.`,
    );
  }
  return matches[0].skillId;
}

/**
 * Capability-key prefix that marks an unauthenticated in-CMS widget-chat skill
 * (e.g. `widget-chat.wordpress-content-editor`). The widget SSE stream serves
 * an UNAUTHENTICATED browser embed, so its skill must be resolvable by the
 * roleless internal-model actor with no org/user identity. That read is
 * authorized by a narrow carve-out in `requireResourceAccess`; this prefix is
 * the AUTHORITATIVE source of truth for which skill ids that carve-out covers.
 */
const WIDGET_CHAT_CAPABILITY_PREFIX = "widget-chat.";

/**
 * AUTHORITATIVE predicate: is `skillId` the skill of an ACTIVE extension that
 * declares it under a `widget-chat.*` capability key AND ships a bundled
 * `SKILL.md` for that slug?
 *
 * The auth boundary is the deliberate manifest contract (`cinatra.capabilities`
 * keyed `widget-chat.*`), NOT a string/slug naming convention — an arbitrary
 * workspace skill whose id merely LOOKS like a widget skill is not covered.
 * Scans extensions of BOTH `skill` and `connector` kinds (a widget-chat skill
 * may be co-located in a connector — e.g. WordPress — or in a sibling skill
 * package — e.g. Drupal).
 *
 * FAIL-CLOSED — this feeds an AUTHORIZATION carve-out, so it is stricter than
 * the lazy-registration scan:
 *   - Any scan/IO error ⇒ `false` (deny).
 *   - The matched capability slug MUST be a real co-located skill dir with a
 *     bundled `SKILL.md` (`ext.slugs.includes(slug)`); a manifest pointer alone
 *     is not enough (keeps the invariant "package-bundled widget prompt").
 *   - The owning extension MUST be verifiably live: a tombstoned (archived)
 *     extension is denied, AND a FAILED lifecycle-status read is ALSO denied
 *     (unlike `filterRetiredSkillExtensions`, which is fail-OPEN for the
 *     non-auth registration path). A widget-chat skill resolving for an
 *     unauthenticated embed must never depend on a degraded status store.
 */
export async function isWidgetChatSkillId(skillId: string): Promise<boolean> {
  try {
    const exts = await scanSkillExtensions();
    for (const ext of exts) {
      if (ext.kind !== "skill" && ext.kind !== "connector") continue;
      for (const [capabilityKey, slug] of Object.entries(ext.capabilities)) {
        if (!capabilityKey.startsWith(WIDGET_CHAT_CAPABILITY_PREFIX)) continue;
        if (safeDeriveSkillRegistration(ext.pkgName, ext.pkgDirName, slug)?.skillId !== skillId) {
          continue;
        }
        // The capability must point at a slug that actually ships a bundled
        // SKILL.md (scanSkillExtensions only lists slugs with a SKILL.md).
        if (!ext.slugs.includes(slug)) continue;
        // Fail-CLOSED liveness: a degraded status read denies (does not allow).
        if (await isSkillExtensionLiveFailClosed(ext)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Resolve a capability key to its skillId AND ensure that skill's body is in
 * the catalog, returning the skillId. Throws when no active extension provides
 * the capability (a configuration/install error the caller should surface),
 * and — with `opts.unique` — when MORE than one does (fail-closed ambiguity;
 * see `resolveSkillIdForCapability`).
 */
export async function ensureSkillForCapability(
  capabilityKey: string,
  opts?: { allowKinds?: readonly string[]; unique?: boolean },
): Promise<string> {
  const skillId = await resolveSkillIdForCapability(capabilityKey, opts);
  if (!skillId) {
    throw new Error(
      `No active extension provides the skill capability "${capabilityKey}". ` +
        "Install/enable the extension that declares it under cinatra.capabilities.",
    );
  }
  await ensureInstalledSkillRegistered(skillId, opts);
  return skillId;
}

// ---------------------------------------------------------------------------
// Dependency → injection projection (cinatra#2090 S3, epic #2086).
//
// The separation rule says a non-skill extension must not SHIP a skill: the
// bundle moves into its own `kind:"skill"` extension and the producing
// extension DECLARES a dependency edge on it. Nothing consumed that edge at
// runtime — the declared graph drove install closure only — so an extracted
// bundle would simply stop reaching the run.
//
// This is the projection that closes that gap for the extension-mount surface:
// consumer dir slug → its declared skill edge → the RESOLVED provider package's
// single bundle (its on-disk router plus the skillId the catalog knows it by).
// It is deliberately the same filesystem substrate as the rest of this module,
// so an uninstalled/tombstoned provider stops resolving, exactly like every
// other resolver entry point here.
//
// FAIL-CLOSED at every RESOLUTION ambiguity, because the alternative is mounting
// the WRONG instructions into a run:
//   - the consumer dir must resolve to exactly ONE scanned package;
//   - the consumer must be a kind the separation rule actually covers (agent /
//     artifact / connector). A `kind:"skill"` package is a PROVIDER; letting one
//     resolve its own declared edge would chain skill→skill deliveries that no
//     plan text describes;
//   - it must declare exactly ONE `kind:"skill"` edge that is `runtime` AND
//     `required` AND carries the ROLE the calling surface asked for
//     (cinatra#2090 S3 — see `edgeMatchesRole`). Deliberately NARROWER than the
//     install closure's install-blocking predicate (which also admits
//     `install-time`): an install-time edge says "must be present to install",
//     not "deliver these instructions into every run". Zero or several ⇒ null.
//     An edge declared for ANOTHER role is never a fallback: mounting a
//     classifier's rules into a run as instructions to follow, because they
//     were the only skill edge on the package, is exactly the confusion the
//     role vocabulary exists to prevent;
//   - the provider must be a `kind:"skill"` package shipping exactly ONE bundle
//     (the S2 packaging contract) ⇒ otherwise null.
//
// LIFECYCLE liveness is NOT fail-closed here, and the difference matters enough
// to name: this uses `filterRetiredSkillExtensions`, which drops an EXPLICITLY
// tombstoned provider (canonical rows all `archived`) but KEEPS everything when
// the status read itself fails (fail-OPEN), exactly like the registration path
// above. That is deliberate — the surface this feeds is an extension mounting
// its own declared instructions, not an authorization decision, and the
// behaviour it REPLACES (a bundle embedded in the consumer) had no lifecycle
// check at all, so a degraded status store must not newly strip an installed
// extension's own skill. The fail-CLOSED posture belongs to the auth carve-out
// (`isWidgetChatSkillId`), which denies on a degraded read.
//
// The declared VERSION CONSTRAINT is not re-checked here: what is on disk is
// what the install closure resolved and materialized, and this module never
// selects among versions. Version-pinned revision selection belongs to the S4
// injection contract (cinatra#2091), which consumes this projection.
// ---------------------------------------------------------------------------

/** A consumer's declared skill edge, resolved to a concrete bundle. */
export type DeclaredSkillEdgeResolution = {
  /** The PROVIDER package (`@vendor/<slug>-skill`). */
  packageName: string;
  /** The provider's single bundle slug (its `skills/<slug>/` dir name). */
  slug: string;
  /** The canonical catalog id — `deriveSkillRegistration`, one derivation. */
  skillId: string;
  /** Absolute path to the provider's `SKILL.md` router. */
  sourcePath: string;
};

/**
 * Is this edge a RUNTIME skill dependency — the only kind that means "deliver
 * this skill into the run"? Narrower than the closure's install-blocking
 * predicate on purpose (see the block comment above).
 */
function isRuntimeSkillEdge(dep: DeclaredExtensionDependency): boolean {
  return dep.kind === "skill" && dep.requirement === "required" && dep.edgeType === "runtime";
}

/**
 * The EDGE-ROLE selector (cinatra#2090 S3).
 *
 * `null` selects the ROLE-LESS edge — the plain injectable delivery wave 2
 * landed, where the consumer's whole declared bundle is mounted into its own
 * run. A named role (`"matcher"` / `"authoring"`) selects the edge that feeds
 * that specific host surface.
 *
 * The distinction is load-bearing, not cosmetic. Before roles existed the
 * projection matched ANY single runtime skill edge, so an artifact extension
 * that declared exactly one edge — its CLASSIFIER's rules — would have had
 * that classifier prompt mounted into runs as if it were instructions for the
 * model to follow. Selecting by role means each surface reads only the edge
 * that was declared FOR it, and an edge declared for another surface is not a
 * fallback.
 */
function edgeMatchesRole(dep: DeclaredExtensionDependency, role: string | null): boolean {
  return role === null ? dep.role === undefined : dep.role === role;
}

/**
 * The one place a consumer's declared edge is turned into a concrete bundle.
 * Shared by both entry points below; `matchConsumer` is the only thing that
 * differs (directory slug vs package name).
 */
async function resolveDeclaredSkillEdge(
  matchConsumer: (ext: SkillExtensionDescriptor) => boolean,
  role: string | null,
  onScanFailure: "null" | "throw",
): Promise<DeclaredSkillEdgeResolution | null> {
  return (await resolveDeclaredSkillEdgeWithReason(matchConsumer, role, onScanFailure)).resolution;
}

/**
 * WHY an empty declared-edge resolution is empty (cinatra#3091, wave 3 of
 * #3087).
 *
 * A `null` from the resolver is a fact about the DECLARATION, and the callers
 * whose policy is fail-closed act on it — the artifact matcher falls back to
 * its package-owned anchor and, when that anchor does not hold either, refuses
 * the skill. A proof leg then read that refusal on a booted instance and could
 * not tell which of the six distinct non-declarations produced it, because the
 * resolver collapses all of them into the same `null`. That is the whole gap
 * this token closes: it names the step that returned nothing, so the refusal a
 * running instance prints can be read back to a cause instead of guessed at.
 *
 * The tokens are CLOSED and are read by branching, never by matching a
 * sentence. `extension-scan-failed` is never produced on the `"throw"` policy
 * (there a scan failure that ESCAPES the scanner is rethrown, by design, so an
 * fs blip can never look like a deliberate non-declaration).
 *
 * THE RESIDUAL, NAMED RATHER THAN PAPERED OVER: `scanSkillExtensions()` is
 * called below in its FAIL-SOFT mode, which swallows a per-root or per-package
 * read error instead of throwing. A partially-failed scan therefore does not
 * reach the rethrow at all - it reaches the walk with the consumer or the
 * provider simply missing, and the token reads
 * `consumer-not-found-or-ambiguous` or `provider-not-found-or-ambiguous`. Those
 * two tokens must be read as "absent OR unreadable", never as "provably not
 * declared"; they are still a far narrower answer than the bare `null` they
 * replace. Closing that last gap means passing
 * `{ strict: onScanFailure === "throw" }` to the scan, which would make ONE
 * unreadable extension directory throw for EVERY consumer on the surface - a
 * live-availability change to two production callers, and not a change this
 * leg is scoped to make.
 */
export type DeclaredSkillEdgeEmptyReason =
  | "consumer-name-missing"
  | "consumer-not-found-or-ambiguous"
  | "consumer-kind-is-not-an-edge-consumer"
  | "no-single-declared-edge-for-role"
  | "provider-not-found-or-ambiguous"
  | "provider-is-not-a-one-bundle-skill-package"
  | "provider-reserved-namespace"
  | "extension-scan-failed";

/** A resolution, or an emptiness with its named cause — never both, never
 *  neither. */
export type DeclaredSkillEdgeOutcome =
  | { resolution: DeclaredSkillEdgeResolution; reason: null }
  | { resolution: null; reason: DeclaredSkillEdgeEmptyReason };

const edgeEmpty = (reason: DeclaredSkillEdgeEmptyReason): DeclaredSkillEdgeOutcome => ({
  resolution: null,
  reason,
});

/**
 * The consumer half of a declared-edge resolution, shared by the single-edge
 * reader and {@link resolveDeclaredSkillEdgesForPackage}: scan, find exactly
 * one consumer, require a consumer kind. Returns the scan too, because the
 * provider lookup walks the same snapshot.
 */
async function findDeclaredEdgeConsumer(
  matchConsumer: (ext: SkillExtensionDescriptor) => boolean,
  onScanFailure: "null" | "throw",
  consumerOptions?: DeclaredEdgeConsumerOptions,
): Promise<
  | { ok: true; exts: SkillExtensionDescriptor[]; consumer: SkillExtensionDescriptor }
  | { ok: false; reason: DeclaredSkillEdgeEmptyReason }
> {
  let exts: SkillExtensionDescriptor[];
  try {
    exts = await filterRetiredSkillExtensions(await scanSkillExtensions());
  } catch (err) {
    // ABSENT vs UNAVAILABLE (cinatra#2090 S3, codex round 2). A clean `null`
    // means "this consumer declares no such edge" — a fact about the
    // declaration. A SCAN FAILURE means the question could not be asked at
    // all, and collapsing the two lets an fs blip look exactly like a
    // deliberate non-declaration. The run-MOUNT surface must never throw, so
    // it asks for `"null"`; the surfaces whose fail-closed policy would be
    // user-visible ask for `"throw"` and fall back on it.
    if (onScanFailure === "throw") throw err;
    return { ok: false, reason: "extension-scan-failed" };
  }

  const consumers = exts.filter(
    (ext) =>
      matchConsumer(ext) &&
      (consumerOptions?.consumerRoot !== "bundled" || isUnderBundledRoot(ext.pkgDir)),
  );
  // A bare dir slug cannot disambiguate two vendors shipping the same slug —
  // the same fail-closed rule the bridge's own mount probe applies.
  if (consumers.length !== 1) return { ok: false, reason: "consumer-not-found-or-ambiguous" };
  if (!DECLARED_EDGE_CONSUMER_KINDS.has(consumers[0]!.kind)) {
    return { ok: false, reason: "consumer-kind-is-not-an-edge-consumer" };
  }
  return { ok: true, exts, consumer: consumers[0]! };
}

/**
 * The provider half, shared with {@link resolveDeclaredSkillEdgesForPackage}:
 * the one installed, live (tombstoned ones were already filtered out of the
 * scan) `kind:"skill"` package of that name, or `null` when it is absent or
 * ambiguous.
 */
function findDeclaredSkillProvider(
  exts: readonly SkillExtensionDescriptor[],
  providerName: string,
): SkillExtensionDescriptor | null {
  const providers = exts.filter((e) => e.kind === "skill" && e.pkgName === providerName);
  return providers.length === 1 ? providers[0]! : null;
}

/**
 * One provider bundle as a resolution, through the one derivation. `null` for
 * a reserved-namespace impostor: never mount from it.
 */
function toDeclaredSkillBundle(
  provider: SkillExtensionDescriptor,
  slug: string,
): DeclaredSkillEdgeResolution | null {
  const reg = safeDeriveSkillRegistration(provider.pkgName, provider.pkgDirName, slug);
  if (!reg) return null;
  return {
    packageName: reg.packageName,
    slug,
    skillId: reg.skillId,
    sourcePath: path.join(provider.pkgDir, "skills", slug, "SKILL.md"),
  };
}

async function resolveDeclaredSkillEdgeWithReason(
  matchConsumer: (ext: SkillExtensionDescriptor) => boolean,
  role: string | null,
  onScanFailure: "null" | "throw",
): Promise<DeclaredSkillEdgeOutcome> {
  const found = await findDeclaredEdgeConsumer(matchConsumer, onScanFailure);
  if (!found.ok) return edgeEmpty(found.reason);

  const edges = found.consumer.dependencies
    .filter(isRuntimeSkillEdge)
    .filter((dep) => edgeMatchesRole(dep, role));
  if (edges.length !== 1) return edgeEmpty("no-single-declared-edge-for-role");

  const provider = findDeclaredSkillProvider(found.exts, edges[0]!.packageName);
  if (!provider) return edgeEmpty("provider-not-found-or-ambiguous");
  // The S2 packaging contract: one `kind:"skill"` extension ships exactly one
  // bundle. Anything else is not a package this projection can mount from.
  if (provider.slugs.length !== 1) return edgeEmpty("provider-is-not-a-one-bundle-skill-package");

  const bundle = toDeclaredSkillBundle(provider, provider.slugs[0]!);
  // reserved-namespace impostor: never mount from it
  if (!bundle) return edgeEmpty("provider-reserved-namespace");
  return { resolution: bundle, reason: null };
}

/**
 * The extension kinds the separation rule makes CONSUMERS: the non-skill kinds
 * that used to embed a bundle. A `kind:"skill"` package is a provider, never a
 * consumer, on this surface.
 */
const DECLARED_EDGE_CONSUMER_KINDS: ReadonlySet<string> = new Set([
  "agent",
  "artifact",
  "connector",
]);

/**
 * Resolve the skill bundle a consumer extension DECLARES a dependency on, by
 * the consumer's package DIRECTORY name (the identity the agent runtime and the
 * llm-bridge carry — a bare slug like `web-research-agent`, never a scoped npm
 * name).
 *
 * Returns null — never throws — when the consumer is unknown or ambiguous, when
 * it is not a consumer kind, when it declares no single runtime skill edge, or when the provider is
 * absent/tombstoned/not a one-bundle skill package. A null means "no
 * declared-edge skill for this extension", which every caller treats as
 * "deliver nothing extra", not as an error. A FAILED lifecycle-status read
 * keeps the provider (fail-open — see the block comment above).
 */
export async function resolveDeclaredSkillEdgeForExtensionDir(
  consumerDirName: string,
): Promise<DeclaredSkillEdgeResolution | null> {
  if (typeof consumerDirName !== "string" || consumerDirName.length === 0) return null;
  // ROLE-LESS only: this surface MOUNTS the resolved bundle as instructions the
  // model follows. An edge declared for the classifier (`matcher`) or for the
  // chat's authoring path (`authoring`) is delivered by those surfaces, not
  // here, and must never be mounted into a run as a fallback.
  return resolveDeclaredSkillEdge((e) => e.pkgDirName === consumerDirName, null, "null");
}

/**
 * {@link resolveDeclaredSkillEdgeForExtensionDir} keyed by the consumer's full
 * npm PACKAGE NAME instead of its bare directory slug (cinatra#5563): two
 * vendors' agents with the same slug are each found by their own name, where
 * the directory slug is ambiguous and resolves to nothing. Same role-less
 * edge, same never-throw contract (a scan failure is a null).
 */
export async function resolveDeclaredSkillEdgeForExtensionPackage(
  consumerPackageName: string,
): Promise<DeclaredSkillEdgeResolution | null> {
  if (typeof consumerPackageName !== "string" || consumerPackageName.length === 0) return null;
  return resolveDeclaredSkillEdge((e) => e.pkgName === consumerPackageName, null, "null");
}

/**
 * Resolve the skill bundle a consumer extension declares for ONE named ROLE,
 * by the consumer's npm PACKAGE NAME — the identity the artifact surfaces
 * carry (`matcherManifestRegistry` entries, the artifact manifest view), as
 * opposed to the bare directory slug the agent runtime and llm-bridge carry.
 *
 * This is the trust anchor the matcher/authoring surfaces re-key onto: a skill
 * is honoured because it is the RESOLVED TARGET of the consumer's declared
 * edge for that role, not because it happens to sit in the consumer's own
 * package. Same fail-closed resolution rules as
 * {@link resolveDeclaredSkillEdgeForExtensionDir}, with ONE difference that
 * matters: a `null` return means "this consumer declares no such edge" — a
 * fact about the DECLARATION — while a filesystem-SCAN FAILURE throws. The
 * callers of this function apply a fail-closed policy to `null` (refuse the
 * skill / refuse the emit), and a policy that refuses work must not be
 * triggered by an fs blip that made the question unanswerable. Callers catch
 * the throw and fall back to their pre-cutover behaviour.
 */
export async function resolveDeclaredSkillEdgeForPackage(
  consumerPackageName: string,
  role: "matcher" | "authoring",
): Promise<DeclaredSkillEdgeResolution | null> {
  return (await resolveDeclaredSkillEdgeForPackageWithReason(consumerPackageName, role)).resolution;
}

/**
 * {@link resolveDeclaredSkillEdgeForPackage} with the emptiness NAMED
 * (cinatra#3091).
 *
 * Identical resolution, identical fail-closed policy, identical throw on a
 * filesystem-scan failure — the only difference is that an empty answer says
 * which step produced it. A caller that must LOG why it fell back to its other
 * trust anchor calls this one and prints the token; a caller that only needs
 * the resolution keeps calling the function above, whose behaviour is
 * byte-for-byte what it was.
 */
export async function resolveDeclaredSkillEdgeForPackageWithReason(
  consumerPackageName: string,
  role: "matcher" | "authoring",
): Promise<DeclaredSkillEdgeOutcome> {
  if (typeof consumerPackageName !== "string" || consumerPackageName.length === 0) {
    return edgeEmpty("consumer-name-missing");
  }
  return resolveDeclaredSkillEdgeWithReason((e) => e.pkgName === consumerPackageName, role, "throw");
}

/**
 * One role-less skill dependency of a consumer, resolved (cinatra#1927).
 * `packageName` is the provider as the consumer DECLARED it (each bundle's own
 * `packageName` is the derived registration name, which can differ for the
 * chat-successor packages). `bundles` holds EVERY skill the provider ships, sorted by slug (plain
 * code-unit order, so the order does not depend on the file system's
 * directory listing), never empty.
 */
export type DeclaredSkillEdgesEntry =
  | { ok: true; packageName: string; bundles: DeclaredSkillEdgeResolution[] }
  | {
      ok: false;
      /** The PROVIDER package the consumer declared. */
      packageName: string;
      reason: Extract<
        DeclaredSkillEdgeEmptyReason,
        | "provider-not-found-or-ambiguous"
        | "provider-is-not-a-one-bundle-skill-package"
        | "provider-reserved-namespace"
      >;
    };

/**
 * All role-less skill dependencies of one consumer, or the consumer-level
 * emptiness (same tokens the single-edge reader uses for these steps).
 */
export type DeclaredSkillEdgesOutcome =
  | { ok: true; edges: DeclaredSkillEdgesEntry[] }
  | {
      ok: false;
      reason: Extract<
        DeclaredSkillEdgeEmptyReason,
        | "consumer-name-missing"
        | "consumer-not-found-or-ambiguous"
        | "consumer-kind-is-not-an-edge-consumer"
      >;
    };

/**
 * Resolve EVERY role-less, runtime, required skill dependency a consumer
 * declares, by the consumer's npm PACKAGE NAME (cinatra#1927). The sibling of
 * {@link resolveDeclaredSkillEdgeForPackage}, which refuses a consumer unless
 * it declares exactly one such edge.
 *
 * Same consumer and provider checks as the single-edge reader (they share the
 * helpers): the consumer is exactly one scanned package of a consumer kind;
 * each edge is `kind:"skill"`, `edgeType:"runtime"`, `requirement:"required"`
 * and carries NO `role` (a roled edge is delivered by its own surface); each
 * provider is exactly one installed, non-tombstoned `kind:"skill"` package and
 * not a reserved-namespace impostor. Like the single reader, the declared
 * version constraint is not re-checked here.
 *
 * Differences, all on purpose:
 *  - `edges` is in DECLARED order, one entry per distinct provider (a provider
 *    declared twice is delivered once, at its first position).
 *  - A failed edge is an entry with its reason token; the other edges still
 *    resolve, so the caller decides per edge whether to refuse or degrade.
 *  - A provider that ships several skills yields them all in `bundles`, sorted
 *    by slug. (The single reader refuses that case and still does.) A provider
 *    that ships none fails with `provider-is-not-a-one-bundle-skill-package`.
 *  - A consumer with no such edge is `{ ok: true, edges: [] }`.
 *
 * Does not throw for a missing, ambiguous or malformed consumer or provider. A
 * filesystem-SCAN failure throws, exactly as
 * {@link resolveDeclaredSkillEdgeForPackage} does: an unanswerable question is
 * not an empty answer.
 *
 * `options.consumerRoot: "bundled"` restricts the CONSUMER to a package under
 * the bundled root (see {@link DeclaredEdgeConsumerOptions}); a consumer found
 * only elsewhere gives `consumer-not-found-or-ambiguous`.
 */
export async function resolveDeclaredSkillEdgesForPackage(
  consumerPackageName: string,
  options?: DeclaredEdgeConsumerOptions,
): Promise<DeclaredSkillEdgesOutcome> {
  if (typeof consumerPackageName !== "string" || consumerPackageName.length === 0) {
    return { ok: false, reason: "consumer-name-missing" };
  }
  const found = await findDeclaredEdgeConsumer(
    (e) => e.pkgName === consumerPackageName,
    "throw",
    options,
  );
  if (!found.ok) {
    return {
      ok: false,
      reason: found.reason as Extract<DeclaredSkillEdgesOutcome, { ok: false }>["reason"],
    };
  }

  const providerNames: string[] = [];
  for (const dep of found.consumer.dependencies) {
    if (!isRuntimeSkillEdge(dep) || !edgeMatchesRole(dep, null)) continue;
    if (!providerNames.includes(dep.packageName)) providerNames.push(dep.packageName);
  }

  const edges: DeclaredSkillEdgesEntry[] = providerNames.map((packageName) => {
    const provider = findDeclaredSkillProvider(found.exts, packageName);
    if (!provider) return { ok: false, packageName, reason: "provider-not-found-or-ambiguous" };
    if (provider.slugs.length === 0) {
      return { ok: false, packageName, reason: "provider-is-not-a-one-bundle-skill-package" };
    }
    const bundles: DeclaredSkillEdgeResolution[] = [];
    for (const slug of [...provider.slugs].sort()) {
      const bundle = toDeclaredSkillBundle(provider, slug);
      if (!bundle) return { ok: false, packageName, reason: "provider-reserved-namespace" };
      bundles.push(bundle);
    }
    return { ok: true, packageName, bundles };
  });
  return { ok: true, edges };
}

// ---------------------------------------------------------------------------
// Superseded chat-namespace retirement (cinatra#2090 S3 fold).
// ---------------------------------------------------------------------------

/**
 * EXACT-ID retirement of superseded extension-registered workspace skills
 * (cinatra#2090 S3 fold). The store is upsert-only for extension registration
 * and `isCustom`-preserving, so a catalog row whose slug was absorbed or
 * renamed by a package consolidation survives forever unless something
 * removes it — and a stale `@cinatra-ai/chat:<old-slug>` row keeps resolving
 * for matching/injection long after its package stopped shipping the bundle.
 *
 * Deliberately NARROW, never a namespace sweep:
 *   - only ids in the caller's EXACT list are touched (never "everything in
 *     the namespace that isn't current" — a user/personal row that happens to
 *     share the namespace must survive);
 *   - a row is only removed when it is NOT personally owned and NOT
 *     agent-bound (`ownerUserId`/`agentId` unset — the shape extension
 *     registration writes);
 *   - disk removal reuses the same lexical + realpath confinement as
 *     `deleteCustomSkill` (nothing outside the store/data roots is deleted).
 *
 * Idempotent: ids with no matching row are skipped silently. Returns the ids
 * actually retired.
 */
export async function retireExtensionSkillsByExactId(
  skillIds: readonly string[],
  opts?: {
    /**
     * An EXTRA condition re-evaluated against the freshly-read row, at the
     * moment of retirement (cinatra#2398). A caller that selected its
     * candidates from an earlier read passes the same predicate here, so a row
     * that changed in between — a concurrent write that turned it into a custom
     * skill, or moved it out of extension provenance — is not deleted on the
     * strength of a stale observation.
     */
    require?: (skill: PersistedSkill) => boolean;
  },
): Promise<string[]> {
  if (skillIds.length === 0) return [];
  const catalog = await readSkillsCatalog();
  const wanted = new Set(skillIds);
  const toRetire = catalog.skills.filter(
    (skill) =>
      wanted.has(skill.id) &&
      !skill.ownerUserId &&
      !skill.agentId &&
      (opts?.require === undefined || opts.require(skill)),
  );
  if (toRetire.length === 0) return [];
  const retiredIds = new Set(toRetire.map((s) => s.id));

  replaceSkillCatalogInDatabase({
    skillPackages: catalog.skillPackages,
    skills: catalog.skills.filter((skill) => !retiredIds.has(skill.id)),
  });

  for (const skill of toRetire) {
    const skillDiskDir = skill.sourcePath ? path.dirname(skill.sourcePath) : null;
    if (!skillDiskDir) continue;
    const resolvedSkillDiskDir = path.resolve(skillDiskDir);
    const storeRoot = path.resolve(getSkillStoreRootPath());
    const legacyRoot = path.resolve(getSkillsDataRootPath());
    const insideStore =
      resolvedSkillDiskDir.startsWith(storeRoot + path.sep) &&
      isRealpathContained(resolvedSkillDiskDir, storeRoot);
    const insideLegacy =
      resolvedSkillDiskDir.startsWith(legacyRoot + path.sep) &&
      isRealpathContained(resolvedSkillDiskDir, legacyRoot);
    if (insideStore || insideLegacy) {
      await rm(resolvedSkillDiskDir, { recursive: true, force: true });
    }
  }
  commitSkillChange(
    `skill: retire superseded extension skills (${[...retiredIds].join(", ")})`,
  ).catch(() => undefined);

  try { revalidatePath("/skills"); } catch { /* best-effort: non-RSC contexts (boot/instrumentation) lack the static-generation store */ }

  return [...retiredIds];
}


/**
 * The `@cinatra-ai/chat:<slug>` catalog rows the retired
 * `@cinatra-ai/assistant-skills` pack registered whose slug NO LONGER exists
 * in the successor bundle set. Registration is upsert-only and the store
 * preserves `isCustom` rows, so without an explicit retirement these rows
 * survive the fold and keep resolving (matching, injection, shell mounts)
 * even though no installed package ships their bundle any more.
 *
 * EXACT ids, frozen at the fold: the successor routers keep
 * `chat-assistant-core`, `company-research` and `blog-content` under the same
 * namespace (those ids are NOT here), and `chat-hitl-prompt-drive` moved to
 * the internal package's own namespace (its OLD chat-namespace id IS here).
 * Never widen this to a namespace sweep — see
 * `retireExtensionSkillsByExactId`.
 */
export const RETIRED_CHAT_NAMESPACE_SKILL_IDS = [
  "@cinatra-ai/chat:chat-extension-authoring-core",
  "@cinatra-ai/chat:chat-agent-authoring",
  "@cinatra-ai/chat:chat-workflow-extension-authoring",
  "@cinatra-ai/chat:chat-artifact-extension-authoring",
  "@cinatra-ai/chat:chat-skill-extension-authoring",
  "@cinatra-ai/chat:chat-agent-dispatch",
  "@cinatra-ai/chat:chat-campaign-creation",
  "@cinatra-ai/chat:chat-appointment-schedules",
  "@cinatra-ai/chat:chat-run-polling",
  "@cinatra-ai/chat:chat-create-artifact",
  "@cinatra-ai/chat:chat-workflow-authoring",
  "@cinatra-ai/chat:chat-extension-discovery",
  "@cinatra-ai/chat:create-campaign",
  "@cinatra-ai/chat:create-trigger",
  "@cinatra-ai/chat:chat-hitl-prompt-drive",
  // cinatra#6322: the extension-authoring router left the chat. Its package now
  // registers under its own scoped name, so the old chat-namespace row retires.
  "@cinatra-ai/chat:chat-extension-authoring",
] as const;

let retiredSupersededChatSkills: Promise<void> | null = null;
// True once a retirement run has completed WITHOUT failing in this process.
let retiredSupersededChatSkillsSettled = false;

/**
 * READ-ONLY: true once this process has completed the superseded chat-skill
 * retirement without a failure. It starts no retirement and reads no store.
 */
export function isSupersededChatSkillRetirementSettled(): boolean {
  return retiredSupersededChatSkillsSettled;
}

/**
 * Idempotent, memoized-per-process retirement of the superseded
 * chat-namespace rows, run AFTER the successor bundle registers (the caller
 * sequences it). Failures clear the memo so a later turn retries; they never
 * propagate — a failed cleanup must not take down a chat turn.
 */
export function retireSupersededChatSkillsOnce(): Promise<void> {
  if (retiredSupersededChatSkills) return retiredSupersededChatSkills;
  retiredSupersededChatSkills = (async () => {
    const retired = await retireExtensionSkillsByExactId(RETIRED_CHAT_NAMESPACE_SKILL_IDS);
    if (retired.length > 0) {
      console.log(
        `[cinatra:skills] retired ${retired.length} superseded chat skill row(s): ${retired.join(", ")}`,
      );
    }
    retiredSupersededChatSkillsSettled = true;
  })().catch((err) => {
    retiredSupersededChatSkills = null;
    console.warn(
      "[cinatra:skills] superseded chat-skill retirement failed (will retry):",
      err instanceof Error ? err.message : err,
    );
  });
  return retiredSupersededChatSkills;
}

import { missingRunSkillIds } from "@cinatra-ai/skills/run-skill";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import {
  readAgentCatalogFromDatabase,
  readAgentSkillExclusionsFromDatabase,
  readCustomSkillAssignmentsForAgent,
  readSkillLifecycleStates,
  readSystemGlobalSkillIdsForAgent,
  replaceAgentCatalogInDatabase,
  replaceAgentSkillExclusionsInDatabase,
} from "@/lib/database";
// The DIRECTLY ASSIGNED skill tier (cinatra#2347, epic #2345) — read +
// resolution-time revalidation behind one non-rejecting seam.
import {
  resolveAssignedSkillTier,
  revalidateAgainstCatalogSnapshot,
  type AssignedSkillDeliveryScope,
} from "@/lib/agent-assigned-skills-injection";
import { readAssignedSkillsForAgentPackage } from "@/lib/agent-assigned-skills-store";
import { readRunSkillChoice } from "@/lib/run-selected-skill-revisions";
import {
  resolveAssignmentScopeChain,
  resolveEffectiveAssignedSkills,
  type AssignedSkillScopeRow,
} from "@cinatra-ai/agents/effective-assigned-skills";

// Actor filter shape used by the read-path union below.
// Includes `platformRole` so the visibility predicate
// (`filterMatchRowsByVisibility`) can short-circuit for platform admins.
type AssignedSkillsActorContext = {
  principalId: string;
  principalType?: string;
  organizationId?: string;
  teamIds?: string[];
  projectIds?: string[];
  platformRole?: "platform_admin" | "member";
};
import {
  readSkillsCatalog,
  readSkillsCatalogSnapshot,
  resolveEffectiveSkillAccessPolicy,
  skillMatchesStore,
  filterMatchRowsByVisibility,
  isRuntimeDeliverableLifecycleState,
  MANUAL_VERSION,
  type VisibilitySkillMeta,
  type SkillMatchRow,
} from "@cinatra-ai/skills";
// Installed-agent reads use `readInstalledAgentTemplates`, which filters
// status to active/published and excludes drafts.
import { readInstalledAgentTemplates } from "@cinatra-ai/agents/store";
import {
  DEFINITION_PLACES,
  classifyAgentSourceDirs,
  warnAgentSource,
  type AgentSourceCandidate,
} from "@cinatra-ai/agents/agent-source-dirs";
// Provider-declared agents live under `<installDir>/cinatra/<slug>/`
// and are NOT in `agent_templates`. The matcher's "agents" axis must union the
// DB-installed templates with the filesystem-provided agents so users see
// agents like email-drafting-agent, web-scrape-agent, etc. Mirrors the
// `handleAgentBuilderGitList` resolution order in packages/agents/src/mcp/handlers.ts.
import { resolveAgentRuntimeMountDir } from "@cinatra-ai/agents/agent-runtime-mount";
// cinatra#538 (defect 2 — approved≠runnable): the picker must enumerate the
// operator's OWN vendor dir, not only the first-party "cinatra-ai" one. Post-#537,
// user agents are written under `<installRoot>/<operator-vendor>/...` (e.g.
// `marcushorndt-local`), so a picker that scans only `cinatra-ai` misses them.
// Mirrors `safeVendorSegmentsForRead()` in
// packages/agents/src/mcp/agent-source-paths.ts (operator vendor first, then
// first-party, deduped, filesystem-safe).
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import { isSafePathSegment } from "@cinatra-ai/registries";

type FlatFrontmatterValue = string | string[];

export type PersistedAgent = {
  id: string;
  identifier: string;
  packageId: string;
  packageName: string;
  packageSlug: string;
  humanReadableName: string;
  description: string;
  frontmatter: Record<string, FlatFrontmatterValue>;
  frontmatterRaw?: string;
  content: string;
  sourcePath: string;
  keywords: string[];
};

export type AgentSkillMatch = {
  id: string;
  agentId: string;
  skillId: string;
  score: number;
  rationale: string;
};

export type AgentSkillExclusion = {
  id: string;
  agentId: string;
  skillId: string;
  reason: string;
};

function slugify(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function titleize(value: string) {
  return value
    .split(/[-_\s]+/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function parseFrontmatter(content: string) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) {
    return {
      attributes: {} as Record<string, FlatFrontmatterValue>,
      raw: "",
      body: content,
    };
  }

  const attributes: Record<string, FlatFrontmatterValue> = {};

  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();
    if (!line || rawLine.startsWith("  ") || rawLine.startsWith("\t")) {
      continue;
    }

    const separatorIndex = line.indexOf(":");
    if (separatorIndex < 0) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim().replace(/^["']|["']$/g, "");
    if (!value) {
      attributes[key] = "";
      continue;
    }

    attributes[key] = value.includes(",")
      ? value.split(",").map((entry) => entry.trim()).filter(Boolean)
      : value;
  }

  return {
    attributes,
    raw: match[1],
    body: content.slice(match[0].length),
  };
}

function normalizeStringArray(value: FlatFrontmatterValue | undefined) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }

  if (typeof value === "string" && value.trim()) {
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  }

  return [];
}

type PackageSkillDocument = {
  relativePath: string;
  name: string;
  description: string;
  body: string;
};

function collectPackageSkillDocuments(searchRootPath: string, relativeDirectoryPath = ""): PackageSkillDocument[] {
  if (!existsSync(searchRootPath)) {
    return [];
  }

  const skillFilePath = path.join(searchRootPath, "SKILL.md");
  if (existsSync(skillFilePath)) {
    const content = readFileSync(skillFilePath, "utf8");
    const { attributes, body } = parseFrontmatter(content);

    return [
      {
        relativePath: relativeDirectoryPath || path.basename(searchRootPath),
        name:
          typeof attributes.name === "string" && attributes.name.trim()
            ? attributes.name.trim()
            : titleize(path.basename(searchRootPath)),
        description:
          typeof attributes.description === "string" && attributes.description.trim()
            ? attributes.description.trim()
            : `${titleize(path.basename(searchRootPath))} package skill.`,
        body: body.trim(),
      },
    ];
  }

  const ignoredDirectoryNames = new Set([".git", ".github", "node_modules", "src", "agents", "references", "assets", "scripts"]);
  const collected: PackageSkillDocument[] = [];

  for (const entry of readdirSync(searchRootPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || ignoredDirectoryNames.has(entry.name)) {
      continue;
    }

    const childPath = path.join(searchRootPath, entry.name);
    const childRelativePath = relativeDirectoryPath ? path.join(relativeDirectoryPath, entry.name) : entry.name;
    collected.push(...collectPackageSkillDocuments(childPath, childRelativePath));
  }

  return collected;
}

function buildAgentContentFromPackageSkills(skillDocuments: PackageSkillDocument[]) {
  return skillDocuments
    .map((skillDocument) =>
      [
        `## ${skillDocument.name}`,
        `Path: skills/${skillDocument.relativePath}/SKILL.md`,
        `Description: ${skillDocument.description}`,
        "",
        skillDocument.body,
      ].join("\n"),
    )
    .join("\n\n");
}

function discoverInstalledAgents(): PersistedAgent[] {
  const packagesDirectoryPath = path.join(process.cwd(), "packages");
  if (!existsSync(packagesDirectoryPath)) {
    return [];
  }

  const discovered: PersistedAgent[] = [];

  for (const entry of readdirSync(packagesDirectoryPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const packageRootPath = path.join(packagesDirectoryPath, entry.name);
    const rootSkillPath = path.join(packageRootPath, "SKILL.md");
    const packageSkillsRootPath = path.join(packageRootPath, "skills");
    const packageJsonPath = path.join(packageRootPath, "package.json");

    if (!existsSync(packageJsonPath)) {
      continue;
    }

    const packageSkillDocuments = collectPackageSkillDocuments(packageSkillsRootPath);
    if (!existsSync(rootSkillPath) && packageSkillDocuments.length === 0) {
      continue;
    }

    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      name?: string;
    };
    const rootSkillContent = existsSync(rootSkillPath) ? readFileSync(rootSkillPath, "utf8") : "";
    const { attributes, raw, body } = parseFrontmatter(rootSkillContent);
    const packageId = String(packageJson.name ?? entry.name);
    const packageSlug = slugify(packageId.replace(/^@[^/]+\//, "") || entry.name);
    const identifier = typeof attributes.identifier === "string" && attributes.identifier.trim()
      ? attributes.identifier.trim()
      : packageSlug;
    const humanReadableName =
      typeof attributes.display_name === "string" && attributes.display_name.trim()
        ? attributes.display_name.trim()
        : typeof attributes.name === "string" && attributes.name.trim()
          ? titleize(attributes.name)
          : titleize(packageSlug);
    const description =
      typeof attributes.description === "string" && attributes.description.trim()
        ? attributes.description.trim()
        : packageSkillDocuments.length > 0
          ? packageSkillDocuments.map((skillDocument) => skillDocument.description).join(" ")
        : `${humanReadableName} agent package.`;
    const keywords = [
      identifier,
      humanReadableName,
      description,
      ...normalizeStringArray(attributes.keywords),
      ...packageSkillDocuments.flatMap((skillDocument) => [skillDocument.name, skillDocument.description, skillDocument.relativePath]),
    ]
      .flatMap((value) => String(value).split(","))
      .map((value) => value.trim())
      .filter(Boolean);

    discovered.push({
      id: identifier,
      identifier,
      packageId,
      packageName: humanReadableName,
      packageSlug,
      humanReadableName,
      description,
      frontmatter: attributes,
      frontmatterRaw: raw,
      content: packageSkillDocuments.length > 0 ? buildAgentContentFromPackageSkills(packageSkillDocuments) : body.trim(),
      sourcePath: packageSkillDocuments.length > 0 ? packageSkillsRootPath : rootSkillPath,
      keywords,
    });
  }

  return discovered.sort((left, right) => left.humanReadableName.localeCompare(right.humanReadableName));
}

function normalizeStoredAgent(record: Record<string, unknown>): PersistedAgent | null {
  if (
    typeof record.id !== "string" ||
    typeof record.identifier !== "string" ||
    typeof record.packageId !== "string" ||
    typeof record.packageName !== "string" ||
    typeof record.packageSlug !== "string" ||
    typeof record.humanReadableName !== "string" ||
    typeof record.description !== "string" ||
    typeof record.content !== "string" ||
    typeof record.sourcePath !== "string" ||
    typeof record.frontmatter !== "object" ||
    record.frontmatter === null
  ) {
    return null;
  }

  const frontmatterEntries: Array<[string, FlatFrontmatterValue]> = [];
  for (const [key, value] of Object.entries(record.frontmatter as Record<string, unknown>)) {
    if (typeof value === "string") {
      frontmatterEntries.push([key, value]);
      continue;
    }

    if (Array.isArray(value)) {
      frontmatterEntries.push([key, value.filter((entry): entry is string => typeof entry === "string")]);
    }
  }

  const frontmatter = Object.fromEntries(frontmatterEntries) as Record<string, FlatFrontmatterValue>;

  return {
    id: record.id,
    identifier: record.identifier,
    packageId: record.packageId,
    packageName: record.packageName,
    packageSlug: record.packageSlug,
    humanReadableName: record.humanReadableName,
    description: record.description,
    frontmatter,
    frontmatterRaw: typeof record.frontmatterRaw === "string" ? record.frontmatterRaw : undefined,
    content: record.content,
    sourcePath: record.sourcePath,
    keywords: Array.isArray(record.keywords) ? record.keywords.filter((entry): entry is string => typeof entry === "string") : [],
  };
}

function normalizeStoredExclusion(record: Record<string, unknown>): AgentSkillExclusion | null {
  if (
    typeof record.id !== "string" ||
    typeof record.agentId !== "string" ||
    typeof record.skillId !== "string" ||
    typeof record.reason !== "string"
  ) {
    return null;
  }

  return {
    id: record.id,
    agentId: record.agentId,
    skillId: record.skillId,
    reason: record.reason,
  };
}

function catalogSignature(agents: PersistedAgent[]) {
  return JSON.stringify(
    [...agents].sort((left, right) => left.id.localeCompare(right.id)).map((agent) => ({
      ...agent,
      keywords: [...agent.keywords].sort(),
    })),
  );
}


export async function syncInstalledAgentsToDatabase() {
  const scannedAgents = discoverInstalledAgents();
  const current = readAgentCatalogFromDatabase();
  const storedAgents = Array.isArray(current.agents)
    ? current.agents.map((entry) => normalizeStoredAgent(entry)).filter((entry): entry is PersistedAgent => entry !== null)
    : [];

  if (catalogSignature(scannedAgents) !== catalogSignature(storedAgents)) {
    replaceAgentCatalogInDatabase({ agents: scannedAgents });
  }

  return scannedAgents;
}

/**
 * Canonical "installed runnable agents" reader for the skill matcher.
 *
 * The retired `readAgentsCatalog()` (removed by the dead-code sweep once the
 * matcher switched here) returned a filesystem scan of `packages/*`: workspace
 * build packages, not user-installed runnable agents. The matcher axis must be
 * installed agents × skills.
 *
 * The CORRECT axis is `agent_templates WHERE packageName IS NOT NULL
 * AND status IN ('active', 'published')`. Drafts are excluded (they're not runnable);
 * workspace packages are excluded (they're not user-facing agents).
 *
 * Existing skill_matches rows keyed by workspace package IDs become orphans
 * after this switch — by design. Reader-side defensive filtering in
 * `matchAgentsToSkills()` already drops rows
 * whose agent_id is not in the live catalog, so no destructive migration
 * is needed.
 *
 * Mapped to the same `PersistedAgent` shape as the retired catalog reader so
 * downstream `adaptAgentForMatching()` and existing call sites work
 * unchanged.
 */
// First-party on-disk vendor segment (the `@cinatra-ai` scope WITHOUT npm's
// leading "@"). Mirrors `DEFAULT_VENDOR_SEGMENT` in
// packages/agents/src/mcp/agent-source-paths.ts.
const PROVIDER_DEFAULT_VENDOR_SEGMENT = "cinatra-ai";

/**
 * The deduped, FILESYSTEM-SAFE vendor-segment candidates the picker probes:
 * the operator's OWN vendor segment FIRST (where agents authored on THIS
 * instance are written post-#537), then the first-party "cinatra-ai" segment
 * so bundled/installed first-party agents still resolve.
 *
 * cinatra#538: without the operator segment an approved/published user agent
 * (e.g. `@marcushorndt-local/...`, materialized under
 * `<installRoot>/marcushorndt-local/...`) never surfaced in `/agents`.
 *
 * Source of truth: the operator's instance identity (`instanceNamespace`,
 * which `readInstanceIdentity` already normalizes from the legacy `vendorName`
 * key). Unsafe identity-derived segments are DROPPED (not thrown): a malformed
 * identity must not crash a read, it just yields no probe under that segment.
 * The first-party default is always retained. Mirrors
 * `safeVendorSegmentsForRead()` in agent-source-paths.ts.
 */
function safeProviderVendorSegments(options: { failOnUnreadable?: boolean } = {}): string[] {
  const out: string[] = [];
  let instanceSegment = PROVIDER_DEFAULT_VENDOR_SEGMENT;
  try {
    const identity = readInstanceIdentity();
    if (identity?.instanceNamespace) instanceSegment = identity.instanceNamespace;
  } catch (err) {
    if (options.failOnUnreadable) throw err;
    // A read failure must not crash the picker — fall back to first-party only.
    console.warn("[agents-store] readInstanceIdentity failed:", err);
  }
  for (const seg of [instanceSegment, PROVIDER_DEFAULT_VENDOR_SEGMENT]) {
    if (isSafePathSegment(seg) && !out.includes(seg)) out.push(seg);
  }
  return out;
}

/**
 * Filesystem walker for provider-declared agents: agents
 * shipped on disk under `<installDir>/cinatra/<slug>/` and not yet installed
 * in `agent_templates`). Returns a `PersistedAgent[]` keyed by the npm
 * `packageName` from `metadata.cinatra.packageName`, top-level `packageName`,
 * or sibling `package.json#name` — falling back through the same precedence
 * as `handleAgentBuilderGitList`. Agents without a resolvable packageName
 * are dropped silently (they cannot be keyed in `cinatra.skill_matches`).
 *
 * Errors:
 *   - Per-agent parse / read errors are swallowed; the agent is skipped.
 *   - Root-directory enumeration errors propagate iff `throwOnError: true`,
 *     so the matcher caller can fail closed (mirrors `readInstalledAgentTemplates`).
 *   - `failOnUnreadable`, set with `throwOnError` by the check of a recorded
 *     choice: an identity or a path of a vendor folder that cannot be read fails
 *     too, and only a missing path counts as missing. The flat layout is never
 *     read, so it stays as it is.
 */
export function readProviderDeclaredAgents(
  options: { throwOnError?: boolean; failOnUnreadable?: boolean } = {},
): PersistedAgent[] {
  let installRoot: string;
  try {
    installRoot = resolveAgentRuntimeMountDir();
  } catch (err) {
    if (options.throwOnError) throw err;
    console.warn("[agents-store] resolveAgentRuntimeMountDir failed:", err);
    return [];
  }

  const isThere = (target: string): boolean => {
    if (!options.failOnUnreadable) return existsSync(target);
    try {
      statSync(target);
      return true;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw err;
    }
  };

  if (!isThere(installRoot)) return [];

  // cinatra#538: collect one candidate per on-disk location where an agent
  // actually exists — the operator's OWN vendor dir AND the first-party
  // "cinatra-ai" dir for the new `<vendor>/<slug>/` layout, plus the legacy/flat
  // top-level layout. Resolution is PER-VENDOR (not "operator-first, first
  // hit"), so a same-slug agent under the operator vendor and under "cinatra-ai"
  // BOTH surface as distinct packageIds — the operator dir no longer shadows a
  // same-slug first-party agent. Without enumerating the operator vendor dir at
  // all, an approved user agent materialized under
  // `<installRoot>/<operator-vendor>/...` never surfaced in `/agents`.
  const candidates: Array<{ oasSourcePath: string; siblingPkgPaths: string[] }> = [];
  const vendorSegments = safeProviderVendorSegments(options);

  // Which directories are agent sources, and in what state, is decided by one
  // classifier (cinatra#4920, shared with the listing handler and the boot
  // ingest); the walk and its error handling are this reader's own, as before:
  // `<vendor>/<slug>/cinatra/oas.json` is read; any other directory that looks
  // like an agent source (an old-layout file, a flat <installDir>/<slug>/) is
  // named in a warning, never read.
  const present = (dir: string) => DEFINITION_PLACES.filter((place) => isThere(path.join(dir, place)));
  const looked: AgentSourceCandidate[] = [];

  // New layout: <installDir>/<vendor>/<slug>/
  for (const vendor of vendorSegments) {
    const vendorDir = path.join(installRoot, vendor);
    if (!isThere(vendorDir)) continue;
    try {
      for (const sub of readdirSync(vendorDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const dir = path.join(vendorDir, sub.name);
        looked.push({ dir, flat: false, present: present(dir) });
      }
    } catch (err) {
      if (options.throwOnError) throw err;
      console.warn("[agents-store] readdir vendor dir failed:", err);
    }
  }

  // Alternate/legacy layout: <installDir>/<slug>/.
  type DirEntry = { name: string; isDirectory: () => boolean };
  let topEntries: DirEntry[] = [];
  try {
    topEntries = readdirSync(installRoot, { withFileTypes: true }) as unknown as DirEntry[];
  } catch (err) {
    if (options.throwOnError) throw err;
    console.warn("[agents-store] readdir install root failed:", err);
  }
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(installRoot, entry.name);
    // Only named in a warning, never read: it can hide no installed agent.
    looked.push({ dir, flat: true, present: DEFINITION_PLACES.filter((place) => existsSync(path.join(dir, place))) });
  }
  for (const source of classifyAgentSourceDirs(looked, { root: installRoot, vendors: vendorSegments })) {
    if (source.state === "read") {
      candidates.push({
        oasSourcePath: source.definitionPath,
        siblingPkgPaths: [path.join(source.dir, "package.json")],
      });
    }
    // A directory that is REPORTED, or READ but shadowed by another directory
    // with its slug, gets its report line; which one a by-slug read selects
    // does not change which agents are surfaced here.
    warnAgentSource(source);
  }

  const persisted: PersistedAgent[] = [];
  const seenPackageIds = new Set<string>();
  for (const { oasSourcePath, siblingPkgPaths } of candidates) {
    let agentJson: Record<string, unknown>;
    try {
      agentJson = JSON.parse(readFileSync(oasSourcePath, "utf8")) as Record<string, unknown>;
    } catch (err) {
      // When `throwOnError: true` (matcher write path), per-agent JSON
      // parse failures must propagate. Silently
      // skipping would omit a provider agent and persist a misleading
      // Matches projection. Default callers (UI/inline-eval) keep the
      // permissive skip + warn behavior.
      if (options.throwOnError) {
        throw err instanceof Error
          ? new Error(`failed to parse OAS source at ${oasSourcePath}: ${err.message}`)
          : err;
      }
      console.warn(
        `[agents-store] failed to parse OAS source at ${oasSourcePath}:`,
        err,
      );
      continue;
    }

    const cinatraMeta = (agentJson.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;

    let packageName: string | null =
      (cinatraMeta?.packageName as string | null | undefined)
        ?? (agentJson.packageName as string | null | undefined)
        ?? null;
    let description: string | null = (agentJson.description as string | null | undefined) ?? null;
    const displayName = (agentJson.name as string | null | undefined) ?? null;

    if (!packageName || !description) {
      for (const pkgPath of siblingPkgPaths) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
            name?: unknown;
            description?: unknown;
          };
          if (!packageName && typeof pkg.name === "string" && pkg.name.trim()) {
            packageName = pkg.name;
          }
          if (!description && typeof pkg.description === "string" && pkg.description.trim()) {
            description = pkg.description;
          }
          if (packageName && description) break;
        } catch (err) {
          // When `throwOnError: true`, a malformed *existing* sibling
          // package.json must propagate
          // (otherwise an agent that legitimately needed the fallback for
          // packageName gets silently dropped). A missing file (ENOENT)
          // is fine — the next candidate is probed. Default callers keep
          // the permissive "try next candidate" behavior.
          if (options.throwOnError && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err instanceof Error
              ? new Error(
                  `failed to read sibling package.json at ${pkgPath} for agent ${oasSourcePath}: ${err.message}`,
                )
              : err;
          }
          /* try next candidate */
        }
      }
    }

    // Drop agents with no resolvable packageName — `cinatra.skill_matches`
    // is keyed by packageId and we cannot persist matches without one.
    if (!packageName) continue;
    // cinatra#538: dedupe by packageId. Distinct vendors yield distinct
    // packageIds (both kept); the same packageId resolved twice (e.g. a new- and
    // legacy-layout copy of one agent) collapses to a single entry.
    if (seenPackageIds.has(packageName)) continue;
    seenPackageIds.add(packageName);

    const derivedSlug = slugify(packageName.replace(/^@[^/]+\//, "") || packageName);
    const humanReadableName = displayName?.trim() || derivedSlug;

    persisted.push({
      id: derivedSlug,
      identifier: derivedSlug,
      packageId: packageName,
      packageName: humanReadableName,
      packageSlug: derivedSlug,
      humanReadableName,
      description: description?.trim() ?? "",
      frontmatter: {},
      content: "",
      sourcePath: "",
      keywords: [derivedSlug, humanReadableName].filter(Boolean),
    });
  }

  return persisted;
}

export async function readAgentsForSkillMatching(
  options: { throwOnError?: boolean; failOnUnreadable?: boolean } = {},
): Promise<PersistedAgent[]> {
  // The matcher write path must NOT silently overwrite
  // cinatra.skill_matches projection with [] on a transient
  // upstream failure. `throwOnError: true` propagates; default behavior
  // remains defensive for read-only UI / inline-eval / personal-skill
  // form callers where surfacing an empty list is the right UX.
  const templates = await (options.throwOnError
    ? readInstalledAgentTemplates()
    : readInstalledAgentTemplates().catch((err) => {
        console.warn("[agents-store] readInstalledAgentTemplates failed:", err);
        return [];
      }));

  const fromDb = templates.flatMap<PersistedAgent>((t) => {
    const packageId = t.packageName;
    if (!packageId) return [];
    const packageSlug = slugify(
      packageId.replace(/^@[^/]+\//, "") || packageId,
    );
    return [{
      id: packageSlug,
      identifier: packageSlug,
      packageId,
      packageName: t.name || packageSlug,
      packageSlug,
      humanReadableName: t.name || packageSlug,
      description: t.description || "",
      frontmatter: {},
      content: "",
      sourcePath: "",
      keywords: [packageSlug, t.name || packageSlug].filter(Boolean),
    }];
  });

  // Union the DB-installed templates with the provider-declared
  // agents on disk. DB row wins on packageId collision (a published template
  // typically carries richer metadata than the on-disk shell).
  const fromFilesystem = readProviderDeclaredAgents(options);
  const byPackageId = new Map<string, PersistedAgent>();
  for (const agent of fromDb) byPackageId.set(agent.packageId, agent);
  for (const agent of fromFilesystem) {
    if (!byPackageId.has(agent.packageId)) byPackageId.set(agent.packageId, agent);
  }
  return Array.from(byPackageId.values());
}

/**
 * Project canonical `skill_matches` rows into the `AgentSkillMatch`
 * compatibility shape. Pure — no reads, no writes — and the single source of
 * the projection for both `matchAgentsToSkills()` and the compatibility reader
 * `readAgentSkillMatches()`: the same defensive filter (drop rows whose agent
 * or skill left the catalog), the same packageId→slug remap, and the same
 * 0.000-1.000 → 0-100 score scale.
 */
export function projectMatchedRowsToAgentSkillMatches(
  agents: ReadonlyArray<{ packageId: string; id: string }>,
  liveSkillIds: ReadonlySet<string>,
  matchedRows: ReadonlyArray<SkillMatchRow>,
): { matches: AgentSkillMatch[]; mostRecentEvaluatedAt: Date | null } {
  const agentIdByPackageId = new Map<string, string>();
  for (const agent of agents) {
    agentIdByPackageId.set(agent.packageId, agent.id);
  }

  const matches: AgentSkillMatch[] = [];
  let mostRecentEvaluatedAt: Date | null = null;
  for (const row of matchedRows) {
    const agentSlug = agentIdByPackageId.get(row.agentId);
    if (!agentSlug) continue; // agent no longer installed
    if (!liveSkillIds.has(row.skillId)) continue; // skill no longer installed
    const score = row.score ?? 0;
    matches.push({
      id: `${agentSlug}:${row.skillId}`,
      agentId: agentSlug,
      skillId: row.skillId,
      // Compatibility shape uses 0-100; skill_matches stores 0.000-1.000. Scale up.
      score: Math.round(score * 100),
      rationale: row.rationale ?? `${row.source} match`,
    });
    if (!mostRecentEvaluatedAt || row.evaluatedAt > mostRecentEvaluatedAt) {
      mostRecentEvaluatedAt = row.evaluatedAt;
    }
  }
  return { matches, mostRecentEvaluatedAt };
}

/**
 * `matchAgentsToSkills()` is a thin reader over the canonical
 * `skill_matches` table.
 *
 * level=agent self-match remains in-memory (no DB read, no LLM call): these
 * rows are never persisted to skill_matches because they are derivable from
 * the catalog at zero cost.
 *
 * Rows whose agentId or skillId is no longer present in the live catalogs are
 * filtered out so a missed cleanup hook does not leak ghost matches.
 */
export async function matchAgentsToSkills() {
  // "Agents" axis = installed runnable agents only.
  // Workspace-package scans and draft templates are
  // excluded via `readAgentsForSkillMatching()`. Orphan rows whose agent_id is
  // not in the live catalog are dropped by the defensive filter below.
  // The matcher path fails closed on any upstream read error so a false-empty
  // read does not surface a derived-self-only or empty projection to callers;
  // both reads throw and the caller (cron + admin-triggered job) surfaces it.
  const [agents, skillCatalog, matchedRows] = await Promise.all([
    readAgentsForSkillMatching({ throwOnError: true }),
    readSkillsCatalog(),
    skillMatchesStore.readAllMatched(),
  ]);

  const allAgents = agents;

  const liveSkillIds = new Set(skillCatalog.skills.map((s) => s.id));

  // The self-owned agent-skill projection is intentionally absent here.
  // The Matches tab is exclusively for cross-agent skills
  // (skills that originate elsewhere and are matched to an agent). An
  // agent's bundled `level=agent` skills are part of the agent itself and
  // are never "matched" to it. The runtime injection in
  // `getAssignedSkillIdsForAgent()` still resolves
  // self-owned skills directly from the catalog so execution-time
  // behavior is unchanged — only the user-facing projection is affected.

  // Project skill_matches rows into the compatibility AgentSkillMatch shape via
  // the shared pure projector.
  const { matches, mostRecentEvaluatedAt } = projectMatchedRowsToAgentSkillMatches(
    allAgents,
    liveSkillIds,
    matchedRows,
  );

  const matchedAt = mostRecentEvaluatedAt
    ? mostRecentEvaluatedAt.toISOString()
    : new Date().toISOString();

  return { matches, matchedAt };
}

/**
 * Compatibility reader used by the admin Matches tab and the skills registry.
 * Serves the SAME AgentSkillMatch projection as `matchAgentsToSkills()` — read
 * straight from the canonical `skill_matches` table via the shared pure
 * projector — with no separate backing store.
 *
 * Default is fail-OPEN: ANY upstream read error (agent discovery, skills
 * catalog, or skill_matches) yields an empty projection rather than crashing a
 * read-only surface, matching the old KV reader's non-throwing contract.
 *
 * A mutation guard (e.g. the per-agent max-skills check in
 * `addAgentSkillMatchAction`) MUST pass `{ throwOnError: true }` so a transient
 * read failure aborts the mutation instead of counting a false-empty set and
 * writing past the limit.
 *
 * `snapshot: true` takes the persisted catalog as it is, so the read writes no
 * row and queues no job.
 */
export async function readAgentSkillMatches(
  options: { throwOnError?: boolean; snapshot?: boolean } = {},
): Promise<{ matches: AgentSkillMatch[]; matchedAt: string }> {
  try {
    const [agents, skillCatalog, matchedRows] = await Promise.all([
      readAgentsForSkillMatching(options),
      options.snapshot ? readSkillsCatalogSnapshot() : readSkillsCatalog(),
      skillMatchesStore.readAllMatched(),
    ]);
    const liveSkillIds = new Set(skillCatalog.skills.map((s) => s.id));
    const { matches, mostRecentEvaluatedAt } = projectMatchedRowsToAgentSkillMatches(
      agents,
      liveSkillIds,
      matchedRows,
    );
    return {
      matches,
      matchedAt: mostRecentEvaluatedAt ? mostRecentEvaluatedAt.toISOString() : "",
    };
  } catch (err) {
    if (options.throwOnError) throw err;
    return { matches: [], matchedAt: "" };
  }
}

export async function readAgentSkillExclusions() {
  const stored = readAgentSkillExclusionsFromDatabase();
  return {
    exclusions: Array.isArray(stored.exclusions)
      ? stored.exclusions.map((entry) => normalizeStoredExclusion(entry)).filter((entry): entry is AgentSkillExclusion => entry !== null)
      : [],
    updatedAt: typeof stored.updatedAt === "string" ? stored.updatedAt : "",
  };
}

export async function saveAgentSkillExclusions(exclusions: AgentSkillExclusion[]) {
  replaceAgentSkillExclusionsInDatabase({
    exclusions,
    updatedAt: new Date().toISOString(),
  });

  return {
    exclusions,
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Manual-row helpers.
//
// Manual rows have:
//   - source = "manual"
//   - matched = true (add) | false (remove / exclusion)
//   - score = NULL (numeric NULL — the CHECK constraint allows NULL only for
//     manual rows)
//   - evaluator_version = MANUAL_VERSION
//
// The `upsertMatchRow` short-circuit protects manual rows from being
// overwritten by rule/llm transports; these helpers simply call the
// unconditional `upsertSkillMatch` since the manual branch is the *initial*
// assertion of the manual row.
// ---------------------------------------------------------------------------

/**
 * Write a manual-add row.
 * source=manual, matched=true, score=NULL, rationale="manually added by {actor}".
 */
export async function writeManualSkillMatchAdd(args: {
  /** Canonical packageId (FK to agents). */
  agentId: string;
  skillId: string;
  actorId: string;
  agentInputHash: string;
  skillInputHash: string;
}): Promise<void> {
  const now = new Date();
  const row: SkillMatchRow = {
    agentId: args.agentId,
    skillId: args.skillId,
    source: "manual",
    matched: true,
    score: null,
    rationale: `manually added by ${args.actorId}`,
    evaluatorVersion: MANUAL_VERSION,
    provider: null,
    model: null,
    agentInputHash: args.agentInputHash,
    skillInputHash: args.skillInputHash,
    status: "ok",
    errorCode: null,
    errorMessage: null,
    evaluatedAt: now,
    jobStartedAt: now,
  };
  await skillMatchesStore.upsertSkillMatch(row);
}

/**
 * Write a manual-exclusion row.
 * source=manual, matched=false. Blocks the (agent, skill) pair from
 * appearing in `getAssignedSkillIdsForAgent()` results because the reader
 * filters to `matched: true`.
 */
export async function writeManualSkillMatchRemove(args: {
  /** Canonical packageId (FK to agents). */
  agentId: string;
  skillId: string;
  actorId: string;
  agentInputHash: string;
  skillInputHash: string;
}): Promise<void> {
  const now = new Date();
  const row: SkillMatchRow = {
    agentId: args.agentId,
    skillId: args.skillId,
    source: "manual",
    matched: false,
    score: null,
    rationale: `manually excluded by ${args.actorId}`,
    evaluatorVersion: MANUAL_VERSION,
    provider: null,
    model: null,
    agentInputHash: args.agentInputHash,
    skillInputHash: args.skillInputHash,
    status: "ok",
    errorCode: null,
    errorMessage: null,
    evaluatedAt: now,
    jobStartedAt: now,
  };
  await skillMatchesStore.upsertSkillMatch(row);
}

/**
 * Lifecycle runtime-delivery gate (A3, cinatra#1363) applied to a resolved set
 * of assigned skill ids — the SINGLE chokepoint that gates EVERY tier of
 * `getAssignedSkillIdsForAgent` (agent self-match, ranked skill_matches, system
 * skills, system globals, custom assignments) plus its downstream provider
 * delivery. FAIL-CLOSED: a lifecycle-read error drops EVERY id (an archived
 * skill must be provably absent from delivery even during a DB blip), and an id
 * with no lifecycle row, or a draft/archived/unknown state, is withheld. A
 * resolved NULL state is DERIVED (extension/legacy) and passes through — the
 * extension install-state authority governs it elsewhere, so this layer never
 * becomes a second authority. Order is preserved so the downstream Anthropic
 * rank-and-truncate-to-8 keep/drop set stays a pure function of the surviving
 * tiers.
 */
function filterToRuntimeDeliverableSkillIds(ids: string[], onUnread: (what: string) => void): string[] {
  if (ids.length === 0) return ids;
  const lifecycle = readSkillLifecycleStates(ids);
  if (!lifecycle.ok) {
    onUnread("the skills' lifecycle states");
    console.warn(
      `[agents-store] lifecycle read failed while gating ${ids.length} assigned skill id(s) — fail-closed (withholding all).`,
    );
    return [];
  }
  return ids.filter((id) =>
    isRuntimeDeliverableLifecycleState(
      lifecycle.states.has(id) ? lifecycle.states.get(id) : undefined,
    ),
  );
}

type ResolverCatalog = {
  skills: Array<{
    id: string;
    level?: string;
    agentId?: string;
    scope?: string;
    packageId?: string;
    accessPolicy?: import("@cinatra-ai/agents/auth-policy").AgentAuthPolicy | null;
    /** Durable owner of user-authored skills (cinatra#1416). */
    ownerUserId?: string;
    /** True for user-authored (personal/custom) skills. */
    isCustomSkill?: boolean;
  }>;
  skillPackages?: Array<{
    id?: string;
    packageId?: string;
    accessPolicy?: import("@cinatra-ai/agents/auth-policy").AgentAuthPolicy | null;
  }>;
};

/** What the visibility rule reads of a catalog skill. */
function visibilitySkillMeta(
  skill: ResolverCatalog["skills"][number],
  skillPackages: ResolverCatalog["skillPackages"],
): VisibilitySkillMeta {
  return {
    // Skills without an explicit level use system visibility semantics.
    level: skill.level ?? "system",
    scope: skill.scope,
    agentId: skill.agentId,
    // Canonical effective policy (W4): skill override else parent package's.
    // When present the visibility filter enforces its union any-match.
    accessPolicy: resolveEffectiveSkillAccessPolicy(skill, skillPackages ?? []),
    // Durable owner identity (cinatra#1416): the owner of a shared personal
    // skill keeps delivery regardless of the projected tuple/policy union.
    ownerUserId: skill.ownerUserId,
  };
}

/** Whom the visibility rule asks for. */
function visibilityActorOf(actor?: AssignedSkillsActorContext) {
  // No actor context — treat as the most restrictive non-admin caller
  // so scoped-level rows are filtered out (defense-in-depth).
  return actor
    ? {
        userId: actor.principalId,
        teamIds: actor.teamIds ?? [],
        projectIds: actor.projectIds ?? [],
        orgId: actor.organizationId,
        platformRole: actor.platformRole,
      }
    : { userId: undefined, teamIds: [], projectIds: [], orgId: undefined, platformRole: "member" as const };
}

/** The scopes of a run as the older table of assignments is asked for them. */
function customRowsFilter(snapshot: ReturnType<typeof resolveAssignmentScopeChain>["snapshot"]) {
  return {
    principalId: snapshot.originatingHumanUserId ?? "",
    teamIds: [...(snapshot.teamIds ?? [])],
    projectIds: snapshot.projectId ? [snapshot.projectId] : [],
    organizationId: snapshot.orgId ?? "",
    // The workspace layer needs EVIDENCE of a real workspace principal. The
    // reader's historical guard took a resolved organization as that
    // evidence, because it had nothing better. The chain has something
    // better and states it here: a frozen snapshot, or the legacy fallback
    // that named the instance's durable organization. Both leave the
    // chain's own organization non-empty. What is left is the narrowed
    // fallback of a resolution that can name neither, and that one is no
    // evidence at all, so the layer is refused rather than granted for
    // having an actor object.
    includeWorkspace: (snapshot.orgId ?? "") !== "",
  };
}

export async function getAssignedSkillIdsForAgent(
  agentId: string,
  actor?: AssignedSkillsActorContext,
  runScope?: AssignedSkillDeliveryScope,
  // `snapshot: true` takes the persisted catalog as it is, so the resolution
  // writes no row and queues no job.
  // `failOnReadError: true` rejects when a source cannot be read, so a caller
  // that checks a person's choice never takes an unread assignment for a missing one.
  // It takes the persisted catalog too, because the rebuild reads around a file it
  // cannot parse, and it scans the extensions strict.
  // `beforeRunLimit: true` keeps every assignment of the scopes, for the same
  // caller: the limit per run only shapes what is delivered without a choice.
  options: { snapshot?: boolean; failOnReadError?: boolean; beforeRunLimit?: boolean; runOrgId?: string | null } = {},
) {
  const tierReads = {
    ...(options.beforeRunLimit ? { cap: Number.POSITIVE_INFINITY } : {}),
    ...(options.failOnReadError ? { strictScan: true } : {}),
  };
  const onUnread = (what: string, cause?: unknown) => {
    if (options.failOnReadError) throw new Error(`Assigned skills: ${what} could not be read.`, { cause });
  };
  // cinatra#2815 S3 (epic #2812) — WHICH assigned skills this resolution
  // receives is decided by the scopes the run FROZE at creation. The surface
  // that holds the vetted run row passes that immutable payload; a caller with
  // no run passes none, and the chain then resolves the SOLE legacy fallback
  // (workspace plus the instance's durable organization, which the actor frame
  // names when it has one). With neither, the chain narrows once more to the
  // workspace layer alone — never wider. The rest of this resolver is
  // untouched: the other tiers, their union and the lifecycle chokepoint below
  // all behave exactly as before.
  //
  // An EXPLICITLY absent durable organization stays absent. `durableOrgId: null`
  // is a statement by a caller that holds the run: this instance has none.
  // Replacing it with whoever happens to be resolving would deliver an
  // organization assignment to a run whose durable scope supports the workspace
  // alone, decided by the actor rather than by the run. A caller that names the
  // field at all has decided; only a caller that names NO field leaves the
  // actor frame to supply the instance's organization, as it always has.
  const deliveryScope: AssignedSkillDeliveryScope = {
    snapshot: runScope?.snapshot,
    durableOrgId:
      runScope?.durableOrgId !== undefined
        ? runScope.durableOrgId
        : (actor?.organizationId ?? null),
  };
  // The scopes this resolution may read, decided ONCE and consumed by BOTH
  // assignment stores (cinatra#2815 S3). The custom-assignment table used to
  // decide for itself, from the actor's LIVE memberships: a headless run whose
  // snapshot names no originating human still received its owner's personal
  // assignments, and an unusable snapshot still admitted project and team rows
  // the sole legacy fallback forbids. The snapshot is now the only authority on
  // both roads, and the SHAPE of the fallback is what enforces it: a fallback
  // snapshot carries no project, no user and no team id, so those layers have
  // nothing to match against.
  const scopeChain = resolveAssignmentScopeChain(deliveryScope);
  async function deliverable(
    ids: string[],
    tier: { skillIds: string[]; customSkillIds: string[] },
    skills: Array<{ id: string; packageId?: string }> = [],
  ) {
    const visible = filterToRuntimeDeliverableSkillIds(ids, onUnread);
    // The check of a recorded choice keeps a skill that is not installed, so a
    // chosen one stops the step by name at its read instead of being left out.
    if (options.failOnReadError || (!runScope && options.runOrgId === undefined)) return visible;
    const orgId = runScope
      ? runScope.durableOrgId === undefined ? scopeChain.snapshot.orgId || null : runScope.durableOrgId
      : options.runOrgId ?? null;
    const assigned = new Set([...tier.skillIds, ...tier.customSkillIds]);
    const catalogById = new Map(skills.map(skill => [skill.id, skill]));
    const automatic = visible.filter(id => !assigned.has(id)).map(id => catalogById.get(id) ?? { id });
    const missing = await missingRunSkillIds(automatic, orgId);
    return visible.filter(id => !missing.has(id));
  }
  // The custom rows this run's SCOPES can see, read by the snapshot's ids, not
  // by whatever the confirming actor happens to belong to today.
  let customScopeRows: AssignedSkillScopeRow[] = [];
  let systemGlobalIds: string[] = [];
  let installed: PersistedAgent[] | undefined;
  if (actor) {
    const strict = { throwOnError: true, failOnUnreadable: options.failOnReadError };
    installed = await readAgentsForSkillMatching(strict).catch((err) => {
      onUnread("the installed agents", err);
      // Without the installed agents no second name is known.
      console.warn("[agents-store] installed agents unreadable; assignments read under one name", { agent: agentId }, err);
      return undefined;
    });
    const full = agentId.includes("/");
    const short = full ? installed?.find((a) => a.packageId === agentId)?.id : agentId;
    const matches = installed?.filter((a) => a.id === short);
    const other = matches?.length === 1 ? (full ? short : matches[0].packageId) : undefined;
    const unique = new Map<string, AssignedSkillScopeRow>();
    for (const name of new Set([agentId, other])) {
      if (name === undefined) continue;
      const filter = customRowsFilter(scopeChain.snapshot);
      try {
        for (const row of await readCustomSkillAssignmentsForAgent(name, filter)) {
          const key = JSON.stringify([row.skillId, row.ownerType, row.ownerId]);
          unique.set(key, {
            skillId: row.skillId,
            scopeKind: row.ownerType,
            scopeId: row.ownerType === "workspace" ? "" : row.ownerId,
          });
        }
      } catch (err) {
        onUnread("the custom assignments", err);
        console.warn("[agents-store] readCustomSkillAssignmentsForAgent failed", { agent: name }, err);
      }
    }
    customScopeRows = [...unique.values()].sort((a, b) =>
      a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0,
    );
    try {
      systemGlobalIds = (await readSystemGlobalSkillIdsForAgent(agentId)) ?? [];
    } catch (err) {
      onUnread("the system skills", err);
      console.warn(
        `[agents-store] readSystemGlobalSkillIdsForAgent failed (agent=${agentId}):`,
        err,
      );
      systemGlobalIds = [];
    }
  }

  // Use a `skill_matches` table read plus per-actor visibility filter.
  // level=agent self-match and level=system global injection are direct catalog
  // passes (no DB read).
  let catalog: ResolverCatalog;
  let agents: PersistedAgent[];
  let matchRows: SkillMatchRow[];
  try {
    // Runtime read path resolves slug to packageId via the installed-agents
    // reader. Otherwise a
    // slug like `web-scrape-agent` cannot resolve to `@cinatra-ai/web-scrape-agent`
    // and skill_matches lookups miss rows keyed by packageId.
    [catalog, agents] = await Promise.all([
      (options.snapshot || options.failOnReadError
        ? readSkillsCatalogSnapshot()
        : readSkillsCatalog()) as Promise<typeof catalog>,
      installed ??
        readAgentsForSkillMatching({ throwOnError: options.failOnReadError, failOnUnreadable: options.failOnReadError }),
    ]);
  } catch (err) {
    onUnread("the skill catalog or the installed agents", err);
    console.warn(
      `[agents-store] catalog read failed in getAssignedSkillIdsForAgent (agent=${agentId}):`,
      err,
    );
    // Even on the degraded (catalog-read-failure) path the lifecycle gate still
    // applies — it reads the lifecycle_state column independently of the failed
    // catalog read, so a draft/archived skill is never delivered here either.
    //
    // The DIRECTLY ASSIGNED tier (cinatra#2347, epic #2345) is loaded here too.
    // Before, this return emitted only globals + custom assignments, so an
    // admin's explicit assignment silently vanished during a catalog outage.
    const degradedTier = await resolveAssignedSkillTier(agentId, installed ?? null, {
      runScope: deliveryScope,
      customScopeRows,
      ...tierReads,
    });
    return deliverable(
      Array.from(
        new Set([
          ...degradedTier.skillIds,
          ...systemGlobalIds,
          ...degradedTier.customSkillIds,
        ]),
      ),
      degradedTier,
    );
  }

  // Resolve the input `agentId` (slug OR packageId) to the canonical
  // packageId used by skill_matches.
  // A short id that two vendors share names neither of them, so it stays as given.
  const sameId = agents.filter((a) => a.id === agentId || a.identifier === agentId);
  const agentRecord =
    agents.find((a) => a.packageId === agentId) ?? (sameId.length === 1 ? sameId[0] : undefined);
  const canonicalPackageId = agentRecord?.packageId ?? agentId;

  // The directly ASSIGNED tier (cinatra#2347, epic #2345) — an admin's explicit
  // "this agent uses THIS skill" pins, read from the actor-INDEPENDENT
  // `agent_assigned_skills` store so an actor-less worker run and an
  // unattributable bridge dispatch resolve exactly what the settings page wrote.
  // Started here so it overlaps the `skill_matches` read (the two are
  // independent); it is contractually non-rejecting, so the await below cannot
  // introduce a new failure mode into this resolver.
  //
  // The agent population loaded above is handed over, so the canonical-package
  // resolution costs no extra read. The resolution uses the epic's SHARED
  // canonical resolver rather than `canonicalPackageId` — that local fallback is
  // `agentId` itself when nothing matched, which would key an assignment read on
  // a slug the store never writes.
  const assignedTierPromise = resolveAssignedSkillTier(agentId, agents, {
    runScope: deliveryScope,
    customScopeRows,
    ...tierReads,
  });

  try {
    matchRows = await skillMatchesStore.readSkillMatchesByAgent(canonicalPackageId);
  } catch (err) {
    onUnread("the skill matches", err);
    console.warn(
      `[agents-store] readSkillMatchesByAgent failed (agent=${canonicalPackageId}):`,
      err,
    );
    matchRows = [];
  }

  // Filter to only matched=true / status=ok rows. Manual exclusions
  // (source=manual, matched=false) are naturally dropped here, blocking
  // the (agent, skill) pair from appearing.
  const positiveRows = matchRows.filter((row) => row.matched && row.status === "ok");

  // Build the skill metadata map and apply visibility filter
  // over scoped-level rows. Defensive: the visibility predicate also drops
  // rows whose skillId is no longer in `skillsById`.
  const skillsById = new Map<string, VisibilitySkillMeta>();
  for (const skill of catalog.skills) {
    skillsById.set(skill.id, visibilitySkillMeta(skill, catalog.skillPackages));
  }

  const visibilityActor = visibilityActorOf(actor);

  const visibleRows = filterMatchRowsByVisibility(
    positiveRows,
    skillsById,
    visibilityActor,
  );
  const matchedSkillIds = visibleRows.map((row) => row.skillId);

  // Direct self-match for level: "agent" skills, derived from catalog, no DB read.
  // The catalog itself is NOT a
  // proven-ordered source (`buildSelectJsonRowsQuery` has no ORDER BY;
  // `syncInstalledSkillsToDatabase` + filesystem `readdirSync` are unsorted),
  // so a catalog-derived tier inherits arbitrary order. Sort each
  // catalog-derived tier by skill id ascending so the final resolved union —
  // and thus the general-selectable Anthropic rank-and-truncate-to-8 keep/drop
  // set — is a pure function of DB state across EVERY tier (the recommender +
  // custom-assignment tiers are already SQL-ORDER-BY deterministic).
  // A package's skills carry its full name, so another vendor's agent with the
  // same short id never matches.
  const directAgentMatches = catalog.skills
    .filter(
      (skill) =>
        skill.level === "agent" &&
        (skill.agentId === agentId || skill.agentId === canonicalPackageId),
    )
    .map((s) => s.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // level: "system" skills are
  // globally available to every agent — no LLM call, no DB read.
  // SECURITY (cinatra#1416): only genuine PLATFORM system skills (no durable
  // owner) are globally delivered. A user-authored skill that somehow carries
  // level="system" (e.g. a forged admin-only policy) must NEVER leak into
  // another user's LLM execution. The projection guard in
  // projectSelectionToLevelScope already prevents an owned skill from being
  // labelled system; excluding `ownerUserId` here is the defense-in-depth at
  // the delivery gate.
  const systemSkillIds = catalog.skills
    .filter((skill) => skill.level === "system" && !skill.ownerUserId)
    .map((skill) => skill.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // systemGlobalIds derives from `readSystemGlobalSkillIdsForAgent`, which
  // uses the same unordered catalog read.
  // Sort it too so the tier is deterministic before the union.
  const sortedSystemGlobalIds = [...systemGlobalIds].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  // The revalidated assigned tier, in stored `position` order. Awaited here so
  // the read overlapped everything above it. The custom-assignment picks come
  // back from the SAME resolution: both stores were placed by one snapshot
  // chain and counted against one per-run cap, so what arrives here is at most
  // five distinct assigned skills whatever their source, unless the caller asked
  // for every assignment.
  const assignedTier = await assignedTierPromise;
  if (
    assignedTier.degraded === "assignment-read-failed" ||
    assignedTier.degraded === "revalidation-failed" ||
    assignedTier.withheld.some((skill) => skill.reason === "lifecycle-read-failed")
  ) {
    onUnread("the assigned skills");
  }
  const assignedSkillIds = assignedTier.skillIds;
  const customAssignmentIds = assignedTier.customSkillIds;
  // Deduplicated union — agent self-matches first (most specific), then the
  // DIRECTLY ASSIGNED skills, then custom assignments (the older table of the
  // same choice), then skill_matches results (recommender score DESC), then
  // system globals. Every tier is
  // deterministically ordered (catalog tiers by skill id; assigned by stored
  // `position` ASC; recommender by score DESC, skill_id ASC; custom assignments
  // by skill_id ASC). The seen-set preserves the earlier position when a skill
  // appears in multiple sources.
  //
  // WHY ASSIGNED SITS BEFORE `matchedSkillIds` (cinatra#2347 scope item 4). The
  // whole union leaves here as ONE list that the injection contract enters at
  // `recommendation` rank — assigned and automatically matched skills are the
  // SAME rank, by requirement, and no contract changes. What decides who
  // survives the 8-cap WITHIN that rank is first-seen order, so placing the
  // human-configured tier ahead of the recommender's output is exactly the
  // epic's "assigned skills survive ahead of automatic matches under cap
  // pressure". The custom assignments are a person's choice too, so they stand
  // there as well (cinatra#6457). Declared dependencies and the personal delta still outrank both
  // (they are separate ranks, resolved through different ports), so this
  // position cannot let an assignment displace either.
  //
  // A skill that is BOTH assigned and auto-matched is delivered once, in the
  // ASSIGNED slot, by the same first-seen dedup — no special case.
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of [
    ...directAgentMatches,
    ...assignedSkillIds,
    ...customAssignmentIds,
    ...matchedSkillIds,
    ...systemSkillIds,
    ...sortedSystemGlobalIds,
  ]) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  // Final lifecycle runtime-delivery gate across the whole deduped union — draft
  // /archived/unknown-state skills are withheld from EVERY tier (fail-closed);
  // derived (NULL) and active/deprecated skills pass.
  return deliverable(result, assignedTier, catalog.skills);
}

// A run's recorded skill choice is checked against the strict list of what the
// run may use. A chosen skill that list lacks leaves the choice only on a fact
// that was read; no filter on the way has to report anything. The first row
// that applies decides:
//
// | read about the chosen skill                                                 |        |
// |-----------------------------------------------------------------------------|--------|
// | no catalog row, or a read that fails                                        | stops  |
// | assigned in the run's scope and role, even when it cannot be delivered      | stops  |
// | given by its level or the system list, or matched and visible to the person | stops  |
// | the last evaluation ended in an error                                       | stops  |
// | the agent of the run is no longer installed                                 | stops  |
// | a manual exclusion stands                                                   | leaves |
// | the last evaluation answered that it does not match                         | leaves |
// | matched, but not visible to the run's person                                | leaves |
// | not assigned in the run's scope or role, never evaluated                    | leaves |

const UNCONFIRMED = "could not be confirmed";

async function chosenSkillDeparture(
  skillId: string,
  agentId: string,
  actor: AssignedSkillsActorContext | undefined,
  runScope: AssignedSkillDeliveryScope,
): Promise<{ leaves: boolean; why: string }> {
  const stops = (why = UNCONFIRMED) => ({ leaves: false, why });
  const leaves = (why: string) => ({ leaves: true, why });
  const catalog = (await readSkillsCatalogSnapshot()) as ResolverCatalog;
  const skill = catalog.skills.find((s) => s.id === skillId);
  if (!skill) return stops();
  const agents = await readAgentsForSkillMatching({ throwOnError: true, failOnUnreadable: true });
  const agent = agents.find((a) => a.packageId === agentId);
  const row = (await skillMatchesStore.readSkillMatchesByAgent(agentId)).find((m) => m.skillId === skillId);

  const own = (await readAssignedSkillsForAgentPackage(agentId)).filter((r) => r.skillId === skillId);
  const inScope = resolveEffectiveAssignedSkills(own, {
    snapshot: runScope.snapshot,
    durableOrgId: runScope.durableOrgId ?? null,
    cap: Number.POSITIVE_INFINITY,
  }).picks.length > 0;
  const verdict = inScope ? (await revalidateAgainstCatalogSnapshot([skillId], true)).get(skillId) : undefined;
  const refused = !inScope || verdict?.assignable === true ? undefined : (verdict?.reason ?? "no-verdict");
  // The older table is asked under the full name and under a short name no other agent has.
  const names = agent && agents.filter((a) => a.id === agent.id).length === 1 ? [agentId, agent.id] : [agentId];
  const filter = customRowsFilter(resolveAssignmentScopeChain(runScope).snapshot);
  const custom = !!actor && names.some((name) => readCustomSkillAssignmentsForAgent(name, filter).some((r) => r.skillId === skillId));
  const assigned = custom || (inScope && refused !== "not-injectable");

  const visible =
    row?.status === "ok" &&
    row.matched &&
    filterMatchRowsByVisibility(
      [row],
      new Map([[skillId, visibilitySkillMeta(skill, catalog.skillPackages)]]),
      visibilityActorOf(actor),
    ).length > 0;
  const byLevel = (skill.level === "agent" && skill.agentId === agentId) || (skill.level === "system" && !skill.ownerUserId);
  const listed = !!actor && (await readSystemGlobalSkillIdsForAgent(agentId)).includes(skillId);
  if (assigned || visible || byLevel || listed) {
    const lifecycle = readSkillLifecycleStates([skillId]);
    if (!lifecycle.ok) return stops();
    if (assigned && refused) return stops(refused);
    const state = lifecycle.states.has(skillId) ? lifecycle.states.get(skillId) : undefined;
    if (!isRuntimeDeliverableLifecycleState(state)) return stops(`lifecycle-state-${state ?? "missing"}`);
    return stops(agent ? UNCONFIRMED : "agent-unresolved");
  }
  if (row && row.status !== "ok") return stops();
  // Without the agent its short name is unknown, so no assignment is ruled out.
  if (!agent) return stops("agent-unresolved");
  if (row?.source === "manual" && !row.matched) return leaves("a manual exclusion stands");
  if (row && !row.matched) return leaves("the last evaluation says it does not match");
  if (row) return leaves("it is not visible to the run's person");
  return leaves("it is not assigned in the run's scope or role, and was never evaluated");
}

/** The strict list of a recorded choice, with each chosen skill that may not leave it. */
export async function keepChosenSkills(
  ids: readonly string[],
  run: { id: string; orgId?: string | null; assignmentScopeSnapshot?: unknown } | null | undefined,
  agentId: string,
  // The run's person, asked for only when a chosen skill is not in the list.
  readActor: () => Promise<AssignedSkillsActorContext | undefined>,
  onStopped?: (skillId: string, reason: string) => void,
): Promise<string[]> {
  const kept = [...ids];
  const choice = run ? readRunSkillChoice(run.id) : null;
  const dropped = choice?.kind === "selected" ? choice.selections.filter(({ skillId }) => !ids.includes(skillId)) : [];
  if (!run || dropped.length === 0) return kept;
  const actor = await readActor();
  const scope = { snapshot: run.assignmentScopeSnapshot ?? undefined, durableOrgId: run.orgId ?? null };
  for (const { skillId } of dropped) {
    const { leaves, why } = await chosenSkillDeparture(skillId, agentId, actor, scope).catch((err) => {
      console.warn(`[skill-injection] run ${run.id}: chosen skill ${skillId} could not be looked up`, err);
      return { leaves: false, why: UNCONFIRMED };
    });
    if (leaves) {
      console.warn(`[skill-injection] run ${run.id} leaves out chosen skill ${skillId}: ${why}`);
    } else {
      kept.push(skillId);
      onStopped?.(skillId, why);
    }
  }
  return kept;
}

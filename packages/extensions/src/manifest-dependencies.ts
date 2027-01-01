// Manifest dependency-edge reader — the DUAL-READ vocabulary seam (#180).
//
// The canonical declaration is `cinatra.dependencies: ExtensionDependency[]`
// (canonical-types.ts). A LEGACY agent-kind artifact may instead (or also)
// carry `cinatra.agentDependencies: Record<packageName, semverRange>` — the
// npm-style map the historical agent tree installer consumed. This module is
// the single reader every install path uses to turn a verified manifest into
// the edges persisted on the canonical `installed_extension` row, so an older
// published artifact that only carries `agentDependencies` never persists a
// silent `[]`.
//
// Rules (issue #180 item 9, dual-read phase — hard removal of the legacy key
// is a later follow-up):
//   - `cinatra.dependencies` present → it WINS (the canonical vocabulary).
//   - only `cinatra.agentDependencies` present → each entry is PROJECTED to a
//     `{ edgeType: "runtime", requirement: "required", versionConstraint:
//     { kind: "semver-range", range } }` edge (the semantics the legacy
//     auto-installer enforced). `kind` is deliberately OMITTED on projected
//     edges — the legacy map never declared the target's kind, and guessing
//     "agent" would persist a wrong kind for any historical map that named a
//     non-agent package.
//   - BOTH present → they must AGREE: every legacy name must appear in the
//     canonical array as an install-blocking edge (`requirement: "required"`,
//     `edgeType: "runtime" | "install-time"`). A legacy name missing from the
//     canonical array, or declared there with weaker semantics
//     (optional / peer), is a CONFLICT → fail-loud (`ManifestDependencyError`,
//     code CONFLICT). Canonical-only EXTRA edges are NOT a conflict (the
//     canonical vocabulary is richer — mirrors the CI deps-gate, which pins
//     edgeType+requirement for derived edges but never ranges). Version
//     ranges are NOT compared: the canonical entry's constraint wins
//     (real first-party manifests legitimately declare `*` canonically next
//     to a `^x.y.z` legacy map).
//   - a malformed canonical entry (wrong shape / unknown edgeType /
//     requirement / versionConstraint / kind, or a self-edge) → fail-loud
//     (code MALFORMED). Install-time validation is strict by design: a
//     malformed edge silently dropped would weaken every downstream closure
//     gate that consumes the persisted row.
import "server-only";

import { lstatSync } from "node:fs";
import path from "node:path";
import type { InstallCheckWarnings } from "@/lib/extension-kind-role-install-gate";
import { isPlainPath } from "../check/src/list-limits.mjs";
import type { ExtensionDependency, InstallRowOwnership, VersionConstraint } from "./canonical-types";
import {
  DEPENDENCY_EDGE_TYPES,
  DEPENDENCY_REQUIREMENTS,
  DEPENDENCY_SKILL_ROLES,
  EXTENSION_KINDS,
} from "./canonical-types";

/**
 * Flatten a canonical {@link VersionConstraint} to the bare npm-style range
 * string the runtime template columns (`agent_templates.connector_dependencies`
 * / `agent_dependencies`) and the legacy dual-read vocabulary use (cinatra#1056).
 * `semver-range` → its range; `exact` → the bare version (a valid exact-match
 * range); `git-ref` → the ref verbatim (the runtime readiness check is
 * warn-only, so a non-semver ref degrades to a warning, never a hard block).
 */
export function versionConstraintToRange(vc: VersionConstraint): string {
  switch (vc.kind) {
    case "semver-range":
      return vc.range;
    case "exact":
      return vc.version;
    case "git-ref":
      return vc.ref;
  }
}

export class ManifestDependencyError extends Error {
  constructor(
    public readonly code: "MALFORMED" | "CONFLICT",
    message: string,
  ) {
    super(message);
    this.name = "ManifestDependencyError";
  }
}

export type ManifestDependencyReadResult = {
  edges: ExtensionDependency[];
  /** Which vocabulary produced the edges (for diagnostics / deprecation telemetry). */
  source: "canonical" | "legacy-agent" | "none";
};

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** Structural validation of one canonical `cinatra.dependencies` entry.
 *  Returns the list of problems (empty = valid). Exported so the sanctioned
 *  canonical-row writer (`recordExtensionDependencies`) re-validates the same
 *  shape at the persistence boundary. */
export function validateExtensionDependencyShape(
  value: unknown,
  ownPackageName?: string,
): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return ["entry is not an object"];
  }
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  if (!isNonEmptyString(v.packageName)) problems.push("packageName must be a non-empty string");
  else if (ownPackageName && v.packageName === ownPackageName) problems.push("self-edge (a package cannot depend on itself)");
  if (!(DEPENDENCY_EDGE_TYPES as readonly string[]).includes(v.edgeType as string)) {
    problems.push(`edgeType must be one of ${DEPENDENCY_EDGE_TYPES.join("|")}`);
  }
  if (!(DEPENDENCY_REQUIREMENTS as readonly string[]).includes(v.requirement as string)) {
    problems.push(`requirement must be one of ${DEPENDENCY_REQUIREMENTS.join("|")}`);
  }
  if (v.kind !== undefined && !(EXTENSION_KINDS as readonly string[]).includes(v.kind as string)) {
    problems.push(`kind, when present, must be one of ${EXTENSION_KINDS.join("|")}`);
  }
  // cinatra#2090 — the edge-ROLE vocabulary. Fail-loud on an unknown value
  // rather than ignoring it: a typo'd role would silently stop resolving, and
  // an artifact whose `matcher` edge does not resolve classifies nothing at
  // all. A role only means something on a skill edge, so declaring one on any
  // other kind is a declaration error too.
  if (v.role !== undefined) {
    if (!(DEPENDENCY_SKILL_ROLES as readonly string[]).includes(v.role as string)) {
      problems.push(`role, when present, must be one of ${DEPENDENCY_SKILL_ROLES.join("|")}`);
    } else if (v.kind !== "skill") {
      problems.push(
        `role is only meaningful on a kind:"skill" edge (got kind ${JSON.stringify(v.kind)})`,
      );
    }
  }
  const vc = v.versionConstraint as Record<string, unknown> | undefined;
  if (!vc || typeof vc !== "object") {
    problems.push("versionConstraint must be an object");
  } else if (vc.kind === "semver-range") {
    if (!isNonEmptyString(vc.range)) problems.push("versionConstraint.range must be a non-empty string");
  } else if (vc.kind === "exact") {
    if (!isNonEmptyString(vc.version)) problems.push("versionConstraint.version must be a non-empty string");
  } else if (vc.kind === "git-ref") {
    if (!isNonEmptyString(vc.ref)) problems.push("versionConstraint.ref must be a non-empty string");
  } else {
    problems.push("versionConstraint.kind must be one of semver-range|exact|git-ref");
  }
  return problems;
}

/**
 * Parse the dependency edges out of a (verified) package manifest object.
 * Fail-loud (`ManifestDependencyError`) on a malformed canonical entry or a
 * canonical-vs-legacy conflict — never returns a silently-dropped edge.
 */
export function parseManifestDependencyEdges(
  manifest: unknown,
  opts?: { packageName?: string },
): ManifestDependencyReadResult {
  const pkgName =
    opts?.packageName ??
    ((manifest as { name?: unknown } | null | undefined)?.name as string | undefined);
  const label = pkgName ?? "(unknown package)";
  const cinatra = (manifest as { cinatra?: unknown } | null | undefined)?.cinatra;
  const canonicalRaw = (cinatra as { dependencies?: unknown } | null | undefined)?.dependencies;
  const legacyRaw = (cinatra as { agentDependencies?: unknown } | null | undefined)
    ?.agentDependencies;

  // -- canonical -----------------------------------------------------------
  // Only an ABSENT key (`undefined`) means "not declared". An explicit `null`
  // is MALFORMED, fail-loud: "no dependencies" is spelled `[]`, and silently
  // reading `null` as absent would let a generator bug erase a manifest's
  // edges without a trace (the same silent-[] failure mode this module exists
  // to prevent).
  let canonical: ExtensionDependency[] | null = null;
  if (canonicalRaw !== undefined) {
    if (!Array.isArray(canonicalRaw)) {
      throw new ManifestDependencyError(
        "MALFORMED",
        `${label}: cinatra.dependencies must be an array (got ${canonicalRaw === null ? "null" : typeof canonicalRaw}); declare "no dependencies" as [].`,
      );
    }
    const edges: ExtensionDependency[] = [];
    const seen = new Set<string>();
    for (const entry of canonicalRaw) {
      const problems = validateExtensionDependencyShape(entry, pkgName);
      if (problems.length > 0) {
        throw new ManifestDependencyError(
          "MALFORMED",
          `${label}: malformed cinatra.dependencies entry ${JSON.stringify(entry)} — ${problems.join("; ")}.`,
        );
      }
      const dep = entry as ExtensionDependency;
      if (seen.has(dep.packageName)) {
        throw new ManifestDependencyError(
          "MALFORMED",
          `${label}: duplicate cinatra.dependencies entry for ${dep.packageName}.`,
        );
      }
      seen.add(dep.packageName);
      edges.push(dep);
    }
    canonical = edges;
  }

  // -- legacy --------------------------------------------------------------
  // Same absence rule as the canonical key: explicit `null` is MALFORMED
  // ("no dependencies" on the legacy vocabulary is `{}` or simply omitting
  // the key), never silently read as absent.
  let legacy: Map<string, string> | null = null;
  if (legacyRaw !== undefined) {
    if (legacyRaw === null || typeof legacyRaw !== "object" || Array.isArray(legacyRaw)) {
      throw new ManifestDependencyError(
        "MALFORMED",
        `${label}: cinatra.agentDependencies must be a { name: range } map (got ${legacyRaw === null ? "null" : Array.isArray(legacyRaw) ? "array" : typeof legacyRaw}).`,
      );
    }
    legacy = new Map();
    for (const [name, range] of Object.entries(legacyRaw as Record<string, unknown>)) {
      if (!isNonEmptyString(name) || !isNonEmptyString(range)) {
        throw new ManifestDependencyError(
          "MALFORMED",
          `${label}: malformed cinatra.agentDependencies entry ${JSON.stringify({ [name]: range })} — both name and range must be non-empty strings.`,
        );
      }
      if (pkgName && name === pkgName) {
        throw new ManifestDependencyError(
          "MALFORMED",
          `${label}: cinatra.agentDependencies self-edge (a package cannot depend on itself).`,
        );
      }
      legacy.set(name, range);
    }
  }

  // -- resolve -------------------------------------------------------------
  if (canonical !== null && legacy !== null && legacy.size > 0) {
    // BOTH present → they must agree (canonical wins, but a legacy edge the
    // canonical array dropped or weakened is a conflict, fail-loud).
    const byName = new Map(canonical.map((d) => [d.packageName, d]));
    const conflicts: string[] = [];
    for (const name of legacy.keys()) {
      const c = byName.get(name);
      if (!c) {
        conflicts.push(`${name} is declared in cinatra.agentDependencies but missing from cinatra.dependencies`);
        continue;
      }
      if (c.requirement !== "required" || c.edgeType === "peer") {
        conflicts.push(
          `${name} is a required runtime edge in cinatra.agentDependencies but declared ` +
            `${c.edgeType}/${c.requirement} in cinatra.dependencies`,
        );
      }
    }
    if (conflicts.length > 0) {
      throw new ManifestDependencyError(
        "CONFLICT",
        `${label}: cinatra.dependencies and legacy cinatra.agentDependencies disagree — ` +
          `${conflicts.join("; ")}. Fix the manifest (the canonical cinatra.dependencies ` +
          `array is the source of truth; the legacy map may only restate a subset of its ` +
          `required runtime/install-time edges).`,
      );
    }
  }

  if (canonical !== null) {
    return { edges: canonical, source: "canonical" };
  }
  if (legacy !== null && legacy.size > 0) {
    const edges: ExtensionDependency[] = [...legacy.entries()].map(([packageName, range]) => ({
      packageName,
      edgeType: "runtime",
      versionConstraint: { kind: "semver-range", range },
      requirement: "required",
    }));
    return { edges, source: "legacy-agent" };
  }
  return { edges: [], source: "none" };
}

/**
 * Read the dependency edges from a MATERIALIZED package store dir's
 * `package.json` (the SRI-verified bytes — same trust basis as
 * `readRequestedPorts` / the host-compat gate). Fail-loud on an unreadable /
 * unparsable manifest: the materializer just wrote it, so a missing or broken
 * `package.json` here is a real integrity problem, never a "no deps" case.
 */
export async function readManifestDependencyEdgesFromStore(
  storeDir: string,
): Promise<ManifestDependencyReadResult> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  let raw: string;
  try {
    raw = await readFile(join(storeDir, "package.json"), "utf8");
  } catch (e) {
    throw new ManifestDependencyError(
      "MALFORMED",
      `package.json could not be read from the materialized store dir ${storeDir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (e) {
    throw new ManifestDependencyError(
      "MALFORMED",
      `package.json in ${storeDir} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return parseManifestDependencyEdges(manifest);
}

/** A canonical-row write target resolved by {@link resolveLiveCanonicalEdgeTargets}. */
export type CanonicalEdgeTarget = {
  id: string;
  packageName: string;
  /** The edges the row held at the read, for a caller that has to put them back. */
  priorEdges?: ExtensionDependency[];
};

/**
 * READ PHASE: resolve the LIVE (`active | locked`) canonical rows the edges
 * will be written to. FAIL-LOUD on an unreachable canonical store (the read
 * failure THROWS): the agent path is a MATERIALIZING install path — a
 * "warn + skip" would let a transient store failure finalize an install whose
 * canonical rows keep the dispatcher's silent `dependencies: []` seed
 * forever, the exact invariant violation #180 exists to close.
 *
 * Split from the WRITE phase so a materializing caller can run this read
 * EARLY — before any of its own durable writes (agent template/version rows)
 * — keeping the fail-loud refusal fully INERT; the write then lands at the
 * caller's finalize seam against the pre-resolved targets.
 *
 * Org scoping: when `organizationId` is provided (`null` = platform scope)
 * only the rows at that exact scope are targeted; when it is UNDEFINED every
 * live row for the package is targeted — the agent tree installer does not
 * carry org identity today, and the edges are a fact of the (package,
 * version) manifest, so refreshing every live row is strictly better than
 * leaving any at `[]`. ZERO live rows is the legitimate no-op (a direct agent
 * install that never went through the dispatcher has no canonical row).
 */
export async function resolveLiveCanonicalEdgeTargets(input: {
  packageName: string;
  organizationId?: string | null;
}): Promise<CanonicalEdgeTarget[]> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const rows = await readInstalledExtensionsByPackageName(input.packageName);
  return rows
    .filter(
      (r) =>
        (r.status === "active" || r.status === "locked") &&
        (input.organizationId === undefined ||
          (r.organizationId ?? null) === (input.organizationId ?? null)),
    )
    .map((r) => ({ id: r.id, packageName: r.packageName, priorEdges: r.dependencies }));
}

/**
 * WRITE PHASE: persist the edges onto pre-resolved canonical rows (see
 * {@link resolveLiveCanonicalEdgeTargets}). A FAILED write throws — the
 * persistence invariant is not best-effort once the row exists.
 */
export async function writeDependencyEdgesToCanonicalRows(
  targets: readonly CanonicalEdgeTarget[],
  edges: ExtensionDependency[],
): Promise<{ patchedRowIds: string[] }> {
  if (targets.length === 0) return { patchedRowIds: [] };
  const { recordExtensionDependencies } = await import("./lifecycle-primitive");
  const patchedRowIds: string[] = [];
  for (const row of targets) {
    await recordExtensionDependencies(row.id, edges, {
      actor: { source: "runtime-installer" },
      reason: `manifest dependency edges @ install`,
    });
    patchedRowIds.push(row.id);
  }
  return { patchedRowIds };
}

/**
 * One-shot read+write composition (#180 PR-1) — for callers with no durable
 * writes of their own between the read and the write. A MATERIALIZING caller
 * with its own writes (the agent installer) must use the SPLIT phases instead:
 * `resolveLiveCanonicalEdgeTargets` EARLY (fail-loud while still inert), then
 * `writeDependencyEdgesToCanonicalRows` at its finalize seam.
 */
export async function persistDependencyEdgesOnCanonicalRows(input: {
  packageName: string;
  edges: ExtensionDependency[];
  organizationId?: string | null;
}): Promise<{ patchedRowIds: string[] }> {
  const targets = await resolveLiveCanonicalEdgeTargets({
    packageName: input.packageName,
    ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
  });
  return writeDependencyEdgesToCanonicalRows(targets, input.edges);
}

/** What an install did not bring along (cinatra#7014). */
export type NotInstalledDependencies = {
  notInstalledDependencies?: Array<
    Pick<ExtensionDependency, "packageName" | "edgeType" | "requirement"> & {
      kind: string | null;
      /** The version or range the package asks for. Absent for a Git reference, and for a text that is neither or has more than 500 characters. */
      version?: string;
    }
  >;
  /** It could not be told what is missing; given in place of the list, never beside it. */
  dependenciesNotRead?: string;
};

// The names npm takes: lower case, and none of the two that it keeps for itself. Only one without
// a scope cannot start with an underscore. A scope that
// starts with a dot, or has a sign such as "!", is none here: it reads as a path.
const NPM_PACKAGE_NAME_RE = /^(?!(?:node_modules|favicon\.ico)$)(@[a-z0-9_~-][a-z0-9._~-]*\/[a-z0-9_~-]|[a-z0-9~-])[a-z0-9._~-]*$/;

/**
 * The optional and the peer dependencies of a package that are not installed. An
 * install brings only the required ones that are no peers.
 *
 * `readManifest` gives the manifest of the version that was installed; `anchor`
 * is the place it was installed at. Nothing is written, and it never throws: the
 * install is done by then.
 *
 * LIMIT: an agent that a workspace package can use can also stand in an organization
 * (`resolveMemberRowOwnership`), where this does not look. When such an agent, or
 * a dependency of no stated kind, is not found, the answer is `dependenciesNotRead`.
 * So it is when the name of a missing dependency is no package name.
 */
export async function readNotInstalledDependencies(
  packageName: string,
  readManifest: () => unknown,
  anchor: Pick<InstallRowOwnership, "ownerLevel" | "organizationId">,
): Promise<NotInstalledDependencies> {
  const notRead = {
    dependenciesNotRead: `The optional and peer dependencies of ${packageName} could not be compared with what is installed.`,
  };
  try {
    const manifest = await readManifest();
    if (manifest === null || typeof manifest !== "object") throw new Error("the installed version gave no manifest");
    const { isInstallBlockingEdge, makeScopedManifestLookup } = await import("./dependency-closure");
    const edges = parseManifestDependencyEdges(manifest, { packageName }).edges.filter((edge) => !isInstallBlockingEdge(edge));
    if (edges.length === 0) return { notInstalledDependencies: [] };
    const { readInstalledExtensionsByPackageNames } = await import("./canonical-store");
    const rows = await readInstalledExtensionsByPackageNames(edges.map((edge) => edge.packageName));
    const installed = makeScopedManifestLookup([...rows.values()].flat(), anchor.organizationId);
    const missing = edges.filter((edge) => !installed(edge.packageName));
    if (anchor.ownerLevel === "workspace" && missing.some((edge) => (edge.kind ?? "agent") === "agent")) return notRead;
    // Name and version are text of the package, which can be an address with a credential or a path.
    if (missing.some((edge) => edge.packageName.length > 214 || !NPM_PACKAGE_NAME_RE.test(edge.packageName))) throw new Error("the name of a dependency is no package name");
    const { isExactVersion, isValidVersionRange } = await import("@cinatra-ai/registries");
    const versionOf = (edge: ExtensionDependency) => {
      const constraint = edge.versionConstraint;
      const version = versionConstraintToRange(constraint);
      // By its kind: a commit id of digits only reads as a range.
      const valid = constraint.kind === "exact" ? isExactVersion(version) : constraint.kind === "semver-range" && isValidVersionRange(version);
      return valid && version.length <= 500 ? { version } : {};
    };
    return {
      notInstalledDependencies: missing.map((edge) => ({
        packageName: edge.packageName,
        kind: edge.kind ?? null,
        edgeType: edge.edgeType,
        requirement: edge.requirement,
        ...versionOf(edge),
      })),
    };
  } catch (error) {
    console.warn("[extensions] the dependencies of %s could not be read after its install:", packageName, error);
    return notRead;
  }
}

// --- What the answer of an install says of the extension check (cinatra#7014) ---

/** The most warnings, and the most packages, one list holds; its `total` says how many there are. */
export const MOST_LISTED = 20;
/** The most characters of one sentence and of one path. A longer path is left out. */
export const MOST_CHARACTERS = 500;

/** One warning in an answer. `sentence` is the fixed one of the rule, which says what to do. */
export type ListedCheckWarning = { rule: string; file?: string; line?: number; sentence: string };

/**
 * What the answer of an install says of the extension check (cinatra#7014). Only `checked`
 * says what the check found; each other state says that nothing is known of warnings.
 */
export type InstallCheckAnswer =
  | { state: "checked"; total: number; warnings: ListedCheckWarning[]; note?: string }
  | { state: "could-not-run" | "stopped-after-20-seconds" | "not-checked"; sentence: string };

/** The check of one package that an install brought. */
export type PackageCheck = { packageName: string; check: InstallCheckAnswer };

type PackageList = { total: number; packageNames: string[] };

/** The part of an answer about the check: the package that was asked for, and the ones installed with it. */
export type InstallChecks = {
  checkWarnings: InstallCheckAnswer;
  /** Absent when nothing was installed with the package. `withoutResult`: nothing is known of their warnings. */
  dependencyCheckWarnings?: { withWarnings: PackageList; withoutResult: PackageList };
};

// Many of the fixed sentences speak of "the message". The log has no message either (cinatra#7013).
const NOTE =
  "A sentence can refer to the message of the check. That message can quote the package, so neither this answer nor the server log has it. The server log has a line for every warning, with its rule.";

const NO_RESULT = {
  "could-not-run": "could not run",
  "stopped-after-20-seconds": "stopped after 20 seconds",
  "not-checked": "was not run by this install",
} as const;

/**
 * The answer for the result of the check of one package, whose files are in `storeDir`. Without
 * that folder no warning has a place.
 * Without a result the check did not run, as for a package that was installed already.
 *
 * The check's own message of a warning can quote a file of the package, so it stays out,
 * and so does a path that is not one of a file of the package. This never throws: the
 * package is installed by then.
 */
export function installCheckAnswer(packageName: string, checked?: InstallCheckWarnings, storeDir = ""): InstallCheckAnswer {
  if (checked?.state !== "checked") {
    const state = checked?.state ?? "not-checked";
    return { state, sentence: `The extension check of ${packageName} ${NO_RESULT[state]}. This does not mean that the package has no warnings.` };
  }
  return {
    state: "checked",
    total: checked.warnings.length,
    warnings: checked.warnings.slice(0, MOST_LISTED).map(({ rule, file, line, fix }) => ({
      rule,
      ...(file !== undefined && isFileOfPackage(storeDir, file) ? { file, ...(line !== undefined ? { line } : {}) } : {}),
      sentence: fix.slice(0, MOST_CHARACTERS),
    })),
    ...(checked.warnings.length > 0 ? { note: NOTE } : {}),
  };
}

/**
 * What an install answers about the check of `packageName` and of the packages installed with it.
 *
 * `checks` can name a package more than once: the needed packages of an upload are installed one
 * after the other, and one can have brought the next, or another version of it. A list names a
 * package once. Both lists can name it: one version has warnings, and the check of the other
 * could not run or stopped. Only `not-checked` says nothing beside another entry, because the
 * package was there by then.
 */
export function installChecks(packageName: string, checks: readonly PackageCheck[]): InstallChecks {
  const dependencies = checks.filter((one) => one.packageName !== packageName);
  const names = (which: (check: InstallCheckAnswer) => boolean) =>
    new Set(dependencies.filter(({ check }) => which(check)).map((one) => one.packageName));
  const list = (of: Set<string>): PackageList => ({ total: of.size, packageNames: [...of].slice(0, MOST_LISTED) });
  const checked = names((check) => check.state !== "not-checked");
  const withoutResult = names((check) => check.state !== "checked" && check.state !== "not-checked");
  for (const name of names((check) => check.state === "not-checked")) if (!checked.has(name)) withoutResult.add(name);
  return {
    // The package itself is installed last, after all it needs.
    checkWarnings: checks.findLast((one) => one.packageName === packageName)?.check ?? installCheckAnswer(packageName),
    ...(dependencies.length > 0
      ? {
          dependencyCheckWarnings: {
            withWarnings: list(names((check) => check.state === "checked" && check.total > 0)),
            withoutResult: list(withoutResult),
          },
        }
      : {}),
  };
}

function isFileOfPackage(storeDir: string, file: string): boolean {
  // Without a folder the path would be looked up where the server runs.
  if (storeDir === "") return false;
  // The other signs of these classes do not show, or change how the text around them is shown.
  if (file.length > MOST_CHARACTERS || !isPlainPath(file) || /[\p{C}\p{Zl}\p{Zp}]/u.test(file)) return false;
  try {
    return lstatSync(path.join(storeDir, file)).isFile();
  } catch {
    return false;
  }
}

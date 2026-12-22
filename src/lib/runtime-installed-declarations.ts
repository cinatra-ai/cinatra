import "server-only";

// The roles, webhooks and streams of a package installed at RUN TIME reach their
// core consumers (cinatra#5459).
//
// The manifest generator reads `cinatra.roles`, `cinatra.webhooks` and
// `cinatra.streams` of each package present at build into the generated maps
// (src/lib/generated/agent-bindings.ts, webhooks.server.ts, streams.server.ts).
// A package installed while the app runs never enters them. This module reads
// the same three fields from the INSTALL — the store dir the install road
// verified and activated — with the generator's own rules, and keeps them in the
// holder below, which the consumers read beside their generated map.
//
// WHO CALLS IT. The two roads that already make a trusted install live in this
// process, at install time and at boot alike:
//   - the runtime package loader (runtime-package-loader.ts), for a package
//     whose server entry it activated: the DEFAULT record that is serving;
//   - the artifact bridge rescan (extension-artifact-bridge-rescan.ts), for a
//     metadata-only artifact package it registered.
// Both have already passed the anchor, integrity, signature and kind checks; no
// other road writes here. The capability teardown removes a package's entries.
//
// THE RULES (the generator's, from the same modules):
//   - a role has ONE claimant (`mergeRoleDeclarations`,
//     scripts/extensions/agent-binding-kinds.mjs): a role a package present at
//     build claims, or another run-time install claims, is refused with the
//     generator's sentence. The install road refuses such a package before it
//     finalizes (`enforceRuntimeInstalledClaimsInertly`, below); the refusal here
//     holds for what an install road did not see (two processes, a boot);
//   - webhooks and streams are a connector's (`kind: "connector"`), judged by
//     `validateWebhooksDeclaration` / `validateStreamsDeclaration`
//     (scripts/extensions/lib/connector-route-declarations.mjs). A hook's scope
//     is `<vendor>/<slug>/<hook>` from the package's own name, so no other
//     package can hold it. A stream slug has one owner among the run-time
//     installs; a slug another one holds is refused. Where the generated map
//     holds a scope or a slug, its entry answers (the consumers read the map
//     first, as field renderer bindings do).
//   - a handler is a BUILT module of the package (`.mjs`, `.cjs`, `.js`), named
//     by the declared subpath or the package's `exports` entry for it — the
//     serverEntry contract — and it must stay inside the package's own tree. It
//     is imported only when the route calls it, through the loader's one
//     realpath-bound import seam.
//
// Core names no extension here: every name comes from the installed manifest.

import path from "node:path";
import { readFile } from "node:fs/promises";
import { classifyServerEntryArtifact, resolveDeclaredServerEntry } from "@cinatra-ai/sdk-extensions";
import { mergeRoleDeclarations } from "../../scripts/extensions/agent-binding-kinds.mjs";
import {
  deriveWebhookLabel,
  validateStreamsDeclaration,
  validateWebhooksDeclaration,
  webhookSegmentsOfPackageName,
} from "../../scripts/extensions/lib/connector-route-declarations.mjs";
import { declaredToolModulePathIssue } from "@cinatra-ai/sdk-extensions/manifest";
import { GENERATED_AGENT_ROLE_BINDINGS } from "@/lib/generated/agent-bindings";
import type { GeneratedWebhookHandlerEntry } from "@/lib/generated/webhooks.server";
import type { GeneratedStreamEntry } from "@/lib/generated/streams.server";

type Manifest = { name?: unknown; exports?: unknown; cinatra?: Record<string, unknown> | null };

// ---------------------------------------------------------------------------
// THE HOLDER the consumers read. CROSS-COMPILATION SINGLETON: the install
// activates in one bundler compilation and the routes read in another, so it is
// anchored on a namespaced, versioned `Symbol.for` key (the pattern of
// extension-ui-registry.ts). The consumers read the key directly
// (extension-roles.ts, webhook-registry.server.ts, stream-registry.server.ts)
// rather than import this module, so the locked routes' module graphs do not
// grow by it; the teardown calls the clear this module publishes on its own key
// (the pattern of the version-keyed serving teardown): before this module
// loads, nothing was recorded, so there is nothing to clear.
// ---------------------------------------------------------------------------
export type RuntimeInstalledDeclarations = {
  /** role -> the package that claims it. */
  readonly roles: Map<string, string>;
  /** "<vendor>/<slug>/<hook>" -> the webhook entry. */
  readonly webhooks: Map<string, GeneratedWebhookHandlerEntry>;
  /** stream slug -> the stream entry. */
  readonly streams: Map<string, GeneratedStreamEntry>;
};
const HOLDER_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-declarations/v1");
const TEARDOWN_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-declarations-teardown/v1");
type GlobalSlots = { [k: symbol]: unknown };

/** The process-wide declarations of run-time installs (created empty on first use). */
export function runtimeInstalledDeclarations(): RuntimeInstalledDeclarations {
  const g = globalThis as unknown as GlobalSlots;
  return ((g[HOLDER_KEY] as RuntimeInstalledDeclarations | undefined) ??= {
    roles: new Map(),
    webhooks: new Map(),
    streams: new Map(),
  }) as RuntimeInstalledDeclarations;
}

/** Remove everything a package declared; returns the roles, hook scopes and stream slugs removed. */
export function clearRuntimeInstalledDeclarationsForPackage(packageName: string): {
  roles: string[];
  webhooks: string[];
  streams: string[];
} {
  const d = runtimeInstalledDeclarations();
  const removed = { roles: [] as string[], webhooks: [] as string[], streams: [] as string[] };
  for (const [role, claimant] of d.roles) {
    if (claimant === packageName) {
      d.roles.delete(role);
      removed.roles.push(role);
    }
  }
  for (const [key, entry] of d.webhooks) {
    if (entry.packageName === packageName) {
      d.webhooks.delete(key);
      removed.webhooks.push(key);
    }
  }
  for (const [key, entry] of d.streams) {
    if (entry.packageName === packageName) {
      d.streams.delete(key);
      removed.streams.push(key);
    }
  }
  return removed;
}
(globalThis as unknown as GlobalSlots)[TEARDOWN_KEY] = clearRuntimeInstalledDeclarationsForPackage;

const TAG = "[runtime-installed-declarations]";

async function readManifest(storeDir: string): Promise<Manifest> {
  const parsed = JSON.parse(await readFile(path.join(storeDir, "package.json"), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("package.json is not an object");
  return parsed as Manifest;
}

function cinatraOf(manifest: Manifest): Record<string, unknown> {
  const cin = manifest.cinatra;
  return cin && typeof cin === "object" && !Array.isArray(cin) ? cin : {};
}

/**
 * The generator's role rule over `roles` of `packageName`, against every claim in
 * force: the generated map and the run-time installs of OTHER packages. Returns
 * the rule's sentences; none = the claims hold.
 */
export function runtimeRoleClaimProblems(packageName: string, roles: unknown): string[] {
  const inForce: Array<{ packageName: string; roles: string[] }> = [];
  for (const [role, claimant] of Object.entries(GENERATED_AGENT_ROLE_BINDINGS)) {
    inForce.push({ packageName: claimant, roles: [role] });
  }
  for (const [role, claimant] of runtimeInstalledDeclarations().roles) {
    if (claimant !== packageName) inForce.push({ packageName: claimant, roles: [role] });
  }
  const { errors } = mergeRoleDeclarations([...inForce, { packageName, roles }]) as { errors: string[] };
  return errors;
}

/** The owner of a stream slug other than `packageName` among the run-time installs. */
function otherStreamOwner(slug: string, packageName: string): string | null {
  const runtime = runtimeInstalledDeclarations().streams.get(slug);
  return runtime && runtime.packageName !== packageName ? runtime.packageName : null;
}

/**
 * The absolute path of a declared handler inside the package, or null when it is
 * not a built module of the package's own tree: the declared subpath or the
 * package's `exports` entry for it (the serverEntry contract), `.mjs`/`.cjs`/`.js`,
 * no traversal.
 */
function handlerModulePath(storeDir: string, exportsMap: unknown, handler: string): string | null {
  const resolved = resolveDeclaredServerEntry(exportsMap, handler);
  if (resolved.kind !== "resolved") return null;
  if (classifyServerEntryArtifact(resolved.rel) !== "importable") return null;
  // The declared-module rule of a package's own files (the one `cinatra.tools`
  // modules meet), then the resolved path must stay under the package root.
  if (declaredToolModulePathIssue(resolved.rel) !== null) return null;
  const root = path.resolve(storeDir);
  const abs = path.resolve(root, resolved.rel.trim().slice(2));
  return abs.startsWith(root + path.sep) ? abs : null;
}

/** The loader of a handler module: the loader's realpath-bound import seam, at call time. */
function loadFromInstall(absPath: string, storeDir: string): () => Promise<unknown> {
  return async () => {
    const { importFileFromPackageDirRealpathBound } = await import("@/lib/runtime-package-loader");
    return importFileFromPackageDirRealpathBound(absPath, storeDir);
  };
}

export type RecordedRuntimeDeclarations = {
  roles: string[];
  webhooks: string[];
  streams: string[];
  /** The rule's sentence for each declaration that was not taken. */
  refused: string[];
};

/**
 * Read what the installed package at `storeDir` declares for core and make it
 * reach its consumers, replacing whatever this package declared before. Called
 * only by the roads that activated the install (see the header). Never throws
 * for a declaration: a refused one is named in `refused` and logged.
 */
export async function recordRuntimeInstalledDeclarations(input: {
  packageName: string;
  kind: string | null;
  storeDir: string;
}): Promise<RecordedRuntimeDeclarations> {
  const { packageName, kind, storeDir } = input;
  clearRuntimeInstalledDeclarationsForPackage(packageName);
  const out: RecordedRuntimeDeclarations = { roles: [], webhooks: [], streams: [], refused: [] };
  const manifest = await readManifest(storeDir);
  if (manifest.name !== packageName) {
    out.refused.push(`${packageName}: the package.json at the install names ${JSON.stringify(manifest.name)}`);
    console.warn(`${TAG} ${out.refused[0]}; nothing of it is read`);
    return out;
  }
  const cin = cinatraOf(manifest);
  const d = runtimeInstalledDeclarations();

  // Roles: each claim alone, so a refused role does not take the others with it.
  if (cin.roles !== undefined) {
    if (!Array.isArray(cin.roles)) {
      out.refused.push(...runtimeRoleClaimProblems(packageName, cin.roles));
    } else {
      for (const role of cin.roles as unknown[]) {
        const problems = runtimeRoleClaimProblems(packageName, [role]);
        if (problems.length > 0) {
          out.refused.push(...problems);
          continue;
        }
        d.roles.set(role as string, packageName);
        out.roles.push(role as string);
      }
    }
  }

  if (kind === "connector" && cin.webhooks !== undefined) {
    const errors = validateWebhooksDeclaration(packageName, cin.webhooks) as string[];
    const segments = webhookSegmentsOfPackageName(packageName) as { vendor: string; slug: string } | null;
    if (errors.length > 0) {
      out.refused.push(...errors);
    } else if (!segments) {
      out.refused.push(
        `${packageName} declares cinatra.webhooks but its package name does not derive a kebab-case @<vendor>/<slug> pair`,
      );
    } else {
      const hooks = (cin.webhooks as { hooks: Array<Record<string, unknown>> }).hooks;
      for (const h of hooks) {
        const hook = h.id as string;
        const scope = `${segments.vendor}/${segments.slug}/${hook}`;
        const abs = handlerModulePath(storeDir, manifest.exports, h.handler as string);
        if (abs === null) {
          out.refused.push(
            `${packageName} cinatra.webhooks hook "${hook}" handler "${String(h.handler)}" is not a built module ` +
              `(.mjs, .cjs or .js) inside the package`,
          );
          continue;
        }
        const label = typeof h.label === "string" && h.label.trim() ? h.label.trim() : (deriveWebhookLabel(hook) as string);
        const entry: GeneratedWebhookHandlerEntry = {
          resolution: "guardedOptional",
          load: loadFromInstall(abs, storeDir),
          packageName,
          factory: h.factory as string,
          vendor: segments.vendor,
          slug: segments.slug,
          hook,
          label,
          ...(Number.isInteger(h.rejectStatus) ? { rejectStatus: h.rejectStatus as number } : {}),
          ...(Number.isInteger(h.schemaVersion) ? { schemaVersion: h.schemaVersion as number } : {}),
        };
        d.webhooks.set(scope, entry);
        out.webhooks.push(scope);
      }
    }
  }

  if (kind === "connector" && cin.streams !== undefined) {
    const errors = validateStreamsDeclaration(packageName, cin.streams) as string[];
    if (errors.length > 0) {
      out.refused.push(...errors);
    } else {
      const streams = (cin.streams as { streams: Array<Record<string, unknown>> }).streams;
      for (const s of streams) {
        const slug = s.streamSlug as string;
        const owner = otherStreamOwner(slug, packageName);
        if (owner) {
          out.refused.push(`duplicate stream slug "${slug}" (${owner} and ${packageName})`);
          continue;
        }
        const abs = handlerModulePath(storeDir, manifest.exports, s.handler as string);
        if (abs === null) {
          out.refused.push(
            `${packageName} cinatra.streams "${slug}" handler "${String(s.handler)}" is not a built module ` +
              `(.mjs, .cjs or .js) inside the package`,
          );
          continue;
        }
        const entry: GeneratedStreamEntry = {
          resolution: "guardedOptional",
          load: loadFromInstall(abs, storeDir),
          packageName,
          factory: s.factory as string,
          streamSlug: slug,
          label: (s.label as string).trim(),
          ...(typeof s.resume === "boolean" ? { resume: s.resume } : {}),
        };
        d.streams.set(slug, entry);
        out.streams.push(slug);
      }
    }
  }

  for (const problem of out.refused) console.warn(`${TAG} not taken: ${problem}`);
  return out;
}

/**
 * The claims of the package at `storeDir` that another claimant holds: its roles
 * (any kind; the generated map and the other run-time installs) and, for a
 * connector, its stream slugs (the other run-time installs). The install road
 * refuses a package with any (see `enforceRuntimeInstalledClaimsInertly`).
 */
export async function runtimeInstalledClaimProblems(storeDir: string, packageName: string): Promise<string[]> {
  let manifest: Manifest;
  try {
    manifest = await readManifest(storeDir);
  } catch {
    // No readable manifest claims nothing; the install road's earlier gates
    // refuse such a package with their own reason.
    return [];
  }
  const cin = cinatraOf(manifest);
  const problems: string[] = [];
  if (cin.roles !== undefined) problems.push(...runtimeRoleClaimProblems(packageName, cin.roles));
  if (cin.kind === "connector" && cin.streams !== undefined) {
    const streams = (cin.streams as { streams?: unknown }).streams;
    for (const s of Array.isArray(streams) ? streams : []) {
      const slug = (s as { streamSlug?: unknown } | null)?.streamSlug;
      if (typeof slug !== "string") continue;
      const owner = otherStreamOwner(slug, packageName);
      if (owner) problems.push(`duplicate stream slug "${slug}" (${owner} and ${packageName})`);
    }
  }
  return problems;
}

/** Refusal raised when an installed package claims what another claimant holds. */
export class RuntimeInstalledClaimError extends Error {
  readonly problems: string[];
  constructor(packageName: string, problems: string[]) {
    super(`${TAG} refusing to install ${packageName}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    this.name = "RuntimeInstalledClaimError";
    this.problems = problems;
  }
}

/**
 * The install road's check (before the install finalizes): a package that claims
 * a role or a stream slug another claimant holds is refused, as the generator
 * refuses the build. Same inert window and GC contract as the kind role rules.
 */
export async function enforceRuntimeInstalledClaimsInertly(
  deps: { gcStoreDir?: (storeDir: string) => Promise<void> },
  input: { storeDir: string; packageName: string; isLiveDigest: () => boolean },
): Promise<void> {
  const problems = await runtimeInstalledClaimProblems(input.storeDir, input.packageName);
  if (problems.length === 0) return;
  if (deps.gcStoreDir && !input.isLiveDigest()) {
    try {
      await deps.gcStoreDir(input.storeDir);
    } catch {
      /* best-effort GC — a leftover dir is recovered by a later retry's gate. */
    }
  }
  throw new RuntimeInstalledClaimError(input.packageName, problems);
}

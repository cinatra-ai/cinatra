import "server-only";

// Installed-package field-renderer binding collector (cinatra#151 Stage 5).
//
// SOURCE B of the two-source binding registration (Source A is the generated
// build-time map src/lib/generated/agent-bindings.ts): agent packages
// installed at RUNTIME (marketplace/registry installs) are MATERIALIZED on
// disk under `resolveAgentRuntimeMountDir()` (the projected runtime mount) with their
// package.json manifest — this module enumerates those manifests, validates
// `cinatra.fieldRenderers` with the SAME shared validator the generator uses
// (scripts/extensions/agent-binding-kinds.mjs) and returns normalized
// entries. Posture: SKIP-WARN — runtime data can never break the host
// (generation-time data is fail-closed instead).
//
// Sync on purpose: the A2UI adapter's translator resolution happens inside
// synchronous adapter construction/dispatch, and the registry merge wants a
// deterministic snapshot. The scan is a bounded readdir over
// extensions/<scope>/<name>/package.json with a short TTL cache.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTEXT_ASK_FIELD_RENDERER_KIND,
  validateFieldRendererDeclarations,
  mergeFieldRendererBindings,
  comparableFieldRendererBinding,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dependency-free .mjs data/validation module (allowJs)
} from "../../../scripts/extensions/agent-binding-kinds.mjs";
import {
  GENERATED_FIELD_RENDERER_BINDINGS,
} from "@/lib/generated/agent-bindings";
import { resolveAgentRuntimeMountDir } from "./agent-runtime-mount";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";
import type { FieldRendererBindingInput } from "./register-default-renderers";
import {
  A2UI_MID_RUN_TRANSLATOR_KINDS,
  type MidRunTranslatorResolver,
} from "@cinatra-ai/agent-ui-protocol/server";

type CollectedBinding = FieldRendererBindingInput & { declaredBy: string };

const CACHE_TTL_MS = 10_000;
let cache: { at: number; entries: CollectedBinding[] } | null = null;

/** Test hook — drop the TTL cache. */
export function __clearInstalledFieldRendererBindingsCache(): void {
  cache = null;
}

/**
 * Enumerate `<agentInstallDir>/<scope>/<name>/package.json` and collect the
 * validated `cinatra.fieldRenderers` declarations. Returns [] on any
 * environment where the install dir is unreadable (build contexts, fresh
 * trees) — absence of runtime bindings is a NORMAL state.
 */
export function collectInstalledFieldRendererBindings(): CollectedBinding[] {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.entries;
  const all: CollectedBinding[] = [];
  let installDir: string;
  try {
    installDir = resolveAgentRuntimeMountDir();
  } catch {
    return [];
  }
  // SORTED traversal — first-declarer-wins among runtime duplicates must be
  // deterministic (alphabetical), never filesystem-order dependent (the
  // converged "generated-then-alphabetical" merge order).
  let scopes: string[] = [];
  try {
    scopes = readdirSync(installDir).sort();
  } catch {
    return [];
  }
  for (const scope of scopes) {
    let dirs: string[] = [];
    try {
      dirs = readdirSync(join(installDir, scope)).sort();
    } catch {
      continue;
    }
    for (const dir of dirs) {
      let pkg: {
        name?: unknown;
        cinatra?: { fieldRenderers?: unknown };
      };
      try {
        pkg = JSON.parse(
          readFileSync(join(installDir, scope, dir, "package.json"), "utf8"),
        );
      } catch {
        continue; // not a package dir
      }
      const packageName = typeof pkg.name === "string" ? pkg.name : null;
      const declared = pkg.cinatra?.fieldRenderers;
      if (!packageName || declared === undefined) continue;
      // An installed package's binding of a kind core does not know is kept
      // (warned), so its step gets the plain schema form (cinatra#5849).
      const { entries, errors, warnings } = validateFieldRendererDeclarations(
        packageName,
        declared,
        { keepUnknownKind: true },
      ) as { entries: CollectedBinding[]; errors: string[]; warnings: string[] };
      for (const err of errors) {
        console.warn(`[field-renderer-bindings] skipped invalid declaration: ${err}`);
      }
      for (const w of warnings) console.warn(`[field-renderer-bindings] ${w}`);
      all.push(...entries);
    }
  }
  const { merged, errors: mergeErrors } = mergeFieldRendererBindings(all) as {
    merged: CollectedBinding[];
    errors: string[];
  };
  for (const err of mergeErrors) {
    console.warn(`[field-renderer-bindings] conflicting declarations (first declarer wins): ${err}`);
  }
  cache = { at: Date.now(), entries: merged };
  return merged;
}

/**
 * The merged binding snapshot: generated build-time bindings FIRST
 * (precedence), then installed-package bindings for ids the generated map
 * does not carry. Deterministic; used by the server action, the A2UI
 * translator resolver, and kind-based ID lookups.
 */
const warnedGeneratedDivergence = new Set<string>();

export function getMergedFieldRendererBindings(): ReadonlyArray<CollectedBinding> {
  const generatedById = new Map(
    GENERATED_FIELD_RENDERER_BINDINGS.map((b) => [b.id, b]),
  );
  const runtimeOnly: CollectedBinding[] = [];
  for (const b of collectInstalledFieldRendererBindings()) {
    const generated = generatedById.get(b.id);
    if (!generated) {
      runtimeOnly.push(b);
      continue;
    }
    // Generated precedence; a DIVERGENT runtime duplicate is named loudly
    // (once per id) so a drifted installed package is diagnosable — runtime
    // data still never breaks the host.
    if (
      comparableFieldRendererBinding(generated) !==
        comparableFieldRendererBinding(b) &&
      !warnedGeneratedDivergence.has(b.id)
    ) {
      warnedGeneratedDivergence.add(b.id);
      console.warn(
        `[field-renderer-bindings] installed package ${b.declaredBy} declares ${b.id} ` +
          `divergently from the generated binding (declared by ${generated.declaredBy}); ` +
          `the generated binding wins`,
      );
    }
  }
  return [
    ...(GENERATED_FIELD_RENDERER_BINDINGS as ReadonlyArray<CollectedBinding>),
    ...runtimeOnly,
  ];
}

/**
 * Resolve the canonical renderer ID bound to a KIND (e.g. the reviewer
 * output-envelope check in execution.ts). `undefined` when no present/
 * installed package binds the kind — callers treat that as "gate class not
 * present", the established degraded state.
 */
export function resolveRendererIdForKind(kind: string): string | undefined {
  return getMergedFieldRendererBindings().find((b) => b.kind === kind)?.id;
}

/** `schema` without every `x-renderer`, at any depth, that names one of `ids`; the same object when none does. */
function withoutRenderers(schema: unknown, ids: ReadonlySet<string>): unknown {
  if (schema === null || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) {
    const items = schema.map((item) => withoutRenderers(item, ids));
    return items.some((item, i) => item !== schema[i]) ? items : schema;
  }
  let changed = false;
  const kept: [string, unknown][] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "x-renderer" && typeof value === "string" && ids.has(value)) {
      changed = true;
      continue;
    }
    const next = withoutRenderers(value, ids);
    if (next !== value) changed = true;
    kept.push([key, next]);
  }
  return changed ? Object.fromEntries(kept) : schema;
}

/**
 * A question an agent asks is never drawn with the host's context selector
 * (cinatra#5988). The selector is the screen of core's own context step, so the
 * run hands it only to a pause it reads as a context ask; every other pause
 * goes through here before it is emitted and stored, and every surface draws
 * what was emitted. A renderer that resolves to the selector, on the pause or
 * on a field inside its schema, gives way to the generic form: the step is
 * drawn as if it had named none. Anything else comes back as it is.
 *
 * The bindings are read when the run pauses, so it does not matter when the
 * step was compiled or its binding installed. The names are the ones the client
 * registry resolves: each binding's id, and the kind's bare alias, which is the
 * kind's own name (`RENDERER_KIND_TABLE`, register-default-renderers.ts).
 */
export function asOrdinaryQuestion<
  T extends { readonly schema: Record<string, unknown>; readonly xRenderer: string },
>(artifact: T): T {
  const selectors = new Set<string>([CONTEXT_ASK_FIELD_RENDERER_KIND]);
  for (const b of getMergedFieldRendererBindings()) {
    if (b.kind === CONTEXT_ASK_FIELD_RENDERER_KIND) selectors.add(b.id);
  }
  const schema = withoutRenderers(artifact.schema, selectors) as Record<string, unknown>;
  if (selectors.has(artifact.xRenderer)) {
    // The schema says which renderer drew the question: a submitted step is
    // shown again from its stored schema (ReadOnlyHitlReplay).
    return {
      ...artifact,
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      schema: { ...schema, "x-renderer": SCHEMA_FIELD_FALLBACK_RENDERER_ID },
    };
  }
  return schema === artifact.schema ? artifact : { ...artifact, schema };
}

/**
 * Build the A2UI mid-run translator resolver the host injects into
 * A2UiAdapter: full xRenderer ID -> the manifest-declared translator KIND ->
 * the neutral translator primitive owned by agent-ui-protocol. The name is any
 * string a package wrote: only an OWN key of the table is a translator, and the
 * table is empty today (cinatra#5849).
 */
export function buildA2UiMidRunTranslatorResolver(): MidRunTranslatorResolver {
  return (xRenderer) => {
    const binding = getMergedFieldRendererBindings().find(
      (b) => b.id === xRenderer && b.a2uiTranslator !== undefined,
    );
    const name = binding?.a2uiTranslator;
    return name !== undefined && Object.hasOwn(A2UI_MID_RUN_TRANSLATOR_KINDS, name) ? A2UI_MID_RUN_TRANSLATOR_KINDS[name] : undefined;
  };
}

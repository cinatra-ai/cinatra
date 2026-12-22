import "server-only";

// The inbound webhooks of a connector installed at RUN TIME reach the webhook
// route (cinatra#5459).
//
// The manifest generator reads `cinatra.webhooks` of each connector present at
// build into the generated map (src/lib/generated/webhooks.server.ts). A
// connector installed while the app runs never enters it, so `resolveWebhook`
// (webhook-registry.server.ts) answered nothing for it. This module reads the
// same field from the INSTALL with the generator's own rule
// (scripts/extensions/lib/connector-webhook-declarations.mjs) and keeps the hooks
// in a process-wide registry that `resolveWebhook` reads beside the generated map.
//
// WHO CALLS IT. Only the runtime package loader (runtime-package-loader.ts), for
// the DEFAULT store record it activated and that is serving: after the anchor,
// kind and digest binding, the integrity re-verify, the signature and the trust
// classifier, at install time and at boot alike. No other road writes here. The
// capability teardown (extension-capability-teardown.ts), which every activation,
// update and retire path fires, removes a package's hooks; the next activation
// records them again from the install it activates.
//
// NO CROSS-PACKAGE CLAIM. A hook's scope is `<vendor>/<slug>/<hook>` from the
// package's OWN name (npm scope and package name), so no other package can hold
// it; where the generated map holds a scope (the same package present at build),
// its entry answers first. Roles and stream slugs are global names that need an
// ownership rule across run-time installs; they are not read here.
//
// A handler is a BUILT module of the package (`.mjs`, `.cjs`, `.js`), named by the
// declared subpath or the package's `exports` entry for it (the serverEntry
// contract), and it must stay inside the package's own tree. It is imported only
// when the route calls it, through the loader's one realpath-bound import seam.
//
// Core names no extension here: every name comes from the installed manifest.

import path from "node:path";
import { readFile } from "node:fs/promises";
import { classifyServerEntryArtifact, resolveDeclaredServerEntry } from "@cinatra-ai/sdk-extensions";
import { declaredToolModulePathIssue } from "@cinatra-ai/sdk-extensions/manifest";
import {
  deriveWebhookLabel,
  validateWebhooksDeclaration,
  webhookSegmentsOfPackageName,
} from "../../scripts/extensions/lib/connector-webhook-declarations.mjs";
import type { GeneratedWebhookHandlerEntry } from "@/lib/generated/webhooks.server";

// ---------------------------------------------------------------------------
// THE REGISTRY the webhook route reads. CROSS-COMPILATION SINGLETON: the install
// activates in one bundler compilation and the route reads in another, so it is
// anchored on a namespaced, versioned `Symbol.for` key (the pattern of
// extension-ui-registry.ts). webhook-registry.server.ts reads the key directly
// rather than import this module, so the locked routes' module graphs do not grow
// by it; the teardown calls the clear this module publishes on its own key (the
// pattern of the version-keyed serving teardown): before this module loads,
// nothing was recorded, so there is nothing to clear.
// ---------------------------------------------------------------------------
const REGISTRY_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-webhooks/v1");
const TEARDOWN_KEY = Symbol.for("@cinatra-ai/host:runtime-installed-webhooks-teardown/v1");
type GlobalSlots = { [k: symbol]: unknown };

/** "<vendor>/<slug>/<hook>" -> the webhook entry of a run-time install. */
export function runtimeInstalledWebhooks(): Map<string, GeneratedWebhookHandlerEntry> {
  const g = globalThis as unknown as GlobalSlots;
  return ((g[REGISTRY_KEY] as Map<string, GeneratedWebhookHandlerEntry> | undefined) ??= new Map()) as Map<
    string,
    GeneratedWebhookHandlerEntry
  >;
}

/** Remove every hook a package's install declared; returns the scopes removed. */
export function clearRuntimeInstalledWebhooksForPackage(packageName: string): string[] {
  const hooks = runtimeInstalledWebhooks();
  const removed: string[] = [];
  for (const [scope, entry] of [...hooks]) {
    if (entry.packageName === packageName) {
      hooks.delete(scope);
      removed.push(scope);
    }
  }
  return removed;
}
(globalThis as unknown as GlobalSlots)[TEARDOWN_KEY] = clearRuntimeInstalledWebhooksForPackage;

const TAG = "[runtime-installed-webhooks]";

/**
 * The absolute path of a declared handler inside the package, or null when it is
 * not a built module of the package's own tree.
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

export type RecordedRuntimeWebhooks = {
  webhooks: string[];
  /** The rule's sentence for each hook that was not taken. */
  refused: string[];
};

/**
 * Read the hooks the installed connector at `storeDir` declares and make them
 * reach the webhook route, replacing what this package declared before. Called
 * only by the loader for a record it activated (see the header). Never throws for
 * a declaration: a refused hook is named in `refused` and logged.
 */
export async function recordRuntimeInstalledWebhooks(input: {
  packageName: string;
  kind: string | null;
  storeDir: string;
}): Promise<RecordedRuntimeWebhooks> {
  const { packageName, kind, storeDir } = input;
  const out: RecordedRuntimeWebhooks = { webhooks: [], refused: [] };
  // Read first, then replace in one tick: no lookup gap while the file is read.
  const parsed = JSON.parse(await readFile(path.join(storeDir, "package.json"), "utf8")) as unknown;
  clearRuntimeInstalledWebhooksForPackage(packageName);
  if (kind !== "connector") return out;
  const manifest = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as {
    name?: unknown;
    exports?: unknown;
    cinatra?: { webhooks?: unknown } | null;
  };
  if (manifest.name !== packageName) {
    out.refused.push(`${packageName}: the package.json at the install names ${JSON.stringify(manifest.name)}`);
  } else if (manifest.cinatra && manifest.cinatra.webhooks !== undefined) {
    const errors = validateWebhooksDeclaration(packageName, manifest.cinatra.webhooks) as string[];
    const segments = webhookSegmentsOfPackageName(packageName) as { vendor: string; slug: string } | null;
    if (errors.length > 0) {
      out.refused.push(...errors);
    } else if (!segments) {
      out.refused.push(
        `${packageName} declares cinatra.webhooks but its package name does not derive a kebab-case @<vendor>/<slug> pair`,
      );
    } else {
      const hooks = runtimeInstalledWebhooks();
      for (const h of (manifest.cinatra.webhooks as { hooks: Array<Record<string, unknown>> }).hooks) {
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
        hooks.set(scope, {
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
        });
        out.webhooks.push(scope);
      }
    }
  }
  for (const problem of out.refused) console.warn(`${TAG} not taken: ${problem}`);
  return out;
}

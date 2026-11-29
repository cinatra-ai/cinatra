import "server-only";

// Host-side resolution of the `blog-system` capability (the lazy/guarded
// host-access cutover): the blog-connector registers its facade entry points
// (draft-payload build, image materialization, the legacy WP content-converter
// lookup) as a capability provider from `register(ctx)`; the host's blog
// surfaces (src/lib/blog/*) resolve them HERE at call time — never by
// value-importing the package.
//
// Degraded mode: provider absent (connector not installed/active) →
// `resolveBlogSystem()` returns null; callers degrade per feature
// (draft build / image materialization throw a descriptive error surfaced by
// their existing failure paths; the WP content-convert primitive falls back
// to its passthrough result).

import type { BlogSystemProvider } from "@cinatra-ai/sdk-extensions";
import { BLOG_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { chooseCapabilityProvider } from "@/lib/pm-work-store-selection";

// Structural guard: a capability impl is `unknown` by contract.
function isBlogSystemProvider(impl: unknown): impl is BlogSystemProvider {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as {
    buildDraftPayload?: unknown;
    materializeBlogImage?: unknown;
    getWordPressContentConverter?: unknown;
  };
  return (
    typeof candidate.buildDraftPayload === "function" &&
    typeof candidate.materializeBlogImage === "function" &&
    typeof candidate.getWordPressContentConverter === "function"
  );
}

/** The live blog-system facade, or null when no blog-system provider is
 *  registered. With several providers the configured choice wins; with several
 *  and no choice this throws a refusal naming them (pm-work-store-selection). */
export function resolveBlogSystem(): BlogSystemProvider | null {
  return chooseCapabilityProvider(BLOG_SYSTEM_CAPABILITY, isBlogSystemProvider, "Blog system");
}

/** Refuse an ambiguous or stale blog-system provider choice (cinatra#4850) at
 *  once. A caller that turns any failure of a later step into a pass-through
 *  (the WordPress content conversion) calls this first, so that pass-through
 *  keeps meaning only "no provider registered". */
export function assertBlogSystemChoice(): void {
  resolveBlogSystem();
}

/** Fail-loud resolution for features that cannot proceed without the facade.
 *  A publish flow calls it ONCE, before its first outward write, so a refused
 *  choice (cinatra#4850) never leaves an orphaned or duplicated upload. */
export function requireBlogSystem(): BlogSystemProvider {
  const provider = resolveBlogSystem();
  if (!provider) {
    throw new Error(
      "Blog system unavailable — the blog connector extension is not installed/active. " +
        "Install/activate it to build blog drafts or materialize blog images.",
    );
  }
  return provider;
}

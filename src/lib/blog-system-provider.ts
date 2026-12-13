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
// their existing failure paths). Core no longer calls the converter lookup
// (cinatra#4862), so a converter an extension registers is not called; the
// guard below still checks the lookup while the SDK type has it.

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

/** The live blog-system facade: the configured choice (pm-work-store-selection)
 *  among several providers, else the only registered provider, else null (no
 *  provider, or several and no valid choice). */
export function resolveBlogSystem(): BlogSystemProvider | null {
  return chooseCapabilityProvider(BLOG_SYSTEM_CAPABILITY, isBlogSystemProvider);
}

/** Fail-loud resolution for features that cannot proceed without the facade. */
export function requireBlogSystem(): BlogSystemProvider {
  const provider = resolveBlogSystem();
  if (!provider) {
    throw new Error(
      "Blog system unavailable — no blog connector extension is installed/active, or several are " +
        "and none is chosen. Install/activate one (or choose one) to build blog drafts or materialize blog images.",
    );
  }
  return provider;
}

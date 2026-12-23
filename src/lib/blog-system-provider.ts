import "server-only";

// Host-side resolution of the `blog-system` capability (the lazy/guarded
// host-access cutover): the blog-connector registers its facade entry points
// as a capability provider from `register(ctx)`; the host's blog surfaces
// (src/lib/blog/*) resolve them HERE at call time — never by value-importing
// the package.
//
// Degraded mode: provider absent (connector not installed/active) →
// `resolveBlogSystem()` returns null; callers degrade per feature (the draft
// build throws a descriptive error surfaced by its existing failure path).
// Core calls only `buildDraftPayload`: it calls neither the image member
// (cinatra#4529) nor the converter lookup (cinatra#4862). Both stay optional
// on the SDK type for extensions that still register them, so the check in
// `CHOSEN_PROVIDER_CAPABILITIES` asks for the one member core calls.

import type { BlogSystemProvider } from "@cinatra-ai/sdk-extensions";
import { BLOG_SYSTEM_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { chooseCapabilityProvider } from "@/lib/pm-work-store-selection";

/** The live blog-system facade: the configured choice (pm-work-store-selection)
 *  among several providers, else the only registered provider, else null (no
 *  provider, or several and no valid choice). */
export function resolveBlogSystem(): BlogSystemProvider | null {
  return chooseCapabilityProvider(BLOG_SYSTEM_CAPABILITY);
}

/** Fail-loud resolution for features that cannot proceed without the facade. */
export function requireBlogSystem(): BlogSystemProvider {
  const provider = resolveBlogSystem();
  if (!provider) {
    throw new Error(
      "Blog system unavailable — no blog connector extension is installed/active, or several are " +
        "and none is chosen. Install/activate one (or choose one) to build blog drafts.",
    );
  }
  return provider;
}

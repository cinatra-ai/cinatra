import "server-only";

// ---------------------------------------------------------------------------
// Host-side blog ROUTING service and the SDK blog provider slot.
//
// The blog code under src/lib/blog and the blog project store are gone
// (cinatra#4864). This module stays only as long as the pinned blog connector
// asks for it, and goes with cinatra#4864:
//
//   - its `register(ctx)` refuses to activate unless the host publishes the
//     `@cinatra-ai/host:blog-routing` service. The service is published empty.
//
// This module also keeps the SDK blog provider slot bound, routing a site
// connector's `registerBlogConnectorViaProvider(...)` into the generic
// capability registry (`BLOG_PROVIDER_CAPABILITY`) — the facade resolves that
// capability lazily, so the host still names no vendor scope and boot order
// never matters.
// ---------------------------------------------------------------------------

import { setBlogConnectorProvider } from "@cinatra-ai/sdk-extensions";
import { BLOG_PROVIDER_CAPABILITY, HOST_CONNECTOR_SERVICE_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

let _registered = false;

export function registerBlogProviders(): void {
  if (_registered) return;
  _registered = true;

  registerCapabilityProvider(HOST_CONNECTOR_SERVICE_CAPABILITIES.blogRouting, {
    packageName: "@cinatra-ai/host",
    impl: {
      projectStore: undefined,
    },
  });

  // SDK slot → capability registry. A connector registered through the slot is
  // keyed by its own connectorId (synthetic per-connector package key, so two
  // site connectors never replace each other) and surfaces to the facade via
  // its lazy `BLOG_PROVIDER_CAPABILITY` resolution.
  setBlogConnectorProvider({
    registerBlogConnector: (connector) => {
      const provider = {
        packageName: `blog-provider-slot:${connector.definition.connectorId}`,
        impl: connector,
      };
      registerCapabilityProvider(BLOG_PROVIDER_CAPABILITY, provider);
    },
  });
}

// Auto-register on module load — boot paths import this module at startup.
registerBlogProviders();

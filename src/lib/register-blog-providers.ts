import "server-only";

// ---------------------------------------------------------------------------
// Host-side blog ROUTING services.
//
// Transport-registration cutover: this module no longer imports the blog facade package. The
// blog facade extension configures ITSELF at activation (its `serverEntry`
// `register(ctx)` calls its own `configureBlogSystem` + registers the generic
// default connector), resolving the HOST-side impl this module publishes
// under the `@cinatra-ai/host:blog-routing` capability:
//
//   - the blog project store.
//
// This module also keeps the SDK blog provider slot bound, routing a site
// connector's `registerBlogConnectorViaProvider(...)` into the generic
// capability registry (`BLOG_PROVIDER_CAPABILITY`) — the facade resolves that
// capability lazily, so the host still names no vendor scope and boot order
// never matters.
// ---------------------------------------------------------------------------

import { setBlogConnectorProvider } from "@cinatra-ai/sdk-extensions";
import { BLOG_PROVIDER_CAPABILITY, HOST_CONNECTOR_SERVICE_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import { createBlogProjectStore } from "@/lib/blog-project-store";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";

let _registered = false;

export function registerBlogProviders(): void {
  if (_registered) return;
  _registered = true;

  registerCapabilityProvider(HOST_CONNECTOR_SERVICE_CAPABILITIES.blogRouting, {
    packageName: "@cinatra-ai/host",
    impl: {
      projectStore: createBlogProjectStore(),
    },
  });

  // SDK slot → capability registry. A connector registered through the slot is
  // keyed by its own connectorId (synthetic per-connector package key, so two
  // site connectors never replace each other) and surfaces to the facade via
  // its lazy `BLOG_PROVIDER_CAPABILITY` resolution. It is registered under the
  // older package-named key as well, because the released blog facade
  // (v0.1.2) reads only that key; the facade keeps the first connector per
  // connectorId, so the two registrations never list one connector twice.
  // The older key leaves once a released facade reads BLOG_PROVIDER_CAPABILITY
  // (cinatra#5319).
  setBlogConnectorProvider({
    registerBlogConnector: (connector) => {
      const provider = {
        packageName: `blog-provider-slot:${connector.definition.connectorId}`,
        impl: connector,
      };
      registerCapabilityProvider(BLOG_PROVIDER_CAPABILITY, provider);
      registerCapabilityProvider("blog-connector", provider);
    },
  });
}

// Auto-register on module load — boot paths import this module at startup.
registerBlogProviders();

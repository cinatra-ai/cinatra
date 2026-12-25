import "server-only";

// ---------------------------------------------------------------------------
// Host-side wiring for @cinatra-ai/google-oauth-connector (SDK-only
// decouple).
//
// The connector's setup page OWNS its setup-impl + save action and resolves the
// Google-OAuth facade through ONE SDK DI slot —
// `requireGoogleOAuthConnectionProvider()` — for BOTH the render and
// the relocated "use server" save action (the action runs in a separate bundle
// with no ctx). This module binds that slot at boot via
// `setGoogleOAuthConnectionProvider`, delegating to the host-side
// google-oauth-connection facade (a `packages/` host module — not an extension —
// so importing it here is allowed). `register(ctx)` does NOT fire for this
// connector (serverEntry:null, the StaticBundleLoader skips it), so the provider
// is bound host-side here.
//
// This module imports ONLY the SDK + host packages — it names NO
// @cinatra-ai/<extension>, so it adds ZERO core→extension edge (no baseline
// entry, unlike register-email-providers). Auto-registers on import;
// src/instrumentation.node.ts imports it at boot.
// ---------------------------------------------------------------------------

import { setGoogleOAuthConnectionProvider, type SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import {
  getGoogleOAuthSettings,
  getGoogleOAuthStatus,
  readGoogleOAuthConfigurationPresenceForPreflight,
  saveGoogleOAuthSettings,
} from "@cinatra-ai/google-oauth-connection";
import { getNangoOAuthCallbackUrl } from "@/lib/nango-system";
import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

// The single host-side Google-OAuth facade, delegating to the google-oauth-connection
// host module. The connector resolves it via requireGoogleOAuthConnectionProvider()
// in both its setup-page render and its "use server" save action.
const googleOAuthFacade = {
  getSettings: getGoogleOAuthSettings,
  getStatus: getGoogleOAuthStatus,
  getOAuthCallbackUrl: getNangoOAuthCallbackUrl,
  saveSettings: saveGoogleOAuthSettings,
};

setGoogleOAuthConnectionProvider(googleOAuthFacade);

// This connector's existing host binder owns the read-only configuration
// reader. Register its actual function, not a cached presence verdict; core
// resolves it lazily by the catalog's owning package and teardown removes it.
const configurationOwner = getConnectorDescriptorBySlug("google-oauth-connector");
if (configurationOwner?.connectionConfigurationOnly) {
  registerCapabilityProvider("connection-configuration-presence", {
    packageName: configurationOwner.packageId,
    impl: { readPresence: readGoogleOAuthConfigurationPresenceForPreflight },
  });
}

// The sign-in client core's auth module reads through the `sign-in-client`
// capability. The connector has no server entry yet, so the host registers the
// client until the connector does (cinatra#4526). It is registered under the
// host's own name: archiving or updating the connector must not take the
// sign-in away before the connector supplies it. The stored redirect address is
// the connection service's, not the sign-in's, so it is not passed on.
registerCapabilityProvider(SIGN_IN_CLIENT_CAPABILITY, {
  packageName: "@cinatra-ai/host",
  impl: {
    signInId: "google",
    readClient: async () => {
      const { clientId, clientSecret } = await getGoogleOAuthSettings();
      return clientId && clientSecret ? { clientId, clientSecret } : null;
    },
  } satisfies SignInClientProvider,
});

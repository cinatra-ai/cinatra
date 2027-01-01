import "server-only";

import { setGoogleOAuthConnectionProvider, type SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import {
  getGoogleOAuthSettings,
  getGoogleOAuthStatus,
  saveGoogleOAuthSettings,
} from "@cinatra-ai/google-oauth-connection";
import { getNangoOAuthCallbackUrl } from "@/lib/nango-system";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

// The connector serves its own setup page and registers its own setup state
// reader. It no longer needs this SDK facade.
const googleOAuthFacade = {
  getSettings: getGoogleOAuthSettings,
  getStatus: getGoogleOAuthStatus,
  getOAuthCallbackUrl: getNangoOAuthCallbackUrl,
  saveSettings: saveGoogleOAuthSettings,
};

setGoogleOAuthConnectionProvider(googleOAuthFacade);

// The connector also registers a sign-in client. Both read the same settings.
// Register under the host's name so archiving the connector cannot lock out
// someone without a password. Remove this with the host package (cinatra#4526)
// once cinatra#5319 is solved.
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

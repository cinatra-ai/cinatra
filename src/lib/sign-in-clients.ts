import "server-only";

// Sign-in methods whose OAuth client comes from a connector.
//
// An OAuth connector supplies the client of one sign-in method by registering a
// provider under the `sign-in-client` capability. Core names no connector and no
// sign-in method: it asks the registry, checks the shape, and hands the client
// to Better Auth.
//
// READ PER REQUEST, NOT AT BOOT. Better Auth builds its context before the boot
// activates the extensions, so a client a connector registers does not exist
// yet at that moment. Better Auth accepts a FUNCTION as an entry of its
// provider list and calls it on every lookup (sign-in, callback, account
// linking, token refresh). So each method Better Auth knows gets one such entry,
// and the entry asks the registry when a request needs it. Nothing is cached
// here: a changed client is used from the next request on.
//
// A FAILED READ STAYS WITH ITS OWN METHOD. The context reads no client, so a
// read that fails can neither stop the boot nor touch email sign-in or an
// existing session. The entry of the failing method answers with a provider
// whose every call refuses; the other methods are not affected.

import { APIError } from "better-auth/api";
import { socialProviders } from "better-auth/social-providers";
import type { SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { SIGN_IN_CLIENT_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

export type SignInMethodId = keyof typeof socialProviders;
type SignInClient = NonNullable<Awaited<ReturnType<SignInClientProvider["readClient"]>>>;
type SocialProviderFactory = (options: {
  clientId: string;
  clientSecret: string;
  redirectURI?: string;
}) => object;

const signInMethodIds = Object.keys(socialProviders) as SignInMethodId[];

// A capability impl is `unknown` by contract: trust it only when it has the
// members of the contract.
function isSignInClientProvider(impl: unknown): impl is SignInClientProvider {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as Partial<SignInClientProvider>;
  return typeof candidate.signInId === "string" && typeof candidate.readClient === "function";
}

const isFilled = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/** The client of one sign-in method, or null when no connector supplies a complete one. */
async function readSignInClient(id: SignInMethodId): Promise<SignInClient | null> {
  for (const { impl } of resolveCapabilityProviders(SIGN_IN_CLIENT_CAPABILITY)) {
    if (!isSignInClientProvider(impl) || impl.signInId !== id) continue;
    const client = await impl.readClient();
    if (client && isFilled(client.clientId) && isFilled(client.clientSecret)) return client;
  }
  return null;
}

/** Name the method and the error class only: the message can carry a credential. */
function logFailedRead(id: SignInMethodId, error: unknown): void {
  console.warn(
    "[sign-in] the client of the sign-in method %s could not be read: %s",
    id,
    error instanceof Error ? error.name : typeof error,
  );
}

/** The sign-in methods a person can use now, for the sign-in form. */
export async function listSignInMethods(): Promise<SignInMethodId[]> {
  const offered = await Promise.all(
    signInMethodIds.map(async (id) => {
      try {
        return (await readSignInClient(id)) !== null;
      } catch (error) {
        logFailedRead(id, error);
        return false;
      }
    }),
  );
  return signInMethodIds.filter((_, index) => offered[index]);
}

/** Stands in for a method whose client could not be read: every call refuses. */
function unavailableSignInMethod(id: SignInMethodId): object {
  const refuse = async () => {
    throw new APIError("SERVICE_UNAVAILABLE", {
      code: "SIGN_IN_METHOD_UNAVAILABLE",
      message: "This sign-in method is not available right now. Try again later.",
    });
  };
  return {
    id,
    name: id,
    createAuthorizationURL: refuse,
    validateAuthorizationCode: refuse,
    refreshAccessToken: refuse,
    getUserInfo: refuse,
    verifyIdToken: refuse,
  };
}

async function resolveSocialProvider(id: SignInMethodId): Promise<object> {
  try {
    const client = await readSignInClient(id);
    // No client: an entry without an id, which no lookup matches.
    if (!client) return {};
    return (socialProviders[id] as SocialProviderFactory)({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      ...(client.redirectUri ? { redirectURI: client.redirectUri } : {}),
    });
  } catch (error) {
    logFailedRead(id, error);
    return unavailableSignInMethod(id);
  }
}

/** The Better Auth plugin that looks up the connector-supplied sign-in methods per request. */
export function connectorSignInMethods() {
  return {
    id: "connector-sign-in-methods" as const,
    init() {
      return {
        context: {
          // Better Auth types this list as finished providers, but its lookup
          // (`getAwaitableValue`) also calls a function entry and awaits it.
          // sign-in-clients.test.ts drives the real library through it.
          socialProviders: signInMethodIds.map((id) => () => resolveSocialProvider(id)) as never,
        },
      };
    },
  };
}

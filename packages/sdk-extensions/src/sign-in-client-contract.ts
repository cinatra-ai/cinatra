// Sign-in-client capability contract (SDK ABI 2.13.0, cinatra#5329 S3).
//
// An OAuth connector supplies the client of one sign-in method by registering
// a provider under the capability id `sign-in-client` through
// `ctx.capabilities` (the existing `capabilities` grant). The provider returns
// a client secret, so the capability is meant for first-party providers only.
//
// This module declares the provider shape. The capability id is a host value:
// SIGN_IN_CLIENT_CAPABILITY is defined beside the other host capability ids in
// host-connector-services-contract.ts and exported only through the host-only
// `./internal` subpath (an extension inlines the string literal). The host
// reserves the id for first-party providers; it does not read the capability
// yet.

/** The provider an OAuth connector registers under the `sign-in-client` capability. */
export type SignInClientProvider = {
  signInId: string; // "google"
  readClient(): Promise<{ clientId: string; clientSecret: string; redirectUri?: string } | null>;
};

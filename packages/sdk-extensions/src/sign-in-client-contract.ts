// Sign-in-client capability contract (SDK ABI 2.13.0, cinatra#5329 S3).
//
// An OAuth connector supplies the client of one sign-in method by registering
// a provider under the capability id `sign-in-client` through
// `ctx.capabilities` (the existing `capabilities` grant). The provider returns
// a client secret, so the capability is meant for first-party providers only.
//
// TYPES ONLY: this module declares the provider shape. A host of this ABI
// does not read the capability yet.

/** The provider an OAuth connector registers under the `sign-in-client` capability. */
export type SignInClientProvider = {
  signInId: string; // "google"
  readClient(): Promise<{ clientId: string; clientSecret: string; redirectUri?: string } | null>;
};

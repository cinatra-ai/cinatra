// Connector-readiness capability contract (SDK ABI 2.13.0, cinatra#5329 S1).
//
// A connector states whether it is connected for a user by registering a
// provider under the capability id `connector-readiness` through
// `ctx.capabilities` (the existing `capabilities` grant). Core resolves the
// provider and checks its shape before it trusts it.
//
// TYPES ONLY: this module declares the provider shape. A host of this ABI
// does not read the capability yet; a connector without a provider reads
// "not connected", as before.

/** The provider a connector registers under the `connector-readiness` capability. */
export type ConnectorReadinessProvider = {
  read(ctx: { userId: string | null }): Promise<{ connected: boolean; connectedLabel?: string }>;
};

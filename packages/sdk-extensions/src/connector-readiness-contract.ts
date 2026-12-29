// Connector-readiness capability contract (SDK ABI 2.13.0, cinatra#5329 S1).
//
// A connector states whether it is connected for a user by registering a
// provider under the capability id `connector-readiness` through
// `ctx.capabilities` (the existing `capabilities` grant). Core resolves the
// provider and checks its shape before it trusts it.
//
// TYPES ONLY: this module declares the provider shape. The card on the
// Connectors page reads the provider of a connector whose only installation is
// the copy in the image, as long as this process did not try to load another
// installation of it and took nothing of it down. In every other case, and
// without a provider, core shows its built-in answer.

/** The provider a connector registers under the `connector-readiness` capability. */
export type ConnectorReadinessProvider = {
  read(ctx: { userId: string | null }): Promise<{ connected: boolean; connectedLabel?: string }>;
};

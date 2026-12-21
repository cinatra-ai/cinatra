// Connection-service-setup capability contract (SDK ABI 2.13.0, cinatra#5329 S2).
//
// The connection provider describes the setup step of the connection service
// (whether it is connected, a description, the form fields) and saves the
// submitted form, by registering a provider under the capability id
// `connection-service-setup` through `ctx.capabilities` (the existing
// `capabilities` grant). Core draws the fields; the provider owns the text.
//
// Contract:
//   - `value` is never set for a field of kind `secret`.
//   - The capability is meant for first-party providers only.
//
// TYPES ONLY: this module declares the provider shape. A host of this ABI
// does not read the capability yet.

/** The provider a connection provider registers under the `connection-service-setup` capability. */
export type ConnectionServiceSetupProvider = {
  describe(): Promise<{
    connected: boolean;
    description: string;
    fields: Array<{
      name: string; label: string; kind: "secret" | "url" | "text";
      required: boolean; value?: string; placeholder?: string; help?: string;
    }>;
  }>;
  save(formData: FormData): Promise<void>;
};

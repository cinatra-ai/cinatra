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
// This module declares the provider shape and the capability id. The id is a
// host value: it is exported only through the host-only `./internal` subpath
// (an extension inlines the string literal). The host reserves the id for
// first-party providers and draws its setup secrets step from it.

/** The capability id a connection provider registers its setup step under. */
export const CONNECTION_SERVICE_SETUP_CAPABILITY = "connection-service-setup";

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

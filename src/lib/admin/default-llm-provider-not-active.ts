/** What every road to the default provider says when the connector is not active. */
export const DEFAULT_LLM_PROVIDER_NOT_ACTIVE_MESSAGE =
  "The provider was not changed: its connector is not installed or active.";

/** The connector is not active, or stopped while the change was running. */
export class DefaultLlmProviderNotActiveError extends Error {
  constructor() {
    super(DEFAULT_LLM_PROVIDER_NOT_ACTIVE_MESSAGE);
    this.name = "DefaultLlmProviderNotActiveError";
  }
}

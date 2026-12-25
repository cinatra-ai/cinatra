import type { LlmProvider } from "@cinatra-ai/agents";

export const RUN_MODEL_WITHDRAWN = "RUN_MODEL_WITHDRAWN";

/** The model a run keeps for a provider (packages/agents/src/run-model-store.ts). */
export type RunModel = { provider: LlmProvider; model: string };

/**
 * The answer for a call that failed because the provider no longer offers the model its run keeps (cinatra#6978), or
 * null for every other failure. The run is not moved to another model.
 *
 * A provider answers an unknown model with HTTP 404 and names the model; a 404 that does not name it is about something
 * else, such as a file.
 */
export function runModelWithdrawnBody(error: unknown, kept: RunModel | null) {
  if (!kept || !(error instanceof Error)) return null;
  if ((error as Error & { status?: unknown }).status !== 404 || !error.message.includes(kept.model)) return null;
  return {
    error: "run_model_withdrawn",
    code: RUN_MODEL_WITHDRAWN,
    provider: kept.provider,
    model: kept.model,
    message:
      `This run started with the model "${kept.model}", which the provider "${kept.provider}" no longer offers to ` +
      `this connection. A run keeps the model it started with. Start a new run to use the current model.`,
  };
}

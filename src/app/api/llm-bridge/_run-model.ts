import { keepForRun, readRunModels } from "@cinatra-ai/agents/run-model-store";
import type { LlmProvider, OasCinatraLlm } from "@cinatra-ai/agents";
import { resolveCinatraLlmDispatch, type CinatraLlmDispatchOutcome } from "./_llm-dispatch";

export const RUN_MODEL_WITHDRAWN = "RUN_MODEL_WITHDRAWN";

/** The provider and model a run keeps for a call. */
export type RunModel = { provider: LlmProvider; model: string };

/**
 * The dispatch of a call that names no model, with the provider and model its run keeps (cinatra#6978). The text road
 * and the media road both take their model from here.
 *
 * What a call asks for, a provider or the instance's default and a capability, is resolved once per run. From then on
 * the run asks for exactly that provider, and also for every provider it already uses: when it is not connected, the
 * answer is an error and never another provider. A provider has one model per run.
 *
 * `kept` is null when there is nothing to keep: the dispatch is an error, or no real provider answers.
 */
export async function dispatchForRun(
  runId: string,
  cinatraLlm: OasCinatraLlm,
  ports: {
    /** The provider's default model right now, or null when it is not connected. */
    defaultModelOf: (provider: LlmProvider) => Promise<string | null>;
    /** The provider the instance's default resolves to, or null. */
    instanceDefault: () => Promise<LlmProvider | null>;
  },
): Promise<{ dispatch: CinatraLlmDispatchOutcome; kept: RunModel | null }> {
  const { defaultModelOf, instanceDefault } = ports;
  const named = cinatraLlm?.preferredProvider;
  const request = `${named ?? ""}/${cinatraLlm?.capabilityRequired ?? ""}`;

  const before = await readRunModels(runId);
  let provider = (before.providers[request] ?? (named && before.models[named] ? named : undefined)) as
    | LlmProvider
    | undefined;
  if (!provider) {
    const dispatch = await resolveCinatraLlmDispatch(
      cinatraLlm,
      async (candidate) => (await defaultModelOf(candidate)) !== null,
    );
    if (dispatch.kind === "error") return { dispatch, kept: null };
    const first = dispatch.kind === "dispatch" ? dispatch.effectiveProvider : await instanceDefault();
    if (!first) return { dispatch, kept: null };
    provider = (await keepForRun(runId, { providers: { [request]: first } })).providers[request] as LlmProvider;
  }

  const current = await defaultModelOf(provider);
  if (current === null) {
    const body = {
      error: `This run started with the LLM provider "${provider}", which is not available`,
      code: "NO_LLM_PROVIDER",
      provider,
    };
    return { dispatch: { kind: "error", status: 503, body }, kept: null };
  }
  // The same decision as for the first call, with the kept provider as the only one there is.
  const dispatch = await resolveCinatraLlmDispatch(cinatraLlm, async (candidate) => candidate === provider);
  if (dispatch.kind === "error") return { dispatch, kept: null };
  const model =
    before.models[provider] ?? (await keepForRun(runId, { models: { [provider]: current } })).models[provider]!;
  return { dispatch, kept: { provider, model } };
}

/**
 * The answer for a call that failed because the provider no longer offers the model its run keeps (cinatra#6978), or
 * null for every other failure. The run is not moved to another model: it ends with this sentence.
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

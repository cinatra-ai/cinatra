import { keepForRun, readRunModels } from "@cinatra-ai/agents/run-model-store";
import type { LlmProvider, OasCinatraLlm } from "@cinatra-ai/agents";
import type { ResolvedLlmRuntime } from "@cinatra-ai/llm";
import type { CinatraLlmDispatchOutcome } from "./_llm-dispatch";

export const RUN_MODEL_WITHDRAWN = "RUN_MODEL_WITHDRAWN";

/** The provider and model a run keeps for a call. */
export type RunModel = { provider: LlmProvider; model: string };

/** Another call of the run has decided the same request for another provider since this one was resolved. */
export const DECIDED_BY_ANOTHER_CALL = "decided-by-another-call";

type CallModel = {
  kind: "resolved";
  dispatch: Exclude<CinatraLlmDispatchOutcome, { kind: "error" }>;
  /** What the call runs on; null when no provider answers it. */
  runtime: ResolvedLlmRuntime | null;
  /**
   * Makes the choice the run's own and answers what the run keeps, or null for a call that keeps nothing. To be called
   * directly before the provider is, when nothing can refuse the call any more.
   */
  keep: () => Promise<RunModel | null | typeof DECIDED_BY_ANOTHER_CALL>;
};

/**
 * The one place that decides the provider and model of a call, on the text road and on the media road (cinatra#6978).
 *
 * What a call of a run asks for, a provider or the instance's default and a capability, is resolved once per run. From
 * then on the run asks for exactly that provider, and also for every provider it already uses: when it is not connected,
 * the answer is an error and never another provider. A provider has one model per run.
 */
export async function resolveCallModel(input: {
  /** The run whose choices count for this call; null for a call without a run or with a model of its own. */
  runId: string | null;
  cinatraLlm: OasCinatraLlm;
  /** The dispatch of the call's `cinatra_llm`, given which providers there are. */
  dispatchWith: (isAvailable: (provider: LlmProvider) => Promise<boolean>) => Promise<CinatraLlmDispatchOutcome>;
  /** The provider's adapter, or null when it is not connected. */
  adapterOf: (provider: LlmProvider) => Promise<{ readonly defaultModel: string } | null>;
  instanceDefault: () => Promise<ResolvedLlmRuntime | null>;
}): Promise<CallModel | Extract<CinatraLlmDispatchOutcome, { kind: "error" }>> {
  const { runId, cinatraLlm, dispatchWith, adapterOf, instanceDefault } = input;
  const named = cinatraLlm?.preferredProvider;
  const request = `${named ?? ""}/${cinatraLlm?.capabilityRequired ?? ""}`;

  const before = runId === null ? { providers: {}, models: {} } : await readRunModels(runId);
  const decided = (before.providers[request] ?? (named && before.models[named] ? named : undefined)) as
    | LlmProvider
    | undefined;
  if (decided && !(await adapterOf(decided))) {
    const body = {
      error: `This run started with the LLM provider "${decided}", which is not available`,
      code: "NO_LLM_PROVIDER",
      provider: decided,
    };
    return { kind: "error", status: 503, body };
  }

  // A decided request takes the same way as at its first call, with its provider as the only one there is.
  const dispatch = await dispatchWith(async (candidate) =>
    decided ? candidate === decided : (await adapterOf(candidate)) !== null,
  );
  if (dispatch.kind === "error") return dispatch;
  const provider = dispatch.kind === "dispatch" ? dispatch.effectiveProvider : decided;
  const runtime = provider ? { provider, model: (await adapterOf(provider))!.defaultModel } : await instanceDefault();

  const keep = async () => {
    // The scripted test runtime is no provider.
    if (runId === null || runtime === null || runtime.provider === "scripted") return null;
    const kept = await keepForRun(runId, request, runtime);
    return kept.provider === runtime.provider ? { provider: runtime.provider, model: kept.model } : DECIDED_BY_ANOTHER_CALL;
  };
  return { kind: "resolved", dispatch, runtime, keep };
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

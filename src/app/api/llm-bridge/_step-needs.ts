// cinatra#6978: what a step needs is read from the tools it carries, so an
// author does not have to declare it.
//
//   - Tools the step NAMES (`toolbox_ids`: an MCP toolbox, web search) are
//     required. The default provider is used when it can carry them, else the
//     first available one that can, else CAPABILITY_UNSATISFIABLE.
//   - Cinatra's tools that a step gets only by default (no `toolbox_ids`) never
//     move it. A provider that cannot use them gets one line in the log.
import "server-only";
import {
  LLM_PROVIDERS,
  canProviderSatisfyCapability,
  describeCapabilityRequirement,
  providerWebSearchStatement,
  type LlmProvider,
  type OasCinatraLlm,
} from "@cinatra-ai/agents";
import { resolveConfiguredLlmRuntime } from "@cinatra-ai/llm";
import {
  resolveCinatraLlmDispatch,
  type AdapterAvailabilityProbe,
  type CinatraLlmDispatchOutcome,
} from "./_llm-dispatch";

const WEB_SEARCH = "web_search";

export type StepNeedsInput = {
  cinatraLlm: OasCinatraLlm;
  /** `toolbox_ids` exactly as the step sent them; undefined = it named none. */
  toolboxIds: readonly string[] | undefined;
  hasMedia: boolean;
  runId: string | undefined;
};

async function instanceDefaultProvider(): Promise<LlmProvider | null> {
  const runtime = await resolveConfiguredLlmRuntime().catch(() => null);
  const provider = runtime?.provider;
  return !provider || provider === "scripted" ? null : provider;
}

export async function resolveStepDispatch(
  step: StepNeedsInput,
  isAdapterAvailable: AdapterAvailabilityProbe,
): Promise<CinatraLlmDispatchOutcome> {
  const dispatch = await resolveCinatraLlmDispatch(step.cinatraLlm, isAdapterAvailable, instanceDefaultProvider);
  if (dispatch.kind === "error") return dispatch;

  const declared = step.cinatraLlm?.capabilityRequired;
  // A media step takes the media branch, which carries no tools.
  if (declared === "media_input" && step.hasMedia) return dispatch;

  const named = step.toolboxIds;
  const needsMcp = named?.some((id) => id !== WEB_SEARCH) ?? false;
  const needsSearch = named?.includes(WEB_SEARCH) ?? false;
  if (named !== undefined && !needsMcp && !needsSearch) return dispatch;

  const current = dispatch.kind === "dispatch" ? dispatch.effectiveProvider : await instanceDefaultProvider();
  // No provider at all: the route's own NO_LLM_PROVIDER answer stands.
  if (current === null) return dispatch;

  if (named === undefined) {
    if (!canProviderSatisfyCapability(current, "native_mcp")) {
      console.warn(
        "[llm-bridge] run %s: this step ran without Cinatra's tools because its model's provider (%s) cannot use them",
        step.runId ?? "unknown",
        current,
      );
    }
    return dispatch;
  }

  const carries = (provider: LlmProvider): boolean =>
    (!needsMcp || canProviderSatisfyCapability(provider, "native_mcp")) &&
    (!needsSearch || providerWebSearchStatement(provider) !== false);
  if (carries(current)) return dispatch;

  const prefers = dispatch.kind === "dispatch" && step.cinatraLlm?.preferredProvider === current;
  if (!prefers) {
    // A provider that states web search goes before one that states nothing.
    const rank = (p: LlmProvider) => (needsSearch && providerWebSearchStatement(p) !== true ? 1 : 0);
    const candidates = LLM_PROVIDERS.filter(
      (p) => p !== current && carries(p) && (!declared || canProviderSatisfyCapability(p, declared)),
    ).sort((a, b) => rank(a) - rank(b));
    for (const candidate of candidates) {
      if (!(await isAdapterAvailable(candidate))) continue;
      return {
        kind: "dispatch",
        effectiveProvider: candidate,
        preferredModel: undefined,
        requestedProvider: dispatch.requestedProvider,
        softFellBack: false,
      };
    }
  }

  const capability =
    needsMcp && !canProviderSatisfyCapability(current, "native_mcp") ? "native_mcp" : WEB_SEARCH;
  return {
    kind: "error",
    status: 503,
    body: {
      error: "capability_unsatisfiable",
      code: "CAPABILITY_UNSATISFIABLE",
      capability,
      effectiveProvider: current,
      requestedProvider: dispatch.requestedProvider,
      message:
        capability === "native_mcp"
          ? describeCapabilityRequirement(capability, { incompatibleProvider: current })
          : `This step uses web search, which the LLM provider "${current}" does not offer. ` +
            `Connect a provider that offers web search.`,
    },
  };
}

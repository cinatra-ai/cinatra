// cinatra#6978: what a step needs is read from what it declares and from the
// tools it carries, so an author does not have to declare it. The provider of a
// step is decided ONCE, here: the needs, one reading of the instance's default,
// at most one look at each other provider, and one answer — the provider the
// step runs on, or one named refusal. The route runs that answer and chooses
// no provider again.
//
//   - An MCP toolbox the step NAMES (`toolbox_ids`) needs a provider with
//     native MCP. The default provider is used when it has it, else the first
//     available one that has, else CAPABILITY_UNSATISFIABLE. Only the provider
//     is checked here: what a toolbox resolves to is read at the model call.
//   - A media step is answered without tools, so one that names tools is refused.
//   - Cinatra's tools that a step gets only by default (no `toolbox_ids`) never
//     move it. A provider that cannot use them gets one line in the log.
import "server-only";
import {
  canProviderSatisfyCapability,
  type LlmCapability,
  type LlmProvider,
  type OasCinatraLlm,
} from "@cinatra-ai/agents";
import { resolveConfiguredLlmRuntime, resolveImplicitGlobalProviderOrder } from "@cinatra-ai/llm";
import {
  resolveCinatraLlmDispatch,
  type CinatraLlmDispatchOutcome,
  type StepNeeds,
} from "./_llm-dispatch";

// A built-in provider tool that shares the `toolbox_ids` list; no MCP toolbox.
const WEB_SEARCH = "web_search";

type Runtime = NonNullable<Awaited<ReturnType<typeof resolveConfiguredLlmRuntime>>>;
type Refusal = Extract<CinatraLlmDispatchOutcome, { kind: "error" }>;

export type StepNeedsInput = {
  cinatraLlm: OasCinatraLlm;
  /** `toolbox_ids` exactly as the step sent them; undefined = it named none. */
  toolboxIds: readonly string[] | undefined;
  hasMedia: boolean;
  runId: string | undefined;
};

export type StepDecision =
  | { refused: Refusal }
  | {
      refused: null;
      needs: StepNeeds;
      dispatch: Exclude<CinatraLlmDispatchOutcome, Refusal>;
      /** The runtime the step runs on; the provider was checked against the needs. */
      runtime: Runtime;
    };

export function readStepNeeds(cinatraLlm: OasCinatraLlm, toolboxIds: readonly string[] | undefined): StepNeeds {
  const declared = cinatraLlm?.capabilityRequired;
  const namesMcp = toolboxIds?.some((id) => id !== WEB_SEARCH) ?? false;
  const capabilities: LlmCapability[] = declared ? [declared] : [];
  if (namesMcp && declared !== "native_mcp") capabilities.push("native_mcp");
  return {
    declared,
    capabilities,
    // The one requirement an adapter fails closed on is native MCP, so a named
    // toolbox is told to it whatever else the step declares.
    adapterRequirement: namesMcp ? "native_mcp" : declared,
  };
}

/** The route's look at one provider: its adapter, or null when it is not connected. */
export type AdapterReader = (provider: LlmProvider) => Promise<{ defaultModel: string } | null>;

export async function resolveStepDispatch(step: StepNeedsInput, readAdapter: AdapterReader): Promise<StepDecision> {
  const needs = readStepNeeds(step.cinatraLlm, step.toolboxIds);
  // The media road hands the model the file and its instructions, and no tools.
  const sendsMedia = needs.declared === "media_input" && step.hasMedia;
  if (sendsMedia && step.toolboxIds !== undefined && step.toolboxIds.length > 0) {
    return {
      refused: {
        kind: "error",
        status: 400,
        body: {
          error: "media_step_carries_no_tools",
          code: "MEDIA-STEP-CARRIES-NO-TOOLS",
          message:
            "This step sends media and names tools (toolbox_ids). A media step is answered without tools. " +
            "Remove the tools from this step, or do the tool work in a separate step.",
        },
      },
    };
  }

  // PURPOSE POLICY: exact-default (llm-purpose-policy.ts, purpose
  // "llm-bridge-passthrough"): a step that needs nothing more runs on "the
  // instance's provider", bound to the STORED provider exactly (S6,
  // cinatra#2093). This is the one reading of it for the call.
  const read: Runtime | null = await resolveConfiguredLlmRuntime().catch((e: unknown) => {
    console.error("[llm-bridge] resolveConfiguredLlmRuntime threw:", e);
    return null;
  });
  const adapters = new Map<LlmProvider, ReturnType<AdapterReader>>();
  const adapterOf = (provider: LlmProvider) => {
    const known = adapters.get(provider) ?? readAdapter(provider);
    adapters.set(provider, known);
    return known;
  };

  const dispatch = await resolveCinatraLlmDispatch(
    step.cinatraLlm,
    async (provider) => (await adapterOf(provider)) !== null,
    { needs, defaultRuntime: async () => read },
  );
  if (dispatch.kind === "error") return { refused: dispatch };

  // A chosen provider runs whether or not the instance's default resolves.
  const runtime: Runtime | null =
    dispatch.kind === "passthrough" || read?.provider === dispatch.effectiveProvider
      ? read
      : { provider: dispatch.effectiveProvider, model: (await adapterOf(dispatch.effectiveProvider))!.defaultModel };
  if (!runtime) {
    // NAME the unavailable default instead of an undifferentiated "No LLM
    // provider configured", which read like "this instance was never set up".
    const { storedProvider, policy } = resolveImplicitGlobalProviderOrder();
    return {
      refused: {
        kind: "error",
        status: 503,
        body: {
          error:
            policy === "exact"
              ? `The configured default LLM provider "${storedProvider}" is not available`
              : `No LLM provider is available (configured default "${storedProvider}", ordered failover found no alternative)`,
          code: "NO_LLM_PROVIDER",
          provider: storedProvider,
          failoverPolicy: policy,
        },
      },
    };
  }

  const runsOn = runtime.provider === "scripted" ? undefined : runtime.provider;
  if (step.toolboxIds === undefined && !sendsMedia && runsOn && !canProviderSatisfyCapability(runsOn, "native_mcp")) {
    console.warn(
      "[llm-bridge] run %s: this step ran without Cinatra's tools because its model's provider (%s) cannot use them",
      step.runId ?? "unknown",
      runsOn,
    );
  }
  return { refused: null, needs, dispatch, runtime };
}

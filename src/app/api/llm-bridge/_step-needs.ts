// cinatra#6978: what a step needs is read from what it declares and from the
// tools it carries, so an author does not have to declare it. It is worked out
// ONCE (`readStepNeeds`) and every road reads that one value: provider choice,
// failover, the media road and the requirement the adapter is told.
//
//   - Tools the step NAMES (`toolbox_ids`: an MCP toolbox, web search) are
//     required. The default provider is used when it can carry them, else the
//     first available one that can, else CAPABILITY_UNSATISFIABLE.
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
import { resolveConfiguredLlmRuntime } from "@cinatra-ai/llm";
import {
  resolveCinatraLlmDispatch,
  type AdapterAvailabilityProbe,
  type CinatraLlmDispatchOutcome,
  type StepNeeds,
} from "./_llm-dispatch";

const WEB_SEARCH = "web_search";

export type StepNeedsInput = {
  cinatraLlm: OasCinatraLlm;
  /** `toolbox_ids` exactly as the step sent them; undefined = it named none. */
  toolboxIds: readonly string[] | undefined;
  hasMedia: boolean;
  runId: string | undefined;
};

export function readStepNeeds(cinatraLlm: OasCinatraLlm, toolboxIds: readonly string[] | undefined): StepNeeds {
  const declared = cinatraLlm?.capabilityRequired;
  const namesMcp = toolboxIds?.some((id) => id !== WEB_SEARCH) ?? false;
  const capabilities: LlmCapability[] = declared ? [declared] : [];
  if (namesMcp && declared !== "native_mcp") capabilities.push("native_mcp");
  return {
    declared,
    capabilities,
    webSearch: toolboxIds?.includes(WEB_SEARCH) ?? false,
    // The one requirement an adapter fails closed on is native MCP, so a named
    // toolbox is told to it whatever else the step declares.
    adapterRequirement: namesMcp ? "native_mcp" : declared,
  };
}

async function instanceDefaultProvider(): Promise<LlmProvider | null> {
  const runtime = await resolveConfiguredLlmRuntime().catch(() => null);
  const provider = runtime?.provider;
  return !provider || provider === "scripted" ? null : provider;
}

export async function resolveStepDispatch(
  step: StepNeedsInput,
  isAdapterAvailable: AdapterAvailabilityProbe,
): Promise<{ needs: StepNeeds; dispatch: CinatraLlmDispatchOutcome }> {
  const needs = readStepNeeds(step.cinatraLlm, step.toolboxIds);
  // The media road hands the model the file and its instructions, and no tools.
  const sendsMedia = needs.declared === "media_input" && step.hasMedia;
  if (sendsMedia && step.toolboxIds !== undefined && step.toolboxIds.length > 0) {
    return {
      needs,
      dispatch: {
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

  const dispatch = await resolveCinatraLlmDispatch(step.cinatraLlm, isAdapterAvailable, {
    needs,
    defaultProvider: instanceDefaultProvider,
  });
  if (dispatch.kind === "error" || sendsMedia || step.toolboxIds !== undefined) return { needs, dispatch };

  const current = dispatch.kind === "dispatch" ? dispatch.effectiveProvider : await instanceDefaultProvider();
  if (current !== null && !canProviderSatisfyCapability(current, "native_mcp")) {
    console.warn(
      "[llm-bridge] run %s: this step ran without Cinatra's tools because its model's provider (%s) cannot use them",
      step.runId ?? "unknown",
      current,
    );
  }
  return { needs, dispatch };
}

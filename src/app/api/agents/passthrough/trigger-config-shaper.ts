// trigger-agent.persist passes `runId` + `userResponse` (JSON string).
export function shapeTriggerConfig(raw: Record<string, unknown>, agentRunId: string) {
  // Run ID fallback chain. The trigger-agent OAS wires the persist
  // node's `input.runId` from `cinatra_run_id`. The orphaned
  // `start.parentRunId` input + its DFE are not valid sources because
  // they break the WayFlow ApiNode mount. The dispatcher
  // (execution.ts RUN-INJECT) injects `cinatra_run_id`, so `input.runId`
  // arrives populated. The body's sibling `agent_run_id` is ALSO
  // injected (= the run's own id); keep it as a defensive fallback so a
  // future re-introduction of an un-injected source can't regress
  // trigger_config_set's Zod `runId: z.string().min(1)` to `too_small`.
  const rawRunId = typeof raw.runId === "string" ? raw.runId.trim() : "";
  const runId = rawRunId.length > 0 ? rawRunId : agentRunId.trim();
  const userResponse = typeof raw.userResponse === "string" ? raw.userResponse : "";
  let parsed: Record<string, unknown> = {};
  if (userResponse) {
    try {
      parsed = JSON.parse(userResponse) as Record<string, unknown>;
    } catch {
      // fall through — handler will reject with a schema error
    }
  }
  if (parsed?.selection !== undefined) delete parsed.cronExpression;
  // The LLM-based persist node defaulted enabled=true; preserve that.
  return { runId, enabled: true, ...parsed };
}

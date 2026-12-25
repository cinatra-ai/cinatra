// The run-model store of the root suite, which has no database (cinatra#6978): the first choice stays, as in
// packages/agents/src/run-model-store.ts, whose own test runs on a real one.
type RunModels = { providers: Record<string, string>; models: Record<string, string> };

const rows = new Map<string, RunModels>();
const rowOf = (runId: string): RunModels => structuredClone(rows.get(runId) ?? { providers: {}, models: {} });

export async function readRunModels(runId: string): Promise<RunModels> {
  return rowOf(runId);
}

export async function keepForRun(runId: string, request: string, choice: { provider: string; model: string }) {
  const row = rowOf(runId);
  const provider = (row.providers[request] ??= choice.provider);
  if (provider === choice.provider) row.models[provider] ??= choice.model;
  rows.set(runId, row);
  return { provider, model: row.models[provider]! };
}

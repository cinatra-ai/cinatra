// The run-model store of the root suite, which has no database (cinatra#6978): the first value under a key stays, as in
// packages/agents/src/run-model-store.ts. Every decision is made above the store, in src/app/api/llm-bridge/_run-model.ts.
type RunModels = { providers: Record<string, string>; models: Record<string, string> };

const rows = new Map<string, RunModels>();
const rowOf = (runId: string): RunModels => structuredClone(rows.get(runId) ?? { providers: {}, models: {} });

export async function readRunModels(runId: string): Promise<RunModels> {
  return rowOf(runId);
}

export async function keepForRun(runId: string, first: Partial<RunModels>): Promise<RunModels> {
  const kept = rowOf(runId);
  rows.set(runId, { providers: { ...first.providers, ...kept.providers }, models: { ...first.models, ...kept.models } });
  return rowOf(runId);
}

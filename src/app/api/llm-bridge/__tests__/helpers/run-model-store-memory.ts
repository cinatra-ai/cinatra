// The run-model store of a bridge test without a database (cinatra#6978). It answers as the real one does
// (packages/agents/src/__tests__/run-model-store.integration.test.ts); a test clears it with `rows.clear()`.
type RunModel = { provider: string; model: string };

export const rows = new Map<string, RunModel>();
const key = (runId: string, requestedProvider: string | null) => `${runId}/${requestedProvider ?? ""}`;

export async function readRunModel(runId: string, requestedProvider: string | null): Promise<RunModel | null> {
  return rows.get(key(runId, requestedProvider)) ?? null;
}

export async function keepRunModel(runId: string, requestedProvider: string | null, current: RunModel): Promise<RunModel> {
  const kept = rows.get(key(runId, requestedProvider)) ?? { provider: current.provider, model: current.model };
  rows.set(key(runId, requestedProvider), kept);
  return kept;
}

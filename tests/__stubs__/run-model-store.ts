// The run-model store of the root suite, which has no database (cinatra#6978): the first model stays, as in
// packages/agents/src/run-model-store.ts, whose own test runs on a real one.
const rows = new Map<string, string>();

export async function readRunModel(runId: string, provider: string): Promise<string | undefined> {
  return rows.get(JSON.stringify([runId, provider]));
}

export async function keepRunModel(runId: string, provider: string, currentDefault: () => Promise<string>): Promise<string> {
  const key = JSON.stringify([runId, provider]);
  const kept = rows.get(key);
  if (kept) return kept;
  const current = await currentDefault();
  if (!rows.has(key)) rows.set(key, current);
  return rows.get(key)!;
}

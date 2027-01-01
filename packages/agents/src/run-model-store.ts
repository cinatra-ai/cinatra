import "server-only";
// cinatra#6978: the model of a run, per provider. A provider's default model is the latest one it offers, so it can change
// while a run goes on; the run keeps the one of its first call to that provider.
import { eq, sql } from "drizzle-orm";
import { db } from "./db";
import { agentRunModels } from "./schema";

/** The model run `runId` keeps for `provider`, or undefined while it keeps none. */
export async function readRunModel(runId: string, provider: string): Promise<string | undefined> {
  const [row] = await db
    .select({ models: agentRunModels.models })
    .from(agentRunModels)
    .where(eq(agentRunModels.runId, runId));
  return row?.models[provider];
}

/**
 * The model run `runId` keeps for `provider`. When it keeps none yet, `currentDefault` becomes that model. One statement
 * adds it only where none stands and answers what stands there, so of two calls at once the first one written counts.
 */
export async function keepRunModel(
  runId: string,
  provider: string,
  currentDefault: () => Promise<string>,
): Promise<string> {
  const { models } = agentRunModels;
  const kept = await readRunModel(runId, provider);
  if (kept) return kept;
  const [row] = await db
    .insert(agentRunModels)
    .values({ runId, models: { [provider]: await currentDefault() } })
    .onConflictDoUpdate({ target: agentRunModels.runId, set: { models: sql`excluded.models || ${models}` } })
    .returning({ models });
  return row!.models[provider]!;
}

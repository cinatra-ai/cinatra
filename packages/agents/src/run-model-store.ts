import "server-only";
// cinatra#6978: the provider and model a run started with. The default model of a provider is the latest one, so it can
// change while a run goes on; a run reads its own row instead and keeps the model of its first call.
import { and, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { agentRunModels } from "./schema";

export type RunModel = { provider: string; model: string };

/** How a row names the call that asked for the instance's default provider and not for a certain one. */
const INSTANCE_DEFAULT = "";

/** What the run keeps for calls that ask for `requestedProvider` (null: the instance's default), or null before the first. */
export async function readRunModel(runId: string, requestedProvider: string | null): Promise<RunModel | null> {
  const [row] = await db
    .select({ provider: agentRunModels.provider, model: agentRunModels.model })
    .from(agentRunModels)
    .where(and(eq(agentRunModels.runId, runId), eq(agentRunModels.requestedProvider, requestedProvider ?? INSTANCE_DEFAULT)));
  return row ?? null;
}

/**
 * Keep `current` for the run unless a call has already kept one, and answer what is kept. Two calls at once: the
 * primary key lets one insert win, and both read that row back. A provider the run already uses under another request
 * keeps its model there too.
 */
export async function keepRunModel(runId: string, requestedProvider: string | null, current: RunModel): Promise<RunModel> {
  await db
    .insert(agentRunModels)
    .values({
      runId,
      requestedProvider: requestedProvider ?? INSTANCE_DEFAULT,
      provider: current.provider,
      model: sql`COALESCE((SELECT kept.model FROM ${agentRunModels} kept WHERE kept.run_id = ${runId}
        AND kept.provider = ${current.provider} ORDER BY kept.created_at LIMIT 1), ${current.model})`,
    })
    .onConflictDoNothing({ target: [agentRunModels.runId, agentRunModels.requestedProvider] });
  const kept = await readRunModel(runId, requestedProvider);
  if (!kept) throw new Error("The model of the run could not be read back.");
  return kept;
}

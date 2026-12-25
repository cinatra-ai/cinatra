import "server-only";
// cinatra#6978: what a run keeps of its first model calls. The default provider can change and a provider's default model
// is the latest one, so both can change while a run goes on; a run reads its own row instead.
import { eq, sql } from "drizzle-orm";
import { db } from "./db";
import { agentRunModels } from "./schema";

/** `providers`: the provider each request got, by request. `models`: the model of each provider the run uses, by provider. */
export type RunModels = { providers: Record<string, string>; models: Record<string, string> };

export async function readRunModels(runId: string): Promise<RunModels> {
  const [row] = await db
    .select({ providers: agentRunModels.providers, models: agentRunModels.models })
    .from(agentRunModels)
    .where(eq(agentRunModels.runId, runId));
  return row ?? { providers: {}, models: {} };
}

/**
 * Add `first` to what the run keeps and answer all of it; a value the run already keeps stays. One statement: of two calls
 * at once the second waits for the row of the first and merges into it.
 */
export async function keepForRun(runId: string, first: Partial<RunModels>): Promise<RunModels> {
  const [row] = await db
    .insert(agentRunModels)
    .values({ runId, ...first })
    .onConflictDoUpdate({
      target: agentRunModels.runId,
      set: {
        providers: sql`excluded.providers || ${agentRunModels.providers}`,
        models: sql`excluded.models || ${agentRunModels.models}`,
      },
    })
    .returning({ providers: agentRunModels.providers, models: agentRunModels.models });
  return row!;
}

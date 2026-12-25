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
 * Keep `choice` for `request` unless the run already keeps a provider for it, and the choice's model unless the run
 * already keeps one for that provider. Answers what the run keeps for the request. One statement: of two calls at once
 * the second waits for the row of the first. When the first one chose another provider, nothing of the second is kept.
 */
export async function keepForRun(
  runId: string,
  request: string,
  choice: { provider: string; model: string },
): Promise<{ provider: string; model: string }> {
  const { providers, models } = agentRunModels;
  const [row] = await db
    .insert(agentRunModels)
    .values({ runId, providers: { [request]: choice.provider }, models: { [choice.provider]: choice.model } })
    .onConflictDoUpdate({
      target: agentRunModels.runId,
      set: {
        providers: sql`excluded.providers || ${providers}`,
        models: sql`CASE WHEN COALESCE(${providers} ->> ${request}::text, ${choice.provider}::text) = ${choice.provider}::text
          THEN excluded.models || ${models} ELSE ${models} END`,
      },
    })
    .returning({ providers, models });
  const provider = row!.providers[request]!;
  return { provider, model: row!.models[provider]! };
}

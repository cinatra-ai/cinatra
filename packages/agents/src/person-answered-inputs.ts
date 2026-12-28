import { sql, type SQL } from "drizzle-orm";
import { agentRuns } from "./schema";

/**
 * The record of a person's answers for a write that gives a run the inputs `inputs` (cinatra#7458). An answer stays only
 * while the written value is the answered one, so a value that another road changes and changes back is no answer any
 * more. `answers` are the values that a person gives in this write. Every write of a run's inputs sets both columns.
 */
export const personAnswersAfter = (inputs: SQL, answers: Record<string, unknown> = {}): SQL => sql`(COALESCE((
  SELECT jsonb_object_agg(answer.key, answer.value) FROM jsonb_each(${agentRuns.personAnsweredInputs}::jsonb) AS answer
  WHERE (${inputs})::text::jsonb -> answer.key = answer.value), '{}'::jsonb) || ${JSON.stringify(answers)}::text::jsonb)::text`;

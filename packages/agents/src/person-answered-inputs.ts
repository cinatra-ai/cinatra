import { sql, type SQL } from "drizzle-orm";
import { agentRuns } from "./schema";

/**
 * The columns of a write that gives a run the inputs `inputs`: the inputs and the record of a person's answers
 * (cinatra#7458). Every write of a run's inputs takes both from here. An answer stays only while the written value is
 * the answered one, so a value that another road changes and changes back is no answer any more. `answers` are the
 * values that a person gives in this write.
 */
export const runInputsWrite = (inputs: SQL, answers: Record<string, unknown> = {}) => ({
  inputParams: inputs,
  personAnsweredInputs: sql`(COALESCE((
  SELECT jsonb_object_agg(answer.key, answer.value) FROM jsonb_each(${agentRuns.personAnsweredInputs}::jsonb) AS answer
  WHERE (${inputs})::text::jsonb -> answer.key = answer.value), '{}'::jsonb) || ${JSON.stringify(answers)}::text::jsonb)::text`,
});

// A statement of the schema setup, and the mark of the statements that every new process
// sends (cinatra#9008). A zero-import leaf, as the schema modules that use it are.

export type SchemaStatement = {
  text: string;
  values?: unknown[];
  /** Repairs or copies rows and changes no schema: sent also when the schema is up to date. */
  everyNewProcess?: true;
};

/** Marks a statement of the setup that repairs or copies rows. A process that finds the
 *  schema up to date sends these and nothing else of the list. */
export function everyNewProcess(statement: SchemaStatement): SchemaStatement {
  return { ...statement, everyNewProcess: true };
}

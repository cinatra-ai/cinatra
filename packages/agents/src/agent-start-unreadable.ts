// ---------------------------------------------------------------------------
// The third outcome of a start (./agent-start-access): who may start the agent
// could not be read. It has no imports, so every way of starting an agent can use
// it at its first read.
// ---------------------------------------------------------------------------

/** Who may start the agent could not be read: neither allowed nor refused. */
export class AgentStartAccessUnreadableError extends Error {
  readonly code = "AGENT_START_ACCESS_UNREADABLE" as const;
  constructor(options?: { cause?: unknown }) {
    super("Who may start this agent could not be read. Nothing was started. Try again.", options);
    this.name = "AgentStartAccessUnreadableError";
  }
}

/** Every fact of the decision is read through here. */
export async function readFact<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw new AgentStartAccessUnreadableError({ cause });
  }
}

export type StartAgentReading<T> = { agent: T; unreadable: null } | { agent: null; unreadable: AgentStartAccessUnreadableError };

/**
 * The agent of a start, looked up as the way of starting does it. A lookup that fails
 * is no "not found": the start answers that it can be tried again.
 */
export async function readStartAgent<T>(find: () => Promise<T>): Promise<StartAgentReading<T>> {
  try {
    return { agent: await find(), unreadable: null };
  } catch (cause) {
    return { agent: null, unreadable: new AgentStartAccessUnreadableError({ cause }) };
  }
}

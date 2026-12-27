import "server-only";

// cinatra#7756: fills the slot the agent tools read to check the context items
// chosen when a run is started, and to tell which context slots an agent has.
// The readers are loaded at the first use.

const SLOT = Symbol.for("cinatra.agents.contextStartPicks.v1");

(globalThis as unknown as Record<symbol, unknown>)[SLOT] = {
  checkStartPicks: async (input: Parameters<typeof import("@/lib/artifacts/context-start-picks").checkStartPicks>[0]) =>
    (await import("@/lib/artifacts/context-start-picks")).checkStartPicks(input),
  listAgentContextSlots: async (packageName: string) =>
    (await import("@/lib/artifacts/context-start-picks")).listAgentContextSlots(packageName),
};

import "server-only";

// cinatra#7756: fills the slot through which the agent tools check the context
// items chosen at a start and name the context slots of an agent. The readers are
// loaded at the first use.
import type { ContextStartPicksHost } from "@cinatra-ai/agents";

const host: ContextStartPicksHost = {
  checkStartPicks: async (input) => (await import("@/lib/artifacts/context-start-picks")).checkStartPicks(input),
  listAgentContextSlots: async (packageName) =>
    (await import("@/lib/artifacts/context-start-picks")).listAgentContextSlots(packageName),
};
(globalThis as unknown as Record<symbol, unknown>)[Symbol.for("cinatra.agents.contextStartPicks.v1")] = host;

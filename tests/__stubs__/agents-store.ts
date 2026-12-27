// Minimal stub for @/lib/agents-store used in
// src/app/settings/agents/__tests__/save-agent-install-path-action.test.ts.
// The real module pulls @cinatra-ai/skills → @cinatra-ai/llm which
// are not available to the vitest sandbox; the new action under test does
// not touch any of these symbols. We export the shapes that
// src/app/settings/agents/actions.ts imports so its module load succeeds.

export async function getAssignedSkillIdsForAgent(): Promise<string[]> { return []; }
export async function matchAgentsToSkills(): Promise<void> {}
export async function readAgentSkillExclusions(): Promise<{
  exclusions: Array<{ id: string; agentId: string; skillId: string; reason?: string }>;
}> {
  return { exclusions: [] };
}
export async function readAgentSkillMatches(): Promise<{
  matches: Array<{
    id: string;
    agentId: string;
    skillId: string;
    score: number;
    rationale?: string;
  }>;
  matchedAt?: string;
}> {
  return { matches: [] };
}
export async function saveAgentSkillExclusions(
  _exclusions: Array<{ id: string; agentId: string; skillId: string; reason?: string }>,
): Promise<void> {}
export async function saveAgentSkillMatches(
  _matches: Array<{
    id: string;
    agentId: string;
    skillId: string;
    score: number;
    rationale?: string;
  }>,
): Promise<void> {}
export async function syncInstalledAgentsToDatabase(): Promise<void> {}
// The canonical installed-agents reader is part of the `@/lib/agents-store`
// surface; the stub mirrors it so module loads stay safe in the vitest sandbox
// (tests that exercise a consumer vi.mock this module with their own factory).
export async function readAgentsForSkillMatching(): Promise<
  Array<{
    id: string;
    identifier: string;
    packageId: string;
    packageName: string;
    packageSlug: string;
    humanReadableName: string;
    description: string;
    keywords: string[];
  }>
> {
  return [];
}

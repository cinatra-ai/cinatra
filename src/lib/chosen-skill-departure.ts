import "server-only";

// A run's recorded skill choice is checked against the strict list of what the
// run may use. A chosen skill that list lacks leaves the choice only on a fact
// that was read; no filter on the way has to report anything. The first row
// that applies decides:
//
// | read about the chosen skill                                                 |        |
// |-----------------------------------------------------------------------------|--------|
// | no catalog row, or a read that fails                                        | stops  |
// | assigned in the run's scope and role, even when it cannot be delivered      | stops  |
// | given by its level or the system list, or matched and visible to the person | stops  |
// | the last evaluation ended in an error                                       | stops  |
// | a manual exclusion stands                                                   | leaves |
// | the last evaluation answered that it does not match                         | leaves |
// | matched, but not visible to the run's person                                | leaves |
// | not assigned in the run's scope or role, never evaluated, agent installed   | leaves |
// | anything else                                                               | stops  |

import { resolveAssignmentScopeChain, resolveEffectiveAssignedSkills } from "@cinatra-ai/agents/effective-assigned-skills";
import {
  filterMatchRowsByVisibility,
  isRuntimeDeliverableLifecycleState,
  readSkillsCatalogSnapshot,
  skillMatchesStore,
} from "@cinatra-ai/skills";
import { revalidateAgainstCatalogSnapshot, type AssignedSkillDeliveryScope } from "@/lib/agent-assigned-skills-injection";
import { readAssignedSkillsForAgentPackage } from "@/lib/agent-assigned-skills-store";
import { resolveAssignedSkillsActorForRun, type VerifiedRunForAssignedSkills } from "@/lib/agent-run-actor-resolve";
import {
  customRowsFilter,
  readAgentsForSkillMatching,
  visibilityActorOf,
  visibilitySkillMeta,
  type AssignedSkillsActorContext,
  type ResolverCatalog,
} from "@/lib/agents-store";
import { readCustomSkillAssignmentsForAgent, readSkillLifecycleStates, readSystemGlobalSkillIdsForAgent } from "@/lib/database";
import { readRunSkillChoice } from "@/lib/run-selected-skill-revisions";

const UNCONFIRMED = "could not be confirmed";

async function departure(
  skillId: string,
  agentId: string,
  actor: AssignedSkillsActorContext | undefined,
  runScope: AssignedSkillDeliveryScope,
): Promise<{ leaves: boolean; why: string }> {
  const stops = (why = UNCONFIRMED) => ({ leaves: false, why });
  const leaves = (why: string) => ({ leaves: true, why });
  const catalog = (await readSkillsCatalogSnapshot()) as ResolverCatalog;
  const skill = catalog.skills.find((s) => s.id === skillId);
  if (!skill) return stops();
  const agents = await readAgentsForSkillMatching({ throwOnError: true, failOnUnreadable: true });
  const agent = agents.find((a) => a.packageId === agentId);
  const row = (await skillMatchesStore.readSkillMatchesByAgent(agentId)).find((m) => m.skillId === skillId);

  const own = (await readAssignedSkillsForAgentPackage(agentId)).filter((r) => r.skillId === skillId);
  const inScope = resolveEffectiveAssignedSkills(own, {
    snapshot: runScope.snapshot,
    durableOrgId: runScope.durableOrgId ?? null,
    cap: Number.POSITIVE_INFINITY,
  }).picks.length > 0;
  const verdict = inScope ? (await revalidateAgainstCatalogSnapshot([skillId], true)).get(skillId) : undefined;
  const refused = !inScope || verdict?.assignable === true ? undefined : (verdict?.reason ?? "no-verdict");
  // The older table is asked under the full name and under a short name no other agent has.
  const names = agent && agents.filter((a) => a.id === agent.id).length === 1 ? [agentId, agent.id] : [agentId];
  const filter = customRowsFilter(resolveAssignmentScopeChain(runScope).snapshot);
  const custom = !!actor && names.some((name) => readCustomSkillAssignmentsForAgent(name, filter).some((r) => r.skillId === skillId));
  const assigned = custom || (inScope && refused !== "not-injectable");

  const visible =
    row?.status === "ok" &&
    row.matched &&
    filterMatchRowsByVisibility(
      [row],
      new Map([[skillId, visibilitySkillMeta(skill, catalog.skillPackages)]]),
      visibilityActorOf(actor),
    ).length > 0;
  const byLevel = (skill.level === "agent" && skill.agentId === agentId) || (skill.level === "system" && !skill.ownerUserId);
  const listed = !!actor && (await readSystemGlobalSkillIdsForAgent(agentId)).includes(skillId);
  if (assigned || visible || byLevel || listed) {
    const lifecycle = readSkillLifecycleStates([skillId]);
    if (!lifecycle.ok) return stops();
    if (assigned && refused) return stops(refused);
    const state = lifecycle.states.has(skillId) ? lifecycle.states.get(skillId) : undefined;
    if (!isRuntimeDeliverableLifecycleState(state)) return stops(`lifecycle-state-${state ?? "missing"}`);
    return stops(agent ? UNCONFIRMED : "agent-unresolved");
  }
  if (row && row.status !== "ok") return stops();
  if (row?.source === "manual" && !row.matched) return leaves("a manual exclusion stands");
  if (row && !row.matched) return leaves("the last evaluation says it does not match");
  if (row) return leaves("it is not visible to the run's person");
  if (agent) return leaves("it is not assigned in the run's scope or role, and was never evaluated");
  return stops("agent-unresolved");
}

/** The strict list of a recorded choice, with each chosen skill that may not leave it. */
export async function keepChosenSkills(
  ids: readonly string[],
  run: VerifiedRunForAssignedSkills,
  agentId: string,
  onStopped?: (skillId: string, reason: string) => void,
): Promise<string[]> {
  const kept = [...ids];
  const choice = run ? readRunSkillChoice(run.id) : null;
  const dropped = choice?.kind === "selected" ? choice.selections.filter(({ skillId }) => !ids.includes(skillId)) : [];
  if (!run || dropped.length === 0) return kept;
  const actor = await resolveAssignedSkillsActorForRun(run, { failOnReadError: true });
  const scope = { snapshot: run.assignmentScopeSnapshot ?? undefined, durableOrgId: run.orgId ?? null };
  for (const { skillId } of dropped) {
    const { leaves, why } = await departure(skillId, agentId, actor, scope).catch((err) => {
      console.warn(`[skill-injection] run ${run.id}: chosen skill ${skillId} could not be looked up`, err);
      return { leaves: false, why: UNCONFIRMED };
    });
    if (leaves) {
      console.warn(`[skill-injection] run ${run.id} leaves out chosen skill ${skillId}: ${why}`);
    } else {
      kept.push(skillId);
      onStopped?.(skillId, why);
    }
  }
  return kept;
}

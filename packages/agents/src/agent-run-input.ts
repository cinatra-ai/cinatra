import { startAtInputRefusal } from "./later-start";
import { START_REFUSAL } from "./run-status";
import { startKeyInputRefusal } from "./run-start-creation-preflight";
import { statedTimeIsAhead } from "./trigger-schedule-propose";
import { AGENT_RUN_TIMEOUT_MAX_SECONDS } from "./wayflow-url";
import type { AgentRunRecord } from "./agent-run-record";
import type { CreateAgentRunInput } from "./store";
import { proposedScheduleSchema, type ProposedSchedule } from "@cinatra-ai/agent-ui-protocol/renderable-views/trigger-schedule-proposal-view";

/** What a caller of `agent_run` passes. */
export type AgentRunInput = {
  templateId?: string;
  packageName?: string;
  inputParams?: string;
  timeoutSeconds?: number;
  idempotencyKey?: string;
  startAt?: string;
  schedule?: ProposedSchedule;
  /** Stored items for the agent's context slots (cinatra#7756). */
  contextItems?: Array<{ slotId: string; artifactId: string }>;
};

/**
 * The refusal of a time this caller cannot state this way (cinatra#7454), or null.
 *
 * A person who is present decides about their schedule: `schedule` opens the
 * schedule step with their time, and `startAt`, which sets a schedule at once, is
 * refused. A caller without a person has nobody who could confirm, so for it
 * `startAt` stays and `schedule` is refused.
 */
export function statedTimeRefusal(
  input: Pick<AgentRunInput, "schedule" | "startAt">,
  personPresent: boolean,
): { error: string } | null {
  const { schedule, startAt } = input;
  if (personPresent && startAt !== undefined) {
    return { error: "A person is present, so the time goes into `schedule`, not into `startAt`. Nothing was started." };
  }
  if (schedule === undefined) return null;
  if (!personPresent) {
    return { error: "`schedule` needs a person who confirms it, and none is present. A start without a person takes `startAt`. Nothing was started." };
  }
  return proposedScheduleSchema.safeParse(schedule).success
    ? null
    : { error: "`schedule` is not a schedule the schedule form can show. Nothing was started." };
}

/**
 * The refusal of chosen context items this caller cannot pass (cinatra#7756), or null.
 * The context card shows them ticked to a person, who confirms them there, so a person
 * has to be present. Each run of a repeating schedule is started by the schedule.
 */
export function contextItemsRefusal(
  { contextItems, schedule }: Pick<AgentRunInput, "contextItems" | "schedule">,
  personPresent: boolean,
): { error: string } | null {
  if (!contextItems?.length) return null;
  if (!personPresent) {
    return { error: "`contextItems` needs a person who confirms them on the context card, and none is present. Nothing was started." };
  }
  return schedule?.kind === "recurring"
    ? { error: "The runs of a repeating schedule take no `contextItems`. Nothing was started." }
    : null;
}

/** What the host offers the agent tools for chosen context items (src/lib/register-context-start-picks.ts). */
export type ContextStartPicksHost = {
  checkStartPicks: (input: {
    packageName: string;
    picks: ReadonlyArray<{ slotId: string; artifactId: string }>;
    run: Pick<AgentRunRecord, "id" | "orgId" | "runBy" | "projectId" | "sourceType" | "oboCeiling" | "assignmentScopeSnapshot">;
  }) => Promise<{ ok: true; stored: string } | { ok: false; error: string }>;
  listAgentContextSlots: (packageName: string) => Promise<unknown[]>;
};

/** Read through a global symbol, so the agent tools take no import of the context readers. */
export const contextStartPicksHost = (): ContextStartPicksHost | undefined =>
  (globalThis as unknown as Record<symbol, ContextStartPicksHost | undefined>)[
    Symbol.for("cinatra.agents.contextStartPicks.v1")
  ];

/** Checks the chosen items for the run that is about to be created, with the limits that run will store. */
export async function checkContextItems(
  contextItems: AgentRunInput["contextItems"],
  packageName: string | null | undefined,
  create: Pick<CreateAgentRunInput, "id" | "templateId" | "runBy" | "orgId" | "projectId" | "parentOboCeiling" | "scopeActor">,
): Promise<{ contextPicks: string | null } | { error: string }> {
  if (!contextItems?.length) return { contextPicks: null };
  const host = contextStartPicksHost();
  if (!host) return { error: "Chosen context items cannot be checked here. Nothing was started." };
  const { deriveRunOboCeilingJson } = await import("./agent-run-serde");
  const { buildRunCreationAssignmentScopeSnapshot } = await import("./assignment-scope-snapshot");
  const { parseOboCeilingChain } = await import("@cinatra-ai/mcp-server/obo-ceiling");
  const checked = await host.checkStartPicks({
    packageName: packageName ?? "",
    picks: contextItems,
    run: {
      id: create.id,
      orgId: create.orgId,
      runBy: create.runBy ?? null,
      projectId: create.projectId ?? null,
      sourceType: "agent_builder",
      oboCeiling: parseOboCeilingChain(await deriveRunOboCeilingJson({ ...create, projectId: create.projectId ?? null })),
      assignmentScopeSnapshot: buildRunCreationAssignmentScopeSnapshot(create),
    },
  });
  return checked.ok ? { contextPicks: checked.stored } : { error: checked.error };
}

/** The refusal of a stated time that is over, or null. A repeated start with a key still learns its first run. */
export function statedTimePastRefusal(schedule: ProposedSchedule | undefined): { error: string; code: string } | null {
  if (schedule === undefined || statedTimeIsAhead(schedule)) return null;
  return { error: "The time in `schedule` is over or does not exist in its timezone. Nothing was started.", code: START_REFUSAL.past };
}

/**
 * Every rule of an `agent_run` input that needs no store read: the refusal, or the
 * parsed inputs. `agent_run` asks it first, and a caller with a list of starts asks
 * it for the whole list before the first one (cinatra#6834).
 */
export function readAgentRunInput(
  input: AgentRunInput,
  userId: string | null | undefined,
): { error: string } | { inputParams: Record<string, unknown> } {
  const { templateId, packageName, inputParams, timeoutSeconds, idempotencyKey, startAt } = input;

  // XOR templateId/packageName. Either identifies the
  // same template, but accepting both silently risks running the wrong agent
  // if they disagree, and lets clients learn a sloppy contract if they agree.
  const hasTemplateId = typeof templateId === "string" && templateId.length > 0;
  const hasPackageName = typeof packageName === "string" && packageName.length > 0;
  if (hasTemplateId === hasPackageName) {
    return { error: "Pass exactly one of templateId or packageName to agent_run." };
  }
  // The optional start key (./run-start-creation-preflight) and start time (./later-start).
  const badInput = startKeyInputRefusal(idempotencyKey) ?? startAtInputRefusal(startAt, userId);
  if (badInput) return badInput;

  let inputParamsParsed: Record<string, unknown> = {};
  if (inputParams && typeof inputParams === "string") {
    try {
      inputParamsParsed = JSON.parse(inputParams) as Record<string, unknown>;
    } catch {
      return { error: "inputParams must be a valid JSON string." };
    }
  }

  // 24h matches the wayflow batch-LLM SLA ceiling (docker/wayflow/agent_loader.py).
  if (
    timeoutSeconds !== undefined &&
    (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > AGENT_RUN_TIMEOUT_MAX_SECONDS)
  ) {
    return { error: `timeoutSeconds must be an integer between 1 and ${AGENT_RUN_TIMEOUT_MAX_SECONDS} (24h).` };
  }
  return { inputParams: inputParamsParsed };
}

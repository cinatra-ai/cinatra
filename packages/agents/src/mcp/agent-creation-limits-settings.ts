import "server-only";

import {
  countOpenAgentCreationRequestsByAuthor,
  listAgentCreationReviewRecordsByAuthor,
} from "@/lib/agent-creation-requests-store";
import { ConnectorConfigChangeUnknownError, changeConnectorConfigWithRecord } from "@/lib/connector-config-change";
import { forgetCachedConnectorConfig, postgresSchema } from "@/lib/database";
import { auditEventInsertQuery } from "@/lib/authz/audit";
import {
  AGENT_CREATION_LIMIT_CEILINGS,
  DEFAULT_AGENT_CREATION_LIMITS,
  LIMITS_CONFIG_KEY,
  agentCreationLimitsOf,
  blockedReviewRunsKeyPrefix,
  readAgentCreationLimits,
  countedReviewRuns,
  type AgentCreationLimits,
} from "./agent-creation-request-handlers";

// ---------------------------------------------------------------------------
// cinatra#6427 — the limits on agent proposals (cinatra#6318) as an
// administrator sees and sets them: the values in force, their defaults and
// ceilings, and how much of each this organization uses now. The values are
// the instance's `agent_creation` setting, the same one the propose and edit
// handlers read; a write keeps the other keys of that setting
// (`allowSelfApproval`) and lands together with its audit record.
// ---------------------------------------------------------------------------

export type { AgentCreationLimits };

export const AGENT_CREATION_LIMIT_KEYS = [
  "maxOpenProposalsPerAuthor",
  "maxOpenProposalsPerOrganization",
  "maxReviewsPerAuthorPerWindow",
  "reviewWindowMinutes",
] as const satisfies ReadonlyArray<keyof AgentCreationLimits>;

export type AgentCreationLimitsOverview = {
  limits: AgentCreationLimits;
  defaults: AgentCreationLimits;
  ceilings: AgentCreationLimits;
  use: {
    /** Open proposals (waiting for a decision) in the organization. */
    openInOrganization: number;
    /** The most open proposals one author has. */
    mostOpenByOneAuthor: number;
    /** The most creation reviews one author ran in the current window. */
    mostReviewsByOneAuthorInWindow: number;
  };
};

export function readAgentCreationLimitsOverview(orgId: string | null, now: Date = new Date()): AgentCreationLimitsOverview {
  // What is stored now, past this process's cache: the screen settles whether a save whose answer was lost was kept.
  forgetCachedConnectorConfig(LIMITS_CONFIG_KEY);
  const limits = readAgentCreationLimits();
  const use = { openInOrganization: 0, mostOpenByOneAuthor: 0, mostReviewsByOneAuthorInWindow: 0 };
  if (orgId) {
    const open = countOpenAgentCreationRequestsByAuthor(orgId);
    use.openInOrganization = open.reduce((sum, a) => sum + a.open, 0);
    use.mostOpenByOneAuthor = open.reduce((max, a) => Math.max(max, a.open), 0);
    // The count the limit check uses, for every author it would count: an
    // author of a request row and an author whose runs were all refused.
    const since = now.getTime() - limits.reviewWindowMinutes * 60_000;
    for (const recorded of listAgentCreationReviewRecordsByAuthor(orgId, blockedReviewRunsKeyPrefix(orgId)).values()) {
      const runs = countedReviewRuns(recorded, since).length;
      use.mostReviewsByOneAuthorInWindow = Math.max(use.mostReviewsByOneAuthorInWindow, runs);
    }
  }
  return {
    limits,
    defaults: { ...DEFAULT_AGENT_CREATION_LIMITS },
    ceilings: { ...AGENT_CREATION_LIMIT_CEILINGS },
    use,
  };
}

export type AgentCreationLimitsWriteResult =
  | { ok: true; limits: AgentCreationLimits }
  | { ok: false; error: string; field?: keyof AgentCreationLimits }
  /** The database's answer was lost: the limits may have been saved or not. */
  | { ok: false; unknown: true };

/**
 * Set the limits. Every value must be a whole number from 1 to its ceiling; a
 * refusal names the field and writes nothing. The caller has checked that the
 * actor is an administrator.
 */
export async function writeAgentCreationLimits(input: {
  orgId: string | null;
  actorUserId: string;
  values: Partial<Record<keyof AgentCreationLimits, unknown>>;
}): Promise<AgentCreationLimitsWriteResult> {
  const next = {} as AgentCreationLimits;
  for (const key of AGENT_CREATION_LIMIT_KEYS) {
    const raw = input.values[key];
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    const ceiling = AGENT_CREATION_LIMIT_CEILINGS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      return { ok: false, field: key, error: `${key} must be a whole number from 1 to ${ceiling}.` };
    }
    next[key] = value;
  }
  // Only the four limits change: the other keys (allowSelfApproval) are taken
  // from the row as it is stored now. A setting that cannot be read, or is not
  // an object, stops the save, so nothing is erased.
  try {
    changeConnectorConfigWithRecord(LIMITS_CONFIG_KEY, (stored) => {
      if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
        throw new Error(`the stored "${LIMITS_CONFIG_KEY}" setting is not an object`);
      }
      return {
        value: { ...stored, ...next },
        record: (when) =>
          auditEventInsertQuery(
            postgresSchema,
            {
              ...(input.orgId ? { organizationId: input.orgId } : {}),
              actorPrincipalId: input.actorUserId,
              actorPrincipalType: "human",
              authSource: "ui",
              resourceType: "agent_creation_limits",
              resourceId: LIMITS_CONFIG_KEY,
              operation: "update",
              decision: "allowed",
              metadata: { before: agentCreationLimitsOf(stored), after: next },
            },
            when,
          ),
      };
    });
  } catch (err) {
    if (err instanceof ConnectorConfigChangeUnknownError) return { ok: false, unknown: true };
    return { ok: false, error: `Nothing was saved: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, limits: next };
}

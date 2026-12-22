import "server-only";

import {
  countOpenAgentCreationRequestsByAuthor,
  listAgentCreationReviewAuthorIds,
} from "@/lib/agent-creation-requests-store";
import { readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import { logAuditEventStrict } from "@/lib/authz/audit";
import {
  AGENT_CREATION_LIMIT_CEILINGS,
  DEFAULT_AGENT_CREATION_LIMITS,
  LIMITS_CONFIG_KEY,
  blockedReviewRunsKeyPrefix,
  readAgentCreationLimits,
  reviewRunsInWindow,
  type AgentCreationLimits,
} from "./agent-creation-request-handlers";

// ---------------------------------------------------------------------------
// cinatra#6427 — the limits on agent proposals (cinatra#6318) as an
// administrator sees and sets them: the values in force, their defaults and
// ceilings, and how much of each this organization uses now. The values are
// the instance's `agent_creation` setting, the same one the propose and edit
// handlers read; a write keeps the other keys of that setting
// (`allowSelfApproval`).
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
  const limits = readAgentCreationLimits();
  const use = { openInOrganization: 0, mostOpenByOneAuthor: 0, mostReviewsByOneAuthorInWindow: 0 };
  if (orgId) {
    const open = countOpenAgentCreationRequestsByAuthor(orgId);
    use.openInOrganization = open.reduce((sum, a) => sum + a.open, 0);
    use.mostOpenByOneAuthor = open.reduce((max, a) => Math.max(max, a.open), 0);
    // The count the limit check uses, for every author it would count: an
    // author of a request row and an author whose runs were all refused.
    const since = now.getTime() - limits.reviewWindowMinutes * 60_000;
    for (const authorId of listAgentCreationReviewAuthorIds(orgId, blockedReviewRunsKeyPrefix(orgId))) {
      const runs = reviewRunsInWindow({ orgId, authorId, since }).length;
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
  | { ok: false; error: string; field?: keyof AgentCreationLimits };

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
  // The other keys of the setting (allowSelfApproval) are kept: a setting that
  // cannot be read, or is not an object, stops the save, so nothing is erased.
  let stored: unknown;
  try {
    stored = readConnectorConfigFromDatabase<unknown>(LIMITS_CONFIG_KEY, {});
  } catch (err) {
    return {
      ok: false,
      error: `The current setting could not be read, so nothing was saved: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (stored === null || stored === undefined) stored = {};
  if (typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, error: `The stored "${LIMITS_CONFIG_KEY}" setting is not an object, so nothing was saved.` };
  }
  const current = stored as Record<string, unknown>;
  const before = readAgentCreationLimits();
  writeConnectorConfigToDatabase(LIMITS_CONFIG_KEY, { ...current, ...next });
  await logAuditEventStrict({
    ...(input.orgId ? { organizationId: input.orgId } : {}),
    actorPrincipalId: input.actorUserId,
    actorPrincipalType: "human",
    authSource: "ui",
    resourceType: "agent_creation_limits",
    resourceId: LIMITS_CONFIG_KEY,
    operation: "update",
    decision: "allowed",
    metadata: { before, after: next },
  });
  return { ok: true, limits: next };
}

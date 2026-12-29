import "server-only";

import { countOpenAgentCreationRequestsByAuthor } from "@/lib/agent-creation-requests-store";
import {
  ConnectorConfigChangeNotRecordedError,
  ConnectorConfigChangeUnknownError,
  changeConnectorConfigWithRecord,
  readStoredConnectorConfig,
} from "@/lib/connector-config-change";
import { postgresSchema } from "@/lib/database";
import { auditEventInsertQuery } from "@/lib/authz/audit";
import {
  AGENT_CREATION_LIMIT_CEILINGS,
  DEFAULT_AGENT_CREATION_LIMITS,
  LIMITS_CONFIG_KEY,
  agentCreationLimitsOf,
  type AgentCreationLimits,
} from "./agent-creation-request-handlers";

// ---------------------------------------------------------------------------
// cinatra#6427 — the limits on agent proposals (cinatra#6318) as an
// administrator sees and sets them: the values in force, their defaults and
// ceilings, and how many proposals are open in this organization now. The values are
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

/** What the screen calls each limit; a refusal names it the same way. */
export const AGENT_CREATION_LIMIT_LABELS: Record<keyof AgentCreationLimits, string> = {
  maxOpenProposalsPerAuthor: "Open proposals per person",
  maxOpenProposalsPerOrganization: "Open proposals in this organization",
  maxReviewsPerAuthorPerWindow: "Creation reviews per person",
  reviewWindowMinutes: "Review window in minutes",
};

export type AgentCreationLimitsOverview = {
  limits: AgentCreationLimits;
  defaults: AgentCreationLimits;
  ceilings: AgentCreationLimits;
  use: {
    /** Open proposals (waiting for a decision) in the organization. */
    openInOrganization: number;
    /** The most open proposals one author has. */
    mostOpenByOneAuthor: number;
  };
};

/**
 * What is stored now, read from the database and never from this process's
 * cache: the screen settles whether a save whose answer was lost was kept.
 * `null` when it cannot be read. The defaults are no answer then: shown as the
 * stored limits, the next save would put them in place of the real ones.
 */
export function readAgentCreationLimitsOverview(orgId: string | null): AgentCreationLimitsOverview | null {
  try {
    const limits = agentCreationLimitsOf(readStoredConnectorConfig(LIMITS_CONFIG_KEY));
    const open = orgId ? countOpenAgentCreationRequestsByAuthor(orgId).map((author) => author.open) : [];
    return {
      limits,
      defaults: { ...DEFAULT_AGENT_CREATION_LIMITS },
      ceilings: { ...AGENT_CREATION_LIMIT_CEILINGS },
      use: {
        openInOrganization: open.reduce((sum, n) => sum + n, 0),
        mostOpenByOneAuthor: open.reduce((most, n) => Math.max(most, n), 0),
      },
    };
  } catch (err) {
    console.error("[agent-creation] the limits on agent proposals could not be read:", err);
    return null;
  }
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
      return { ok: false, field: key, error: `"${AGENT_CREATION_LIMIT_LABELS[key]}" must be a whole number from 1 to ${ceiling}.` };
    }
    next[key] = value;
  }
  // Only the four limits change: the other keys (allowSelfApproval) are taken
  // from the row as it is stored now. A setting that cannot be read, or is not
  // an object, stops the save, so nothing is erased.
  try {
    changeConnectorConfigWithRecord(LIMITS_CONFIG_KEY, (stored) => {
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
    // The cause can hold stored content or facts of the database: it stays in the server's log.
    console.error("[agent-creation] the limits on agent proposals could not be saved:", err);
    if (err instanceof ConnectorConfigChangeUnknownError) return { ok: false, unknown: true };
    if (err instanceof ConnectorConfigChangeNotRecordedError) {
      return { ok: false, error: "Nothing was saved: The change could not be recorded." };
    }
    return {
      ok: false,
      error:
        "Nothing was saved: The proposal limits could not be changed. Try again; if it fails again, the reason is in the server log.",
    };
  }
  return { ok: true, limits: next };
}

import "server-only";

// ---------------------------------------------------------------------------
// PROPOSE — the leaf the MCP producer reaches (cinatra#2569, epic #2564 S5).
// Design: design@6c20871b4108176c1d0193f19ecd2947f6c6355f
// `specs/app-lifecycle-cards.html` §VI.
//
// Split out of `trigger-schedule-proposal-service.ts` for a MEASURED reason,
// not a stylistic one. The producer tool is registered on the cinatra self-MCP
// server, which is mounted by the app's auth plugins — so every module it can
// reach lands on the reachable first-party graph of FIVE locked dev-perf routes
// (`/api/mcp`, `/api/a2a`, `/api/llm-bridge`, `/chat`, `/sign-in`). Importing
// the whole service put the CONFIRM transaction, the install outbox store and
// the recurrence-to-cron translation on all five, and the route-graph ratchet
// measured it: +7 modules per route.
//
// None of that is reachable from a proposal. Proposing needs three things — a
// template read, a wall-clock check, and a token mint — so those three live
// here and the confirm/drain half stays where only a server action reaches it.
// This is the same discipline S1 applied when it mirrored the lifecycle view
// constants rather than importing the zod registry into the producer graph.
// ---------------------------------------------------------------------------

import {
  mintTriggerScheduleProposalToken,
  verifyTriggerScheduleProposalToken,
  verifyTriggerScheduleProposalTokenDetailed,
  type ProposalSchedule,
} from "@/lib/trigger-schedule-proposal-token";
import { readAgentTemplateById, readAgentTemplateByPackageName } from "./store";
// THE SAME NARROW ALIAS `agent_run` applies to a package name, imported rather
// than re-implemented so a proposal and a run resolve one name the same way.
import { aliasPackageNameToCanonicalScope } from "./package-name-alias";

// ---------------------------------------------------------------------------
// PROPOSE
// ---------------------------------------------------------------------------

export type ProposeScheduleInput = {
  /**
   * THE AGENT, NAMED THE WAY THE CALLER CAN NAME IT (cinatra#3052).
   *
   * EXACTLY ONE of these is required, and the XOR is the point rather than a
   * convenience: accepting both silently risks proposing a schedule for the
   * wrong agent when the two disagree — the same rule, for the same reason,
   * `agent_run` applies to its own pair.
   *
   * `packageName` exists because a template ID is not a handle every caller
   * HAS. Inside a third-party application the assistant's closed toolbox holds
   * no primitive that yields one — the one start it holds takes a package name
   * and deliberately refuses ids — so a proposal that could only be addressed
   * by ID was a proposal that surface could never make, and the person stating
   * a schedule there read the producer's one fixed refusal instead of seeing
   * their card. Resolution happens HERE, server-side, against the same store
   * the run start resolves against.
   */
  templateId?: string;
  packageName?: string;
  userId: string;
  orgId: string;
  schedule: ProposalSchedule;
};

/** Only needs_inputs can be relayed, after both access checks pass. */
export type ProposeRefusalReason =
  | "needs_inputs"
  | "no_identity"
  /** ADJUST / RE-PROPOSE only: the prior ref did not verify for this reader. */
  | "ref_refused"
  | "no_agent_named"
  | "two_agents_named"
  | "unknown_agent"
  | "cross_org"
  | "past_time"
  | "mint_failed";

export type ProposeScheduleResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; reason: ProposeRefusalReason };

/** Check access before disclosing that a new proposal needs inputs. */
export async function proposeTriggerSchedule(
  input: ProposeScheduleInput,
): Promise<ProposeScheduleResult> {
  return mintProposal(input);
}

/**
 * The shared body of PROPOSE and ADJUST. `lineageNonce` is the only thing that
 * differs between them, and it differs in exactly one direction: supplied, the
 * minted proposal INHERITS an existing consume identity instead of opening a
 * new one. See `adjustTriggerSchedule`.
 */
async function mintProposal(
  input: ProposeScheduleInput,
  lineageNonce?: string,
): Promise<ProposeScheduleResult> {
  if (!input.userId || !input.orgId) return { ok: false, reason: "no_identity" };

  const namedId = typeof input.templateId === "string" && input.templateId.length > 0;
  const namedPackage = typeof input.packageName === "string" && input.packageName.length > 0;
  if (namedId && namedPackage) return { ok: false, reason: "two_agents_named" };
  if (!namedId && !namedPackage) return { ok: false, reason: "no_agent_named" };

  const template = namedId
    ? await readAgentTemplateById(input.templateId as string)
    : await resolveTemplateByPackageName(input.packageName as string);
  if (!template) return { ok: false, reason: "unknown_agent" };
  // The org boundary, before anything confirms the template exists to a caller
  // outside it.
  if (template.orgId && template.orgId !== input.orgId) {
    return { ok: false, reason: "cross_org" };
  }

  if (lineageNonce === undefined) {
    const { assertAgentStartAllowed } = await import("./agent-start-access");
    const { assertAgentRunScopeAuthorized } = await import("./agent-run-serde");
    try {
      await assertAgentStartAllowed({
        template, templateId: template.id, userId: input.userId, orgId: input.orgId,
      });
      await assertAgentRunScopeAuthorized({
        stage: "create", templateId: template.id, runBy: input.userId, orgId: input.orgId,
      });
    } catch {
      return { ok: false, reason: "unknown_agent" };
    }
    const { resolveTemplateInputSchema, openRunInputs } = await import("./input-schema-resolver");
    const schema = await resolveTemplateInputSchema(template);
    const open = await openRunInputs({
      schema, inputParams: {}, packageName: template.packageName ?? "<unknown agent>",
      packageVersion: template.packageVersion,
    });
    if (open.some(name => !schema.hidden?.includes(name) && schema.properties[name]?.default === undefined)) {
      return { ok: false, reason: "needs_inputs" };
    }
  }

  // A schedule with a past `runAt` would be refused at Confirm by the trigger
  // service's own future check; refusing it HERE instead means the assistant
  // re-reads the user's intent rather than drawing a card that cannot be
  // pressed.
  if (input.schedule.kind === "scheduled") {
    const ms = naiveDatetimeToUtcMs(input.schedule.runAt, input.schedule.timezone);
    if (Number.isNaN(ms) || ms <= Date.now()) return { ok: false, reason: "past_time" };
  }

  const minted = mintTriggerScheduleProposalToken(
    {
      // THE RESOLVED ID, never the caller's string. Everything downstream — the
      // card, the Confirm transaction, the run — addresses the template by id,
      // so the name is spent here and travels no further.
      templateId: template.id,
      userId: input.userId,
      orgId: input.orgId,
      schedule: input.schedule,
    },
    lineageNonce === undefined ? undefined : { nonce: lineageNonce },
  );
  if (!minted) return { ok: false, reason: "mint_failed" };
  return { ok: true, token: minted.token, expiresAt: minted.expiresAt };
}

/**
 * A PACKAGE NAME to the template it names, with `agent_run`'s own NARROW alias
 * fallback: an operator-vendor-scoped name that matches this instance's
 * namespace retries under the canonical scope. Arbitrary third-party scopes are
 * NOT collapsed, exactly as there — the bridge exists for the publish-time
 * rescope, not to make any scope mean any other.
 *
 * Both names go through the same access check in mintProposal.
 */
async function resolveTemplateByPackageName(packageName: string) {
  const direct = await readAgentTemplateByPackageName(packageName);
  if (direct) return direct;
  const alias = aliasPackageNameToCanonicalScope(packageName);
  if (!alias || alias === packageName) return null;
  return readAgentTemplateByPackageName(alias);
}

/** What ADJUST needs: the ref the card was drawn with, and the new rows. */
export type AdjustScheduleInput = {
  /** The proposal being adjusted — the card's OWN ref, not a template id. */
  priorToken: string;
  userId: string;
  orgId: string;
  schedule: ProposalSchedule;
};

/**
 * ADJUST. A distinct name for the same act, because §VI draws it as a distinct
 * affordance and the distinction is the safety property: "Adjust opens the same
 * option rows in place; Confirm settles them." Adjusting a proposal RE-PROPOSES
 * rather than editing the old one, so no partially changed schedule can ever
 * exist.
 *
 * THE REPLACEMENT INHERITS THE ORIGINAL'S CONSUME IDENTITY (cinatra#2859).
 *
 * It did not, and that was the defect. A fresh identity left the adjusted-away
 * token SPENDABLE for the rest of its TTL: the two tokens addressed different
 * rows in `trigger_schedule_proposal_consumes`, whose uniqueness is per
 * `consume_key` only, so a stale tab or a replayed turn could Confirm the old
 * card and the reader could Confirm the new one and BOTH would land — two runs,
 * one of them on the schedule the reader had just corrected.
 *
 * The old rationale — "each answer is its own, because the reader is asking a
 * different question" — is true about the QUESTION and false about the ANSWER.
 * Adjust exists to REPLACE a proposal, so at most one member of the family may
 * ever become a run, and which schedule the reader ends up with must not depend
 * on which tab was still open.
 *
 * So the replacement is minted with the ORIGINAL's nonce. `proposalConsumeKey`
 * derives the single-use edge from the nonce, so old and new are ONE row under
 * that table's PRIMARY KEY: the second spender's INSERT raises a unique
 * violation inside its own run-creation transaction, unwinds it, and the caller
 * is answered with the FIRST run. "Both confirmed" is not a race the
 * application has to win; it is a state the database cannot hold. No lock, no
 * claim row, no new table, no migration — and PROPOSE-PURITY IS UNTOUCHED,
 * because inheriting an identity writes nothing.
 *
 * This is the SAME mechanism #2837 gives the expired card's re-propose, and the
 * two compose: whether a family grew by re-proposing an expired card, by
 * adjusting a live one, or by both, every member shares one consume key and
 * exactly one Confirm in it can ever produce a run.
 *
 * THE PRIOR REF IS THE INPUT, not a template id. The nonce can only come from a
 * token this server minted and authenticated, so a consume identity cannot be
 * chosen without forging the token that carries it — and reading the template
 * out of the verified ref means Adjust can never be re-pointed at an agent the
 * reader was never proposed. A ref that does not verify against this reader is
 * refused before anything is minted.
 */
export async function adjustTriggerSchedule(
  input: AdjustScheduleInput,
): Promise<ProposeScheduleResult> {
  const prior = verifyTriggerScheduleProposalToken({
    token: input.priorToken,
    expectedUserId: input.userId,
    expectedOrgId: input.orgId,
  });
  // One answer for a forged ref, a foreign one, and one whose window has
  // closed. An expired proposal is re-proposed through the EXPIRED path, which
  // is the reading Confirm may not act on; this one adjusts a LIVE card.
  if (!prior) return { ok: false, reason: "ref_refused" };

  return mintProposal(
    {
      templateId: prior.templateId,
      userId: input.userId,
      orgId: input.orgId,
      schedule: input.schedule,
    },
    prior.nonce,
  );
}

/**
 * RE-PROPOSE FROM AN EXPIRED CARD — the Confirm press on the expired face
 * (cinatra#2836; plan (A) §7.2 step 2, "an expired card **stays visible**,
 * still editable, with **Confirm** to set the schedule again").
 *
 * The expired token is unspendable, so that press cannot be a bare Confirm.
 * It re-proposes first and confirms the replacement — the SAME composite an
 * EDITED live proposal already performs, which is why the reader sees one
 * control doing one thing and no new endpoint appears on the wire.
 *
 * WHY NOT SIMPLY WIDEN `adjustTriggerSchedule`. That function is the LIVE
 * card's path and is reached by callers for whom an expired token must stay a
 * refusal; widening it would have made "adjust" silently start accepting a
 * proposal whose window closed on every one of them. Two named paths, each
 * refusing exactly what it should, is the difference between a decision and an
 * accident.
 *
 * IT IS NOT A WEAKER DOOR. `verifyTriggerScheduleProposalTokenDetailed` reports
 * `expired` only for a token that decrypted under this server's key, carried an
 * unstretched lifetime, and was minted for EXACTLY this reader in EXACTLY this
 * org — every other input, an expired-but-foreign one included, is the same
 * flat `refused` this function turns into the same `{ ok: false }`. So the
 * authority required here is identical to Adjust's; only the freshness demanded
 * of the token differs.
 *
 * THE LINEAGE RULE IS UNTOUCHED (cinatra#2859). The replacement inherits the
 * expired proposal's nonce, exactly as Adjust's does, so the expired card and
 * its re-proposal remain ONE row in the consume table and at most one member of
 * the family can ever become a run. There is no new double-arm surface: the
 * member being replaced here could not be spent in the first place.
 *
 * A STILL-LIVE TOKEN IS ACCEPTED TOO, deliberately. The caller routes on a
 * resolve taken a moment earlier, and refusing a token that has not yet expired
 * would turn that harmless staleness into a spurious refusal. It widens
 * nothing: re-proposing from a live token is precisely what
 * `adjustTriggerSchedule` already permits the same reader to do.
 */
export async function reproposeExpiredSchedule(
  input: AdjustScheduleInput,
): Promise<ProposeScheduleResult> {
  const verified = verifyTriggerScheduleProposalTokenDetailed({
    token: input.priorToken,
    expectedUserId: input.userId,
    expectedOrgId: input.orgId,
  });
  // One answer for a forged ref and a foreign one — expired or not.
  if (verified.outcome === "refused") return { ok: false, reason: "ref_refused" };
  const prior = verified.proposal;

  return mintProposal(
    {
      templateId: prior.templateId,
      userId: input.userId,
      orgId: input.orgId,
      schedule: input.schedule,
    },
    prior.nonce,
  );
}

/**
 * Interpret a timezone-naive "YYYY-MM-DDTHH:MM" wall clock in an IANA zone.
 *
 * The same derivation `trigger-service.ts` uses, and it has to be: a proposal
 * validated here and armed there must agree on what "09:00 in Europe/Berlin"
 * is. `new Date(naive)` would read the string in the SERVER's zone (UTC), which
 * is the bug this exists to avoid.
 *
 * KNOWN LIMIT, INHERITED DELIBERATELY (codex round-2 finding). The offset is
 * inferred at a single reference instant and not round-tripped, so the two DST
 * edge cases are imprecise: a wall clock inside a spring-forward GAP (a time
 * that does not exist) maps to a nearby real instant rather than being refused,
 * and a fall-back AMBIGUOUS time resolves to one of its two instants without an
 * explicit policy. This is the SHIPPED behaviour of the scheduling form, and
 * making the conversational path stricter would be worse, not better: the
 * proposal and the form would then disagree about what a confirmed schedule
 * means, which is the one thing §VI's "confirm what you see" cannot survive.
 * Closing it is a change to BOTH, on its own issue.
 */
export function naiveDatetimeToUtcMs(naive: string, timezone: string): number {
  const padded = naive.length === 16 ? `${naive}:00` : naive;
  const asUtcMs = new Date(`${padded}Z`).getTime();
  if (Number.isNaN(asUtcMs)) return NaN;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(new Date(asUtcMs));
  } catch {
    // An unknown IANA zone. NaN, so both the propose check and the install
    // translation refuse rather than silently scheduling in UTC.
    return NaN;
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = get("hour");
  const tzHour = rawHour === "24" ? "00" : rawHour;
  const inTzMs = new Date(
    `${get("year")}-${get("month")}-${get("day")}T${tzHour}:${get("minute")}:${get("second")}Z`,
  ).getTime();
  if (Number.isNaN(inTzMs)) return NaN;
  return asUtcMs + (asUtcMs - inTzMs);
}


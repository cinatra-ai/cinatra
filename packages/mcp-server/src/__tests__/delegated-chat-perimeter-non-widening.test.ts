// ---------------------------------------------------------------------------
// THE NON-WIDENING GATE (cinatra#2817).
//
// The issue's hardest acceptance criterion is a NEGATIVE one: replacing the
// name-only perimeter must not change WHAT IS CALLABLE on the core surface. A
// swap that quietly admitted one extra core primitive would pass every other
// suite in this package — registration works, the evaluator is consistent, the
// catalog matches the plan — and still be the exact regression the issue is
// written to prevent.
//
// So the pre-#2817 answer is FROZEN here as a literal, and the post-swap
// projection is asserted equal to it in BOTH directions. The list below is the
// union of `ALLOWED_EXACT` and `ALLOWED_PROPOSAL_OVERRIDE` as they stood at the
// commit this branch was cut from, filtered through the predicate that then
// decided admission — i.e. exactly the names a delegated chat could see and
// call before the perimeter was replaced.
//
// WHY A LITERAL AND NOT A READ. Both sets are deleted by this issue, so there
// is nothing left to read. Reading them from git history instead would make the
// gate evaporate the moment main moved past this branch — a gate that stops
// gating is worse than no gate, because it still looks green.
//
// HOW TO CHANGE THIS LIST. Deliberately, in a commit that says why. Adding a
// name here is granting the delegated chat reach it did not have; removing one
// is withdrawing reach it did. Neither should ever be a side effect of editing
// a declaration table — which is the whole point of asserting it from the far
// side of the real evaluator.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import { coreDelegatedChatAdmittedNames } from "../core-delegated-chat-surface";

/** Exactly what a delegated chat could see + call BEFORE cinatra#2817. */
const CALLABLE_BEFORE_2817: readonly string[] = [
  "agent_creation_request_edit",
  "agent_creation_request_get",
  "agent_creation_request_list",
  "agent_creation_request_propose",
  "agent_get",
  "agent_list",
  "agent_registry_list",
  "agent_run",
  "agent_run_get",
  "agent_run_list",
  "agent_run_messages_list",
  "agent_run_stop",
  "agent_version_diff",
  "agent_version_get",
  "agent_version_list",
  // cinatra#2368 acceptance item 3 — the assistant add flow for appointment
  // schedules. Unlike the #2988 entry this one is reach the chat did NOT
  // have before: the core registered the bridge but declared no chat class
  // for it, so the evaluator refused it as "undeclared" and the model was
  // never offered the tool at all. The live acceptance round found the
  // assistant contradicting itself across three consecutive turns about
  // whether the tool existed — because it did not exist ON ITS SURFACE.
  // Granting that reach IS the acceptance criterion, so the name is added
  // here deliberately, not as a side effect of editing a declaration table.
  "appointment_schedule_add",
  "artifact_assertion_get",
  "artifact_assertion_list",
  "artifact_authoring_chain_get",
  "artifact_authoring_emit",
  // ADDED DELIBERATELY (cinatra#6304): reach granted on purpose. A member
  // proposes an artifact type or a skill package from the chat, in the shape of
  // the agent proposal tools above: propose and edit store a proposal in an
  // isolated store for an administrator's approval and publish nothing; list
  // and get read the member's own proposals. Same for the skill tools below.
  "artifact_creation_request_edit",
  "artifact_creation_request_get",
  "artifact_creation_request_list",
  "artifact_creation_request_propose",
  "artifact_extension_get",
  "artifact_extension_search",
  "artifact_representation_get",
  "artifact_representation_latest",
  "artifact_representation_list",
  "artifact_review_gate_render",
  "artifact_review_gates_list",
  "artifacts_get",
  "artifacts_list",
  "campaigns_get",
  "campaigns_list",
  "connector_inventory_list",
  "crm_account_get",
  "crm_account_search",
  "crm_contact_find_by_email",
  "crm_contact_get",
  "crm_contact_search",
  "crm_list_get",
  "crm_list_members_get",
  "crm_list_search",
  "dashboards_create",
  "dashboards_cube_chart",
  "dashboards_cube_discover",
  "dashboards_cube_load",
  "dashboards_cube_validate",
  "dashboards_get",
  "dashboards_list",
  "dashboards_update",
  "drupal_instances_list",
  "email_outreach_campaign_get",
  "email_outreach_campaign_list",
  "extensions_purge",
  "extensions_purge_execute",
  "extensions_search",
  "gmail_aliases_list",
  // ADDED DELIBERATELY, AND NOT BY THIS BRANCH (merge of cinatra#2988 into
  // cinatra#2817). The lent action is reach MAIN granted, under cinatra#2932
  // (lifecycle-b W5a): main put the name on `ALLOWED_PROPOSAL_OVERRIDE`, so on
  // main a delegated chat can already see and call it. This literal is "what
  // was callable before the perimeter swap", and after the merge the answer to
  // that question includes this name. Leaving it out would make the gate assert
  // that #2817 must WITHDRAW a primitive main ships — the opposite of
  // non-widening. The swap still adds nothing of its own: the branch-side delta
  // against this list is still empty in both directions.
  "lifecycle_bound_card_decide",
  // ADDED DELIBERATELY, AND BY THIS BRANCH — stated here rather than absorbed
  // somewhere quieter. The fill is reach this slice GRANTS (cinatra#2934,
  // lifecycle-b W5c): it is how an agent's waiting screen is filled from the
  // conversation, which is the whole of what the slice is for, so a delegated
  // chat must be able to see and call it. What it does not do is decide
  // anything — it presses no control, resumes no run and writes no value the
  // run reads, and its handler refuses unless the frame carries a verified
  // grant naming the person, the organization and that one card. This literal
  // is the callable baseline the security review reads, so a deliberate grant
  // belongs in it, named; leaving it out would make the gate assert that this
  // slice must WITHDRAW the primitive it exists to add.
  "lifecycle_bound_screen_fill",
  "linkedin_accounts_list",
  "media_feeds_list",
  "metric_cost_budget_get",
  "metric_cost_by_agent",
  "metric_cost_by_provider",
  "metric_cost_recent_events",
  "metric_cost_summary",
  "metric_cost_timeseries",
  "metric_usage_events",
  "metric_usage_summary",
  "objects_get",
  "objects_list",
  "projects_get",
  "projects_list",
  "schedule_proposal_render",
  "skill_creation_request_edit",
  "skill_creation_request_get",
  "skill_creation_request_list",
  "skill_creation_request_propose",
  "skills_catalog_list",
  "skills_installed_get",
  "skills_installed_list",
  "skills_installed_resolve_for_agent",
  "skills_library_list",
  "skills_personal_get",
  "skills_personal_list",
  "skills_personal_list_for_agent",
  "system_screen_lookup",
  "verification_record_render",
  "wordpress_site_tool_call",
  "wordpress_site_tools_list",
];

describe("the perimeter swap did not change what is callable", () => {
  it("admits EXACTLY the pre-#2817 core surface — no additions", () => {
    const now = [...coreDelegatedChatAdmittedNames()];
    const added = now.filter((name) => !CALLABLE_BEFORE_2817.includes(name));
    // Named rather than counted: a failure must say WHICH primitive the swap
    // exposed, because that is the whole content of the security review.
    expect(added).toEqual([]);
  });

  it("admits EXACTLY the pre-#2817 core surface — no silent withdrawals", () => {
    const now = [...coreDelegatedChatAdmittedNames()];
    const removed = CALLABLE_BEFORE_2817.filter((name) => !now.includes(name));
    // A withdrawal is not a security regression, but it IS a silent breakage of
    // a surface the chat relies on, so it fails here too and has to be stated.
    // red-first-expect: expected [ …(8) ] to deeply equal []
    expect(removed).toEqual([]);
  });

  // 83 names when this branch was cut, 84 after main's cinatra#2988 added the
  // lent action to its own allowlist — see the entry itself for why it counts
  // as reach that already existed rather than reach this swap granted — 85
  // after cinatra#2368 granted the appointment-schedule add flow the chat reach
  // its own acceptance criterion requires, and 86 with the fill this branch
  // grants. Each of the last two carries its own comment above saying which it
  // is: reach that already existed, or reach granted here on purpose. 84 since
  // cinatra#4862 deleted core's blog project list and get tools; the chat reads
  // those records through the generic `objects_list`. 92 with the eight
  // proposal tools of artifact types and skill packages (cinatra#6304).
  it("the frozen list is the real one (92 names), not an empty set passing vacuously", () => {
    expect(CALLABLE_BEFORE_2817).toHaveLength(92);
    expect(new Set(CALLABLE_BEFORE_2817).size).toBe(92);
    expect([...CALLABLE_BEFORE_2817]).toEqual([...CALLABLE_BEFORE_2817].sort());
  });
});

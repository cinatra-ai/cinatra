/**
 * Curated classification overlay on the machine-emitted
 * inventory at `__generated__/inventory.json`.
 *
 * The generated JSON is the source of truth for which primitives EXIST; this
 * file is the source of truth for what each one ACCESSES. Test coverage
 * asserts every generated primitive has a
 * classification entry here AND every entry's `(resourceType, action)`
 * exists in the central registry (`registry.ts`).
 *
 * Classifications are declarative metadata consumed at the tool dispatch
 * boundary.
 */

import type { Action } from "./registry";
import type { ResourceType } from "./resource-ref";

export type EnforcementStatus = "enforced" | "partial" | "unenforced";

export type PrimitiveClassification = {
  resourceType: ResourceType;
  action: Action;
  /** Every entry starts "unenforced" and flips to "enforced" when dispatch enforcement lands. */
  status: EnforcementStatus;
};

// ---------------------------------------------------------------------------
// CLASSIFICATIONS — keyed by primitive name. KEEP ALPHABETICAL by key.
// ---------------------------------------------------------------------------

export const PRIMITIVE_CLASSIFICATIONS: Record<string, PrimitiveClassification> = {
  // ───── entity_account ─────
  accounts_create: { resourceType: "entity_account", action: "create", status: "enforced" },
  accounts_delete: { resourceType: "entity_account", action: "delete", status: "enforced" },
  accounts_get:    { resourceType: "entity_account", action: "read",   status: "enforced" },
  accounts_list:   { resourceType: "entity_account", action: "list",   status: "enforced" },
  accounts_update: { resourceType: "entity_account", action: "update", status: "enforced" },

  // ───── agent / agents ─────
  agent_compile:                { resourceType: "agent", action: "update",  status: "enforced" },
  agent_delete:                 { resourceType: "agent", action: "delete",  status: "enforced" },
  agent_export:                 { resourceType: "agent", action: "read",    status: "enforced" },
  agent_get:                    { resourceType: "agent", action: "read",    status: "enforced" },
  agent_import:                 { resourceType: "agent", action: "create",  status: "enforced" },
  agent_list:                   { resourceType: "agent", action: "list",    status: "enforced" },
  agent_registry_list:          { resourceType: "agent", action: "list",    status: "enforced" },
  agent_registry_publish:       { resourceType: "agent", action: "share",   status: "enforced" },
  agent_save:                   { resourceType: "agent", action: "update",  status: "enforced" },
  agent_source_compile:         { resourceType: "agent", action: "update",  status: "enforced" },
  agent_source_list:            { resourceType: "agent", action: "list",    status: "enforced" },
  agent_source_publish:         { resourceType: "agent", action: "share",   status: "enforced" },
  agent_source_read:            { resourceType: "agent", action: "read",    status: "enforced" },
  agent_source_review:          { resourceType: "agent", action: "read",    status: "enforced" },
  agent_source_validate:        { resourceType: "agent", action: "read",    status: "enforced" },
  agent_source_write:           { resourceType: "agent", action: "update",  status: "enforced" },
  agent_source_write_files:     { resourceType: "agent", action: "update",  status: "enforced" },
  agent_template_duplicate:     { resourceType: "agent", action: "create",  status: "enforced" },
  agent_update:                 { resourceType: "agent", action: "update",  status: "enforced" },
  agent_version_diff:           { resourceType: "agent", action: "read",    status: "enforced" },
  agent_version_get:            { resourceType: "agent", action: "read",    status: "enforced" },
  agent_version_list:           { resourceType: "agent", action: "list",    status: "enforced" },
  agent_version_rollback:       { resourceType: "agent", action: "update",  status: "enforced" },
  agents_list:                  { resourceType: "agent", action: "list",    status: "enforced" },

  // ───── agent_creation_request ─────
  agent_creation_request_propose:       { resourceType: "agent", action: "create",  status: "enforced" },
  agent_creation_request_edit:          { resourceType: "agent", action: "update",  status: "enforced" },
  agent_creation_request_list:          { resourceType: "agent", action: "list",    status: "enforced" },
  agent_creation_request_get:           { resourceType: "agent", action: "read",    status: "enforced" },
  agent_creation_request_decide:        { resourceType: "agent", action: "share",   status: "enforced" },
  agent_creation_request_retry_publish: { resourceType: "agent", action: "share",   status: "enforced" },

  // ───── agent_run ─────
  agent_run:                       { resourceType: "agent_run", action: "create",  status: "enforced" },
  agent_run_get:                   { resourceType: "agent_run", action: "read",    status: "enforced" },
  // Run-scoped HITL prompt primitives (#1794). Coarse class only: the read
  // primitive hard-enforces agent_run.read at the boundary; the exclude
  // primitive is a WRITE (membership-gated boundary), with the real
  // respondToHitl + run-ownership check owned by the handler.
  agent_run_hitl_prompts_exclude:  { resourceType: "agent_run", action: "update",  status: "enforced" },
  agent_run_hitl_prompts_list:     { resourceType: "agent_run", action: "read",    status: "enforced" },
  agent_run_list:                  { resourceType: "agent_run", action: "list",    status: "enforced" },
  agent_run_messages_list:         { resourceType: "agent_run", action: "read",    status: "enforced" },
  agent_run_move_with_outputs:     { resourceType: "agent_run", action: "update",  status: "enforced" },
  agent_run_resume:                { resourceType: "agent_run", action: "execute", status: "enforced" },
  agent_run_stop:                  { resourceType: "agent_run", action: "cancel",  status: "enforced" },
  agent_run_trigger_delete:        { resourceType: "trigger",   action: "delete",  status: "enforced" },
  agent_run_trigger_get:           { resourceType: "trigger",   action: "read",    status: "enforced" },
  agent_run_trigger_set:           { resourceType: "trigger",   action: "create",  status: "enforced" },
  agent_run_update:                { resourceType: "agent_run", action: "update",  status: "enforced" },
  agent_runs_stop:                 { resourceType: "agent_run", action: "cancel",  status: "enforced" },

  // ───── apollo (connector_instance) ─────
  apollo_administration_get:     { resourceType: "connector_instance", action: "admin",   status: "enforced" },
  apollo_administration_logging: { resourceType: "connector_instance", action: "admin",   status: "enforced" },
  apollo_jobs_execution_run:     { resourceType: "connector_instance", action: "execute", status: "enforced" },
  apollo_jobs_optimization_run:  { resourceType: "connector_instance", action: "execute", status: "enforced" },
  apollo_people_search:          { resourceType: "connector_instance", action: "execute", status: "enforced" },
  apollo_status:                 { resourceType: "connector_instance", action: "read",    status: "enforced" },
  apollo_validate:               { resourceType: "connector_instance", action: "read",    status: "enforced" },

  // ───── approvals (unified approvals_* over the ApprovalSource registry) ─────
  // COARSE Posture-B boundary class only — real per-source authorization lives in
  // each ApprovalSource's fetch*/actions.decide (the SAME helpers the UI uses).
  // Reuse the agent list/read/share entries (no new registry/drift): the agent
  // creation-request family is the dominant decidable source and its coarse gate
  // is exactly right. list/read are member-passable (member holds
  // agent.read/agent.list) so a non-admin ELIGIBLE viewer clears the boundary and
  // the per-source `appliesTo`/eligibility filters the content; `share`
  // (admin-effect) makes the boundary membership-gate + DEFER decide's real
  // admin/SoD check to the handler.
  approvals_list:   { resourceType: "agent", action: "list",  status: "enforced" },
  approvals_get:    { resourceType: "agent", action: "read",  status: "enforced" },
  approvals_decide: { resourceType: "agent", action: "share", status: "enforced" },

  // ───── assistant MCP surface (cinatra#1037 P5.5) ─────
  // Generalized assistant_send / assistant_thread_* over the STRUCTURED
  // assistant_threads/assistant_turns store (src/lib/assistant-mcp.ts).
  // resourceType "object": these are the registry-driven successors of the
  // chat_thread_* set above (object list/read/create — the SAME class), and a
  // dedicated "assistant" resourceType would add registry pairs with no
  // enforcement delta at the coarse Posture-B boundary. The boundary's W4
  // cannot-express gate additionally captures the three names as surface
  // "assistant" (mcp-boundary.ts — sub-org agent-run OBO ceilings deny
  // fail-closed; org scoping is all the store can express). The REAL
  // authorization is the module's own input-time authorizeAssistantMcpTurn
  // (handle registry resolution + mcp.enabled/restriction target policy + the
  // generalized G2 thread/grant check with sealed-room 404-hide) — all
  // identity from mcpRequestContextStorage, never tool input.
  assistant_send:        { resourceType: "object", action: "create", status: "enforced" },
  assistant_thread_get:  { resourceType: "object", action: "read",   status: "enforced" },
  assistant_thread_list: { resourceType: "object", action: "list",   status: "enforced" },

  // ───── artifact ─────
  artifact_assertion_get:           { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_assertion_list:          { resourceType: "artifact", action: "list",   status: "enforced" },
  artifact_authoring_chain_get:     { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_authoring_emit:          { resourceType: "artifact", action: "create", status: "enforced" },
  artifact_extension_get:           { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_extension_search:        { resourceType: "artifact", action: "list",   status: "enforced" },
  artifact_representation_get:      { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_representation_latest:   { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_representation_list:     { resourceType: "artifact", action: "list",   status: "enforced" },
  // The conversational PULL for lifecycle state (cinatra#2567, epic #2564 S3).
  // Classified on `agent_run`, NOT `artifact`: the authority for both is the
  // producing RUN's read access (`enforceReviewRunAccess(…, "read")`, the same
  // ladder the review surface and the card refetch use), never the artifact's.
  // Both are strictly read-only and return opaque refs, never rows — the card
  // behind a ref re-resolves its own state server-side on every render.
  artifact_review_gate_render:      { resourceType: "agent_run", action: "read",   status: "enforced" },
  artifact_review_gates_list:       { resourceType: "agent_run", action: "list",   status: "enforced" },
  // THE LENT ACTION (cinatra#2932, lifecycle-b W5a) — the ONE lifecycle
  // primitive that RESOLVES an interaction instead of showing it, and the one
  // deliberate exception to the "the model never decides" rule, named here as
  // the rule requires rather than hidden.
  //
  // Classified on `agent_run`/`update` for the same reason the two pulls above
  // are classified on `agent_run`: the authority is the producing RUN's access,
  // enforced by the card's own path (`enforceReviewDecisionAccess` inside
  // `submitReviewDecisionAction` for the review card's Comment/Approve/Reject;
  // `enforceRunAccess(execute) + enforceRunAccess(approveHitl)` inside
  // `approveReviewTaskInternal` for a waiting screen's Continue), never the
  // artifact's. `update` rather than a decide-shaped verb because the kernel's
  // vocabulary has no decide action and the effect is a state change on the run
  // the caller already holds access to.
  //
  // A SECOND, INDEPENDENT AUTHORITY SITS ABOVE THAT ONE. Run access alone is not
  // enough here: the handler additionally requires a server-minted, signed,
  // single-use grant on the request frame naming the person, the message, the
  // ONE bound card and the ONE control — so the model cannot reach this even for
  // a run it could otherwise operate. status enforced.
  lifecycle_bound_card_decide:      { resourceType: "agent_run", action: "update", status: "enforced" },
  // THE ONE NARROW START (cinatra#2935, lifecycle-b W5d) — the widget's
  // replacement for the removed sentence-matcher, classified on the resource it
  // actually creates. The authority is `agent_run`'s own: the handler resolves
  // the person's live standing and hands it to the primitive, which runs
  // `enforceRunAccess(execute)` plus the project binding before the coordinator
  // launches anything. status enforced.
  agent_named_start:                { resourceType: "agent_run", action: "create", status: "enforced" },
  lifecycle_bound_screen_fill:      { resourceType: "agent_run", action: "update", status: "enforced" },
  // artifact_source_* — admin-only ARTIFACT EXTENSION PACKAGE authoring (SDK-P5).
  // DISTINCT from artifact_authoring_emit (an artifact INSTANCE emit,
  // artifact::create). There is no dedicated artifact_extension resourceType (cf.
  // workflow_extension, which pre-existed), so — like the agent path — these map
  // onto the base `artifact` resource: validate = read; write + compile = update
  // (privileged on-disk package mutation/build); publish = create (the closest
  // "materialize a new artifact thing" verb the registry exposes — there is no
  // artifact publish/share action). The TRUE authority boundary for all four is
  // the handler's platform_admin gate, so this kernel mapping is interim/least-
  // privilege within the existing pairs; promote to an artifact_extension::publish
  // boundary if/when non-admin release_manager publish is wanted. status enforced.
  // Row-scope promotion REQUEST (cinatra#1437): opens a pending
  // artifact_promotion_request row for an artifact the caller can READ (the
  // handler's actor-gated `getArtifact` + attributable-user check are the true
  // per-row authority). It never widens the row — the widen happens only via
  // the approvals decide (`approvals_decide` / the inline UI action → the
  // admin-gated PromotionBackend decide). Member-level write: artifact::update
  // (effect write) — requesting is not applying.
  artifact_promote_request:         { resourceType: "artifact", action: "update", status: "enforced" },
  artifact_source_compile:          { resourceType: "artifact", action: "update", status: "enforced" },
  artifact_source_publish:          { resourceType: "artifact", action: "create", status: "enforced" },
  artifact_source_validate:         { resourceType: "artifact", action: "read",   status: "enforced" },
  artifact_source_write:            { resourceType: "artifact", action: "update", status: "enforced" },
  artifacts_get:                    { resourceType: "artifact", action: "read",   status: "enforced" },
  artifacts_list:                   { resourceType: "artifact", action: "list",   status: "enforced" },
  artifacts_tombstone:              { resourceType: "artifact", action: "delete", status: "enforced" },

  // ───── blog (artifact + connector_instance + agent_run) ─────
  blog_connector_list:                       { resourceType: "connector_instance", action: "list",    status: "enforced" },
  blog_media_image_save:                     { resourceType: "artifact",           action: "create",  status: "enforced" },
  blog_media_list:                           { resourceType: "artifact",           action: "list",    status: "enforced" },
  blog_personal_skill_create:                { resourceType: "skill",              action: "create",  status: "enforced" },
  blog_post_generate_cancel:                 { resourceType: "agent_run",          action: "cancel",  status: "enforced" },
  blog_post_generate_start:                  { resourceType: "agent_run",          action: "create",  status: "enforced" },
  blog_post_ideas_generate_cancel:           { resourceType: "agent_run",          action: "cancel",  status: "enforced" },
  blog_post_ideas_generate_start:            { resourceType: "agent_run",          action: "create",  status: "enforced" },
  blog_post_publish_linkedin_cancel:         { resourceType: "agent_run",          action: "cancel",  status: "enforced" },
  blog_post_publish_linkedin_publish:        { resourceType: "agent_run",          action: "create",  status: "enforced" },
  blog_post_publish_linkedin_publish_cancel: { resourceType: "agent_run",          action: "cancel",  status: "enforced" },
  blog_post_publish_linkedin_start:          { resourceType: "agent_run",          action: "create",  status: "enforced" },
  blog_post_publish_linkedin_update:         { resourceType: "agent_run",          action: "update",  status: "enforced" },
  blog_post_publish_wordpress_cancel:        { resourceType: "agent_run",          action: "cancel",  status: "enforced" },
  blog_post_publish_wordpress_delete:        { resourceType: "artifact",           action: "delete",  status: "enforced" },
  blog_post_publish_wordpress_start:         { resourceType: "agent_run",          action: "create",  status: "enforced" },
  blog_post_publish_wordpress_status:        { resourceType: "agent_run",          action: "read",    status: "enforced" },
  blog_post_update:                          { resourceType: "artifact",           action: "update",  status: "enforced" },
  blog_project_create:                       { resourceType: "project",            action: "create",  status: "enforced" },
  blog_project_get:                          { resourceType: "project",            action: "read",    status: "enforced" },
  blog_project_list:                         { resourceType: "project",            action: "list",    status: "enforced" },
  blog_transcripts_list:                     { resourceType: "artifact",           action: "list",    status: "enforced" },
  blog_wordpress_content_convert:            { resourceType: "artifact",           action: "update",  status: "enforced" },

  // ───── chat ─────
  // cinatra#1037 P5.6 PR2 CUTOVER final teardown (owner ruling 2026-07-21): the
  // broad chat_thread_* primitives are RETIRED; only the two narrow external-
  // assistant reply primitives remain.
  // chat_mention_reply: the NARROW mention-reply primitive — append a reply into
  // the mentioned thread + mark the mention handled. Coarse Posture-B class
  // (object::create — a content-write turn), but the REAL authorization is the
  // handler's own mention-audience gate (a transport-verified assistant must hold
  // a 'pending' mention on the exact threadId+messageId; no self-asserted
  // identity).
  chat_mention_reply:   { resourceType: "object",       action: "create", status: "enforced" },
  chat_mentions_poll:   { resourceType: "notification", action: "list",   status: "enforced" },

  // ───── dashboard ─────
  dashboards_archive:         { resourceType: "dashboard", action: "delete", status: "enforced" },
  dashboards_create:          { resourceType: "dashboard", action: "create", status: "enforced" },
  dashboards_cube_chart:      { resourceType: "dashboard", action: "read",   status: "enforced" },
  dashboards_cube_discover:   { resourceType: "dashboard", action: "list",   status: "enforced" },
  dashboards_cube_load:       { resourceType: "dashboard", action: "read",   status: "enforced" },
  dashboards_cube_validate:   { resourceType: "dashboard", action: "read",   status: "enforced" },
  dashboards_get:             { resourceType: "dashboard", action: "read",   status: "enforced" },
  dashboards_list:            { resourceType: "dashboard", action: "list",   status: "enforced" },
  dashboards_publish:         { resourceType: "dashboard", action: "update", status: "enforced" },
  dashboards_update:          { resourceType: "dashboard", action: "update", status: "enforced" },

  // ───── list ─────
  // lists_* MCP primitives retired. Classification stripped so the
  // inventory regenerator drops them and the drift / parity tests pass
  // against the empty registry. Replacements live on the provider-agnostic
  // CRM facade (crm_list_* family in
  // extensions/cinatra-ai/crm-connector/src/mcp/module.ts).

  // ───── entity_contact ─────
  contacts_create:        { resourceType: "entity_contact", action: "create", status: "enforced" },
  contacts_delete:        { resourceType: "entity_contact", action: "delete", status: "enforced" },
  contacts_get:           { resourceType: "entity_contact", action: "read",   status: "enforced" },
  contacts_list:          { resourceType: "entity_contact", action: "list",   status: "enforced" },
  contacts_sources_list:  { resourceType: "entity_contact", action: "list",   status: "enforced" },
  contacts_update:        { resourceType: "entity_contact", action: "update", status: "enforced" },

  // ───── context (artifact) ─────
  context_list_eligible_assertions: { resourceType: "artifact", action: "list", status: "enforced" },
  context_resolve:                  { resourceType: "artifact", action: "read", status: "enforced" },

  // ───── connector inventory (connector_instance) ─────
  // cinatra#2723 — the platform's read-only connector inventory. connector_instance
  // /list (effect read, requiredPermission connector.read) is the same coarse
  // Posture-B class every other connector LIST primitive carries. The REAL
  // authority is per-row: each `nango_connection` row runs through the canonical
  // per-connection `use` gate (decideConnectionUse) before it can be projected,
  // so an unauthorized row never serializes even for a caller who clears this
  // boundary. Classified on connector_instance also keeps the W4 cannot-express
  // posture (an agent-run OBO with a sub-org ceiling denies fail-closed).
  connector_inventory_list: { resourceType: "connector_instance", action: "list", status: "enforced" },

  // ───── crm (connector_instance) ─────
  crm_account_create:        { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_account_get:           { resourceType: "connector_instance", action: "read",    status: "enforced" },
  crm_account_search:        { resourceType: "connector_instance", action: "list",    status: "enforced" },
  crm_account_update:        { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_contact_create:        { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_contact_find_by_email: { resourceType: "connector_instance", action: "read",    status: "enforced" },
  crm_contact_get:           { resourceType: "connector_instance", action: "read",    status: "enforced" },
  crm_contact_search:        { resourceType: "connector_instance", action: "list",    status: "enforced" },
  crm_contact_update:        { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_list_create:           { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_list_get:              { resourceType: "connector_instance", action: "read",    status: "enforced" },
  crm_list_member_add:       { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_list_member_remove:    { resourceType: "connector_instance", action: "execute", status: "enforced" },
  crm_list_members_get:      { resourceType: "connector_instance", action: "read",    status: "enforced" },
  crm_list_search:           { resourceType: "connector_instance", action: "list",    status: "enforced" },

  // ───── drupal (connector_instance) ─────
  drupal_content_editor_run:          { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_instances_list:              { resourceType: "connector_instance", action: "list",    status: "enforced" },
  drupal_node_create_draft_revision:  { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_node_get:                    { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_node_list:                   { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_node_publish:                { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_node_update:                 { resourceType: "connector_instance", action: "execute", status: "enforced" },
  drupal_status:                      { resourceType: "connector_instance", action: "read",    status: "enforced" },

  // ───── email ─────
  email_send: { resourceType: "connector_instance", action: "execute", status: "enforced" },
  // Run-scoped drafts-review persist (#1959) — writes the reviewed per-recipient
  // edits onto the run's own draft-bundle object under respondToHitl (update-tier)
  // run authz; run + declaring package + actor are context-derived.
  email_outreach_initial_drafts_update: { resourceType: "agent_run", action: "update", status: "enforced" },
  // Run-scoped campaign-recipients-review persist (#1960) — persists the reviewed
  // (kept) recipient set onto the run's own recipients bundle object under
  // respondToHitl (update-tier) run authz; run + declaring package + actor are
  // context-derived.
  email_outreach_recipients_update: { resourceType: "agent_run", action: "update", status: "enforced" },
  // Run-scoped test-delivery primitives (#1625). The send performs a
  // mutating outbound send under execute-tier run authz; parse_action is a
  // read-tier deterministic parse of the gate envelope + ledger send-count.
  email_test_delivery_parse_action: { resourceType: "agent_run", action: "read",    status: "enforced" },
  email_test_delivery_run_send:      { resourceType: "agent_run", action: "execute", status: "enforced" },
  // cinatra#4150: the pinned plan of a campaign test send. Sends nothing; under
  // the send's own execute-tier run authz, since a refusal it answers is recorded
  // on the run's test-send ledger exactly as the send records it.
  campaign_test_send_plan:           { resourceType: "agent_run", action: "execute", status: "enforced" },

  // ───── extensions ─────
  extensions_archive:             { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_force_delete:        { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_install:             { resourceType: "extension_registry", action: "install",   status: "enforced" },
  extensions_purge:               { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_purge_execute:       { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_registry_delete:     { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_registry_unpublish:  { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_restore:             { resourceType: "extension_registry", action: "install",   status: "enforced" },
  extensions_search:              { resourceType: "extension_registry", action: "list",      status: "enforced" },
  extensions_uninstall:           { resourceType: "extension_registry", action: "uninstall", status: "enforced" },
  extensions_update:              { resourceType: "extension_registry", action: "install",   status: "enforced" },

  // ───── gmail (connector_instance) ─────
  gmail_aliases_list:    { resourceType: "connector_instance", action: "list",    status: "enforced" },
  gmail_aliases_refresh: { resourceType: "connector_instance", action: "execute", status: "enforced" },
  gmail_email_find_reply:{ resourceType: "connector_instance", action: "execute", status: "enforced" },
  gmail_email_send:      { resourceType: "connector_instance", action: "execute", status: "enforced" },
  gmail_status:          { resourceType: "connector_instance", action: "read",    status: "enforced" },

  // ───── appointment schedules (connector_instance) ─────
  // Renamed with the extraction (cinatra#2367): the tool moved off
  // google-calendar-connector to its own connector. Both primitives are
  // registered by that connector's own MCP module; the add tool moved there
  // from a core bridge (cinatra#4527) — one name, one owner.
  appointment_schedule_add:  { resourceType: "connector_instance", action: "execute", status: "enforced" },
  appointment_schedule_list: { resourceType: "connector_instance", action: "execute", status: "enforced" },

  // ───── linkedin (connector_instance) ─────
  linkedin_accounts_list:     { resourceType: "connector_instance", action: "list",    status: "enforced" },
  linkedin_destinations_list: { resourceType: "connector_instance", action: "list",    status: "enforced" },
  linkedin_post_publish:      { resourceType: "connector_instance", action: "execute", status: "enforced" },
  linkedin_status:            { resourceType: "connector_instance", action: "read",    status: "enforced" },

  // ───── media_feeds (connector_instance) ─────
  media_feed_podcast_list:  { resourceType: "connector_instance", action: "execute", status: "enforced" },
  media_feed_youtube_list:  { resourceType: "connector_instance", action: "execute", status: "enforced" },

  // ───── metric_cost ─────
  // cinatra#1381 (epic #1373) — the memory promotion REQUEST tool. It opens a
  // pending approval and writes nothing to the memory row; the widen happens
  // only at the approvals decide (`approvals_decide` / the inline
  // /notifications action -> the admin-gated PromotionBackend decide). Member-
  // level write on the memory OBJECT: object::update (effect write) —
  // requesting is not applying. The read gate the tool actually runs is
  // `object.read` against the row, inside the shared request service.
  memory_promote_request:     { resourceType: "object", action: "update", status: "enforced" },

  metric_cost_budget_get:     { resourceType: "metric_cost", action: "read", status: "enforced" },
  metric_cost_by_agent:       { resourceType: "metric_cost", action: "read", status: "enforced" },
  metric_cost_by_provider:    { resourceType: "metric_cost", action: "read", status: "enforced" },
  metric_cost_recent_events:  { resourceType: "metric_cost", action: "list", status: "enforced" },
  metric_cost_summary:        { resourceType: "metric_cost", action: "read", status: "enforced" },
  metric_cost_timeseries:     { resourceType: "metric_cost", action: "read", status: "enforced" },

  // ───── metric_usage ─────
  metric_usage_events:  { resourceType: "metric_usage", action: "list", status: "enforced" },
  metric_usage_summary: { resourceType: "metric_usage", action: "read", status: "enforced" },

  // ───── object ─────
  objects_classify:      { resourceType: "object", action: "update", status: "enforced" },
  objects_delete:        { resourceType: "object", action: "delete", status: "enforced" },
  objects_get:           { resourceType: "object", action: "read",   status: "enforced" },
  objects_list:          { resourceType: "object", action: "list",   status: "enforced" },
  objects_save:          { resourceType: "object", action: "create", status: "enforced" },
  objects_types_list:    { resourceType: "object", action: "list",   status: "enforced" },
  objects_update:        { resourceType: "object", action: "update", status: "enforced" },
  // cinatra#1380 (epic #1373) — `memory_recall` is an object LIST read, pinned
  // to `@cinatra-ai/memory:concept`. It is classified here for the same reason
  // every other read is: `enforceMcpBoundary` BLOCKS an unclassified primitive,
  // so this record is what makes the tool reachable at all — and it binds the
  // recall to the same coarse `object/list` boundary `objects_list` answers to,
  // on top of the handler's own org guard, sealed-room gate, actor-scoped SQL
  // ownership filter and per-row `object.read` probe.
  //
  // Deliberately NOT added to the delegated-chat admission table
  // (`CORE_EXACT` in packages/mcp-server/src/capability-plan.ts): admitting a
  // name there is a security decision that WIDENS the injection-hardened chat
  // perimeter, cinatra#1380 does not ask for it, and the perimeter has a
  // non-widening gate that says so. The tool is reachable over the
  // authenticated MCP transport and by authorized direct callers.
  memory_recall:         { resourceType: "object", action: "list",   status: "enforced" },

  // ───── object history / data-safety ─────
  // status:"unenforced" — these defer to per-handler authz (org guard +
  // per-EVENT read redaction + current-actor restore authz + platform_admin
  // on retry), which the coarse boundary gate cannot express. Classifying them
  // (vs leaving them unclassified) is what makes the data-safety MCP surface
  // reachable by authorized direct callers at all (enforceMcpBoundary blocks
  // unclassified primitives) — the change_set_*/object_* primitives must be
  // classified here to be reachable.
  change_set_eligibility_get:                  { resourceType: "object", action: "read",   status: "unenforced" },
  change_set_get:                              { resourceType: "object", action: "read",   status: "unenforced" },
  change_set_list:                             { resourceType: "object", action: "list",   status: "unenforced" },
  change_set_undo:                             { resourceType: "object", action: "update", status: "unenforced" },
  freshness_check_for_change_set:              { resourceType: "object", action: "read",   status: "unenforced" },
  object_history_list:                         { resourceType: "object", action: "read",   status: "unenforced" },
  object_version_restore:                      { resourceType: "object", action: "update", status: "unenforced" },
  remote_effect_attempt_retry:                 { resourceType: "object", action: "update", status: "unenforced" },
  remote_effect_attempts_list_for_change_set:  { resourceType: "object", action: "read",   status: "unenforced" },

  // ───── plane (connector_instance) ─────
  plane_instances_list: { resourceType: "connector_instance", action: "list", status: "enforced" },
  plane_projects_list:  { resourceType: "connector_instance", action: "list", status: "enforced" },
  plane_status:         { resourceType: "connector_instance", action: "read", status: "enforced" },

  // ───── permissions (administration / organization-membership) ─────
  permissions_invitations_cancel:           { resourceType: "administration", action: "update", status: "enforced" },
  permissions_members_invite:               { resourceType: "administration", action: "update", status: "enforced" },
  permissions_members_remove:               { resourceType: "administration", action: "update", status: "enforced" },
  permissions_members_update_role:          { resourceType: "administration", action: "update", status: "enforced" },
  permissions_users_update_platform_role:   { resourceType: "administration", action: "update", status: "enforced" },
  // role_grant CRUD primitives.
  role_grant_grant:                         { resourceType: "administration", action: "update", status: "enforced" },
  role_grant_revoke:                        { resourceType: "administration", action: "update", status: "enforced" },
  role_grant_list:                          { resourceType: "administration", action: "read",   status: "enforced" },

  // ───── project ─────
  project_access_check:                       { resourceType: "project", action: "read",   status: "enforced" },
  project_access_grant:                       { resourceType: "project", action: "update", status: "enforced" },
  project_access_list:                        { resourceType: "project", action: "read",   status: "enforced" },
  project_access_revoke:                      { resourceType: "project", action: "update", status: "enforced" },
  project_agent_template_bindings_create:     { resourceType: "project", action: "update", status: "enforced" },
  project_agent_template_bindings_delete:     { resourceType: "project", action: "update", status: "enforced" },
  project_agent_template_bindings_list:       { resourceType: "project", action: "read",   status: "enforced" },
  project_agent_template_bindings_update:     { resourceType: "project", action: "update", status: "enforced" },
  // Project-manager pilot host tool seam (cinatra#1033 W3). COARSE Posture-B
  // class only — the real authorization (run-token identity + OBO scope-ceiling
  // containment + PM-seat/lease/provider gates) lives in the seam handlers
  // (src/lib/project-seam-mcp.ts) and the composed W2 primitives. instantiate
  // creates the project instance; dispatch advances project execution; tick is
  // a read.
  project_dispatch_worker:                    { resourceType: "project", action: "update", status: "enforced" },
  project_instantiate:                        { resourceType: "project", action: "create", status: "enforced" },
  project_tick_context:                       { resourceType: "project", action: "read",   status: "enforced" },
  projects_archive:                           { resourceType: "project", action: "update", status: "enforced" },
  projects_create:                            { resourceType: "project", action: "create", status: "enforced" },
  projects_get:                               { resourceType: "project", action: "read",   status: "enforced" },
  projects_list:                              { resourceType: "project", action: "list",   status: "enforced" },
  projects_unarchive:                         { resourceType: "project", action: "update", status: "enforced" },
  projects_update:                            { resourceType: "project", action: "update", status: "enforced" },

  // ───── release_workflow (workflow / workflow_draft / workflow_template) ─────
  workflow_cascade_preview:    { resourceType: "workflow_draft",    action: "read",    status: "enforced" },
  workflow_copy:               { resourceType: "workflow",          action: "create",  status: "enforced" },
  workflow_draft_create:       { resourceType: "workflow_draft",    action: "write",   status: "enforced" },
  workflow_draft_get:          { resourceType: "workflow_draft",    action: "read",    status: "enforced" },
  workflow_draft_list:         { resourceType: "workflow_draft",    action: "read",    status: "enforced" },
  workflow_draft_update:       { resourceType: "workflow_draft",    action: "update",  status: "enforced" },
  workflow_preview:            { resourceType: "workflow_draft",    action: "read",    status: "enforced" },
  workflow_save_as_template:   { resourceType: "workflow_template", action: "create",  status: "enforced" },
  // workflow_source_* — admin-only WORKFLOW EXTENSION PACKAGE authoring (SDK-P5).
  // Mirror of agent_source_* but classified against the dedicated
  // workflow_extension resourceType where one exists: validate = a read of the
  // package's BPMN sidecar; publish = the registered workflow_extension.publish
  // capability (admin / release_manager). write + compile are privileged on-disk
  // package mutation/build — workflow_extension has no write/update action, so
  // they map to the closest registered pair, workflow.update (NOT a runtime
  // workflow-row edit; least-privilege within the registry's existing pairs).
  workflow_source_compile:     { resourceType: "workflow",           action: "update",  status: "enforced" },
  workflow_source_publish:     { resourceType: "workflow_extension", action: "publish", status: "enforced" },
  workflow_source_validate:    { resourceType: "workflow_extension", action: "read",    status: "enforced" },
  workflow_source_write:       { resourceType: "workflow",           action: "update",  status: "enforced" },
  workflow_status_get:         { resourceType: "workflow",          action: "read",    status: "enforced" },
  workflow_status_list:        { resourceType: "workflow",          action: "list",    status: "enforced" },
  workflow_artifacts_list:     { resourceType: "workflow",          action: "read",    status: "enforced" },
  workflow_template_instantiate: { resourceType: "workflow",        action: "create",  status: "enforced" },
  workflow_template_list:      { resourceType: "workflow_template", action: "list",    status: "enforced" },
  workflow_template_get:       { resourceType: "workflow_template", action: "read",    status: "enforced" },
  workflow_validate:           { resourceType: "workflow_draft",    action: "read",    status: "enforced" },

  // ───── skill ─────
  // skill_source_* — admin-only SKILL EXTENSION PACKAGE authoring (SDK-P5).
  // DISTINCT from the skills_* mutations below: skills_personal_upsert /
  // skills_installed_upsert mutate a skill ROW (skill::update), and
  // skills_packages_install* INSTALLS a published package (skill::install). These
  // author/publish a reusable skill TYPE PACKAGE. No dedicated skill_extension
  // resourceType exists, so — like the agent/artifact paths — they map onto the
  // base `skill` resource: validate = read; write + compile = update (privileged
  // on-disk package mutation/build, the SAME pair as the install/upsert row
  // mutations — a precision overlap, not an access bug: the platform_admin
  // handler gate is the TRUE boundary); publish = create (no skill publish/share
  // action exists). Interim/least-privilege; promote to skill_extension::publish
  // if non-admin release_manager publish is later wanted. status enforced.
  skill_source_compile:                       { resourceType: "skill", action: "update",  status: "enforced" },
  skill_source_publish:                       { resourceType: "skill", action: "create",  status: "enforced" },
  skill_source_validate:                      { resourceType: "skill", action: "read",    status: "enforced" },
  skill_source_write:                         { resourceType: "skill", action: "update",  status: "enforced" },
  skills_catalog_list:                        { resourceType: "skill", action: "list",    status: "enforced" },
  skills_installed_get:                       { resourceType: "skill", action: "read",    status: "enforced" },
  skills_installed_list:                      { resourceType: "skill", action: "list",    status: "enforced" },
  skills_installed_resolve_for_agent:         { resourceType: "skill", action: "read",    status: "enforced" },
  skills_installed_upsert:                    { resourceType: "skill", action: "update",  status: "enforced" },
  skills_library_list:                        { resourceType: "skill", action: "list",    status: "enforced" },
  skills_match_batch_cancel:                  { resourceType: "skill", action: "execute", status: "enforced" },
  skills_match_batch_run_now:                 { resourceType: "skill", action: "execute", status: "enforced" },
  skills_match_evaluate_pair:                 { resourceType: "skill", action: "execute", status: "enforced" },
  skills_match_schedule_get:                  { resourceType: "skill", action: "read",    status: "enforced" },
  skills_match_schedule_set:                  { resourceType: "skill", action: "update",  status: "enforced" },
  skills_matches_refresh:                     { resourceType: "skill", action: "execute", status: "enforced" },
  skills_packages_install_from_github:        { resourceType: "skill", action: "install", status: "enforced" },
  skills_packages_list:                       { resourceType: "skill", action: "list",    status: "enforced" },
  skills_packages_uninstall:                  { resourceType: "skill", action: "uninstall", status: "enforced" },
  skills_personal_delete:                     { resourceType: "skill", action: "delete",  status: "enforced" },
  skills_personal_get:                        { resourceType: "skill", action: "read",    status: "enforced" },
  skills_personal_list:                       { resourceType: "skill", action: "list",    status: "enforced" },
  skills_personal_list_for_agent:             { resourceType: "skill", action: "list",    status: "enforced" },
  skills_personal_skill_create_or_update:     { resourceType: "skill", action: "update",  status: "enforced" },
  skills_personal_upsert:                     { resourceType: "skill", action: "update",  status: "enforced" },
  // Request-aware recommendation (#2041 S3): advisory, read-only ranking of an
  // agent's skills for THIS task. Same read class as skills_installed_resolve_for_agent
  // — boundary enforces skill.read (member-passable), fail-closed for a no-skill.read actor.
  skills_recommend_for_task:                  { resourceType: "skill", action: "read",    status: "enforced" },

  // ───── social_media ─────
  social_media_publish: { resourceType: "connector_instance", action: "execute", status: "enforced" },

  // ───── trigger ─────
  trigger_config_delete: { resourceType: "trigger", action: "delete", status: "enforced" },
  trigger_config_get:    { resourceType: "trigger", action: "read",   status: "enforced" },
  trigger_config_set:    { resourceType: "trigger", action: "create", status: "enforced" },

  // ───── twenty (connector_instance) ─────
  twenty_instances_list: { resourceType: "connector_instance", action: "list", status: "enforced" },
  twenty_status:         { resourceType: "connector_instance", action: "read", status: "enforced" },

  // ───── verification (agent_run) ─────
  // The verification reading for a reviewed artifact, rendered into a
  // conversation as an advisory lifecycle card (cinatra#2567, epic #2564 S3).
  // Same authority as its review sibling above: the producing RUN's read
  // access. Read-only and ref-only; the card carries no decision axis at all.
  verification_record_render: { resourceType: "agent_run", action: "read", status: "enforced" },
  // cinatra#2569 (epic #2564 S5) — the schedule PROPOSAL producer. Classified
  // READ because that is what it does: it mints a card from a template the
  // caller may already reach and writes nothing. The WRITE half of scheduling
  // (confirmScheduleProposal) is a browser session action, not an MCP
  // primitive, so it has no inventory entry here by design.
  schedule_proposal_render: { resourceType: "agent_run", action: "read", status: "enforced" },

  // ───── wordpress (connector_instance) ─────
  wordpress_content_editor_run:    { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_instances_list:        { resourceType: "connector_instance", action: "list",    status: "enforced" },
  wordpress_media_upload:          { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_pages_list:            { resourceType: "connector_instance", action: "list",    status: "enforced" },
  wordpress_post_create_draft:     { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_post_delete:           { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_post_get:              { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_post_get_latest:       { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_post_status:           { resourceType: "connector_instance", action: "read",    status: "enforced" },
  wordpress_post_update:           { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_post_update_meta:      { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_posts_list:            { resourceType: "connector_instance", action: "list",    status: "enforced" },
  // ───── wordpress governed invoker primitives (cinatra#2017 S2) ─────
  // Both classify connector_instance/execute (§2.8). This is the STATIC boundary
  // classification (keeps connector_instance W4 cannot-express) — orthogonal to
  // the RUNTIME per-instance USE gate the invoker runs (B2). Ship-dark: delegated
  // chat/widget deny-by-default keeps them off every live perimeter until S7.
  wordpress_site_tool_call:        { resourceType: "connector_instance", action: "execute", status: "enforced" },
  // cinatra#3745: the connector splits the proxy. `wordpress_site_tool_call`
  // forwards reads only; every other ability goes through the write tool,
  // classified the same way. Its registration declares `outward`, so on an
  // agent run's frame the boundary holds it for the person's recorded decision.
  wordpress_site_tool_write:       { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_site_tools_list:       { resourceType: "connector_instance", action: "execute", status: "enforced" },
  wordpress_status:                { resourceType: "connector_instance", action: "read",    status: "enforced" },
};

export function lookupPrimitiveClassification(name: string): PrimitiveClassification | undefined {
  return PRIMITIVE_CLASSIFICATIONS[name];
}

// ---------------------------------------------------------------------------
// PASSTHROUGH CLASSIFICATIONS (cinatra#4895) — the inventory rows whose road is
// "passthrough": every name the deterministic passthrough route
// (src/app/api/agents/passthrough/route.ts) admits. The route admits them by
// its allow list, the bridge token and the proven run; the MCP boundary does
// not run on that road. So this map is SEPARATE from PRIMITIVE_CLASSIFICATIONS
// and nothing at the MCP boundary reads it.
//   - "passthrough_route": the route dispatches the name to its own scoped
//     implementation; the resource and action are what that implementation does.
//   - "host_handler_via_passthrough": the route calls the same host handler the
//     MCP road registers, as the proven run's actor and without the MCP
//     boundary; the handler's own authorization applies. Its resource and action
//     are read from the name's host classification, never copied.
// KEEP ALPHABETICAL by key.
// ---------------------------------------------------------------------------

export type PassthroughToolClassification = {
  resourceType: ResourceType;
  action: Action;
  /** Where the tool is enforced on this road (see above); never the MCP boundary. */
  status: "passthrough_route" | "host_handler_via_passthrough";
};

/**
 * A name the route forwards to its host handler: the host classification's
 * resource and action. Only an OWN entry of the host map counts: an inherited
 * key (`constructor`, `toString`, `__proto__`) is no host classification.
 */
export function viaHostHandler(name: string): PassthroughToolClassification {
  const host = Object.hasOwn(PRIMITIVE_CLASSIFICATIONS, name) ? PRIMITIVE_CLASSIFICATIONS[name] : undefined;
  return {
    resourceType: host?.resourceType as ResourceType,
    action: host?.action as Action,
    status: "host_handler_via_passthrough",
  };
}

export const PASSTHROUGH_TOOL_CLASSIFICATIONS: Record<string, PassthroughToolClassification> = {
  agent_run_hitl_prompts_exclude: viaHostHandler("agent_run_hitl_prompts_exclude"),
  agent_run_hitl_prompts_list: viaHostHandler("agent_run_hitl_prompts_list"),
  artifact_content_read:   { resourceType: "artifact",  action: "read",    status: "passthrough_route" },
  artifact_image_generate: { resourceType: "artifact",  action: "create",  status: "passthrough_route" },
  artifact_materialize:    { resourceType: "artifact",  action: "create",  status: "passthrough_route" },
  artifact_page_capture:   { resourceType: "artifact",  action: "create",  status: "passthrough_route" },
  // The route's own scoped reads (extension-scoped-tools.ts → extension-artifact-reads.ts),
  // limited to the artifact types the calling extension declares.
  artifacts_get:           { resourceType: "artifact",  action: "read",    status: "passthrough_route" },
  artifacts_list:          { resourceType: "artifact",  action: "list",    status: "passthrough_route" },
  campaign_test_send_plan: viaHostHandler("campaign_test_send_plan"),
  // The route's own branch (run-dashboard-create.ts) calls the host dashboards_create handler.
  dashboards_create: viaHostHandler("dashboards_create"),
  email_outreach_initial_drafts_update: viaHostHandler("email_outreach_initial_drafts_update"),
  email_outreach_recipients_update: viaHostHandler("email_outreach_recipients_update"),
  email_test_delivery_parse_action: viaHostHandler("email_test_delivery_parse_action"),
  email_test_delivery_run_send: viaHostHandler("email_test_delivery_run_send"),
  extension_data:          { resourceType: "agent_run", action: "execute", status: "passthrough_route" },
  extension_tool:          { resourceType: "agent_run", action: "execute", status: "passthrough_route" },
  objects_classify: viaHostHandler("objects_classify"),
  // The route's own scoped read (extension-scoped-tools.ts → extension-objects-port.ts):
  // one object of the proven run's lineage, as a module's objects port reads it.
  objects_read:            { resourceType: "object",    action: "read",    status: "passthrough_route" },
  objects_save: viaHostHandler("objects_save"),
  objects_update: viaHostHandler("objects_update"),
  run_folder_list:         { resourceType: "agent_run", action: "read",    status: "passthrough_route" },
  run_folder_read:         { resourceType: "agent_run", action: "read",    status: "passthrough_route" },
  run_folder_write:        { resourceType: "agent_run", action: "update",  status: "passthrough_route" },
  // A flow step's stated refusal (extension-scoped-tools.ts): it reads and writes
  // nothing and acts only inside the bound run's execution, as extension_tool does.
  run_refuse:              { resourceType: "agent_run", action: "execute", status: "passthrough_route" },
  trigger_config_set: viaHostHandler("trigger_config_set"),
};

/**
 * The outward tools three audit checks go by (cinatra#6473): the publishing-step check, the input-step check and the
 * decision-road check (outward-tool-publishing-step-gate.mjs, input-step-before-outward-step-gate.mjs,
 * outward-call-decision-road-gate.mjs) read these names from this file's syntax tree. The product reads no such list:
 * whether a tool acts outward is what its own registration states (`outward`). These are the names the MCP boundary
 * held when it still decided by name; src/lib/authz/__tests__/send-tools-carry-recorded-decision.test.ts holds the
 * list equal to the tools it proves are held. Next stage: the checks read the registrations, and this file goes.
 */
export const OUTWARD_EFFECT_TOOL_NAMES = new Set([
  // Messages: a mail through a connected mailbox, an invitation.
  "email_send",
  "gmail_email_send",
  "permissions_members_invite",
  // Publishing: posts and packages.
  "linkedin_post_publish",
  "agent_registry_publish",
  "agent_source_publish",
  "artifact_source_publish",
  "skill_source_publish",
  // Publishing: an agent package through a creation request.
  "agent_creation_request_propose",
  "agent_creation_request_decide",
  "agent_creation_request_retry_publish",
  // An answer to a person's pending gate in a run.
  "agent_run_resume",
  // A person's decision on an approval at its source.
  "approvals_decide",
]);

// The Cinatra assistant's in-code sidecar values (cinatra-ai/cinatra#1037 P2a),
// in a leaf module of their own (cinatra#1927 step 3b): the boot registration
// (`assistant-agent-registration.ts`, reached from every route through
// `auth.ts`) seeds the template from `cinatraAssistantConfig` and must not
// reach the runtime-config seam, which loads the skills resolver.
// `cinatra-assistant-config.ts` re-exports everything here; read it there.

import { assistantConfigSchema, type AssistantConfig } from "@/lib/assistant-config";

// The chat guidance is delivered as four consolidated router bundles (the
// assistant-skills S3 fold, cinatra#2090): each slug below is the single
// router SKILL.md of one successor `kind:"skill"` extension, and the absorbed
// sub-skill bodies ride as `references/*.md` beside the router, read on demand
// via the shell tool (one hop). The core skill (`chat-assistant-core`, first)
// is the always-loaded system prompt. Order is load-bearing: skillBundle[0]
// is the system skill. This IS the former `CHAT_SKILL_SLUGS`.
//
// cinatra#6322: the extension-authoring router left this bundle. The chat does
// not draft a new agent; its part (recognise the request, confirm it, hand it
// to the author agent) is in the core skill, and the drafting knowledge is the
// skill package the author agent declares as its dependency.
//
// SIZE CONTRACT (#2188 merge-safety): keep this bundle at 4 slugs — at most 7.
// The typed injection contract caps the resolved set at 8 INCLUDING the
// personal delta, so 4 + delta = 5 ≤ 8 never truncates; a bundle larger than
// 7 would let the cap silently drop assistant skills again. Pinned by
// cinatra-assistant-config.test.ts.
export const CINATRA_ASSISTANT_SKILL_BUNDLE = [
  "chat-assistant-core",
  "chat-automation-authoring",
  "company-research",
  "blog-content",
] as const;

// The Cinatra assistant's persona / conversational identity. Byte-identical to
// the former inline fallback in `loadSystemPrompt` — used only when the
// `chat-assistant-core` SKILL.md body is unresolvable from both the catalog and
// disk. The normal path still loads the live skill body verbatim.
export const CINATRA_ASSISTANT_PERSONA = [
  "You are the Cinatra AI assistant.",
  "You help users orchestrate agents, workflows, data, and content across Cinatra, The Open Source Agentic Teams Workspace.",
  "Be concise. Lead with answers. Use tables for data. Never repeat what the user said.",
].join("\n");

/**
 * The Cinatra assistant's validated sidecar. Parsed through the P1 schema so it
 * can never drift from the persisted contract (applies the same defaults a
 * stored row would get). Freezing it through the schema also asserts, at module
 * load, that the reference config is a VALID assistant sidecar.
 */
export const cinatraAssistantConfig: AssistantConfig = assistantConfigSchema.parse({
  persona: CINATRA_ASSISTANT_PERSONA,
  skillBundle: [...CINATRA_ASSISTANT_SKILL_BUNDLE],
  allowedTools: [],
  allowedAgents: [],
  modelPrefs: {},
});

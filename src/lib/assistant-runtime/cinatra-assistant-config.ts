// The Cinatra assistant's reference `assistant_config` (cinatra-ai/cinatra#1037
// P2a). This is the FIRST assistant instance and the runtime-parity reference:
// the extracted `runAssistantTurn`, given the runtime config built here, must
// behave byte-for-byte like the pre-extraction `runChatTurn` on every covered
// path (see cinatra-parity.test.ts).
//
// The sidecar values (in ./cinatra-assistant-sidecar, re-exported here) are
// exactly the former hardcoded runner constants,
// re-expressed as an `AssistantConfig` (validated against the P1 schema):
//   - skillBundle       == the former CHAT_SKILL_SLUGS (order preserved;
//                          chat-assistant-core is skillBundle[0] → the system skill)
//   - persona           == the former inline 3-line system-prompt fallback
//   - allowedTools/Agents== [] (no restriction beyond platform policy — parity)
//   - modelPrefs        == {} (platform default adapter resolution — parity)
//
// The chat-assistant-core bundle stays the Cinatra assistant's reference
// `assistant_config` per the epic (#1037). When P1's "register Cinatra as the
// first assistant agent" bootstrap persists a real `agent_templates` row, this
// object is the config it seeds; until then it is the runtime's in-code default.

import type { AssistantConfig } from "@/lib/assistant-config";
import { BUILTIN_ASSISTANT_ALIAS } from "@/lib/assistant-registry-schema";
import {
  BUILT_IN_ASSISTANT,
  buildAssistantRuntimeConfig,
  type AssistantRuntimeConfig,
} from "./ports";
import { cinatraAssistantConfig } from "./cinatra-assistant-sidecar";

// The sidecar values (skill bundle, persona, validated config) live in a leaf
// module that the boot registration imports without reaching this seam.
export {
  CINATRA_ASSISTANT_PERSONA,
  CINATRA_ASSISTANT_SKILL_BUNDLE,
  cinatraAssistantConfig,
} from "./cinatra-assistant-sidecar";

// The skill-id namespace for the Cinatra chat sub-skills (an auth-policy
// boundary). Was the literal `@cinatra-ai/chat:` prefix in the runner.
export const CINATRA_ASSISTANT_SKILL_NAMESPACE = "@cinatra-ai/chat";

/**
 * The runtime config the extracted runtime consumes for the Cinatra assistant —
 * the parity reference. `maxToolRounds: 24` and the `@cinatra-ai/chat` namespace
 * reproduce the former `MAX_TOOL_ROUNDS` / `CHAT_SKILL_IDS` / `CHAT_SYSTEM_SKILL_ID`
 * constants exactly.
 */
export function buildCinatraAssistantRuntimeConfig(): AssistantRuntimeConfig {
  return buildCinatraRuntimeConfigFrom(cinatraAssistantConfig);
}

function buildCinatraRuntimeConfigFrom(config: AssistantConfig): AssistantRuntimeConfig {
  return buildAssistantRuntimeConfig(config, {
    assistant: BUILT_IN_ASSISTANT,
    assistantPackageName: BUILTIN_ASSISTANT_ALIAS.packageName,
    skillIdNamespace: CINATRA_ASSISTANT_SKILL_NAMESPACE,
    maxToolRounds: 24,
  });
}

// The bundle's size contract (see CINATRA_ASSISTANT_SKILL_BUNDLE), applied to
// a declared list: more than 7 required
// skills would let the injection cap (8 incl. the personal delta) silently
// drop assistant skills.
const MAX_DECLARED_ASSISTANT_SKILLS = 7;

type DeclaredSkillSlugs = { ok: true; slugs: string[] } | { ok: false; log: string | null };

/**
 * The skill slugs the assistant's package declares, as skill dependencies, in
 * declared order (cinatra#1927 step 3b). The package is named by the existing
 * host constant; core names no skill package.
 *
 * Called only for a package core requires. `ok:false, log:null` is "the
 * package is not installed", which stays silent. Every other refusal carries one log line. The
 * resolver is loaded lazily, the way the artifact surfaces load it.
 */
async function readDeclaredAssistantSkillSlugs(): Promise<DeclaredSkillSlugs> {
  const { resolveDeclaredSkillEdgesForPackage } = await import("@cinatra-ai/skills");
  // Only the copy in the bundled root may set the list: a package of the same
  // name in the install mount (an upload) is not read and does not count.
  const outcome = await resolveDeclaredSkillEdgesForPackage(BUILTIN_ASSISTANT_ALIAS.packageName, {
    consumerRoot: "bundled",
  });
  if (!outcome.ok) {
    // The resolver joins "not found" and "ambiguous" in one token; both keep
    // the in-code bundle, and the not-found case must stay silent.
    if (outcome.reason === "consumer-not-found-or-ambiguous") return { ok: false, log: null };
    return { ok: false, log: `assistant package: ${outcome.reason}` };
  }
  const failed = outcome.edges.flatMap((edge) => (edge.ok ? [] : [`${edge.packageName} (${edge.reason})`]));
  if (failed.length > 0) return { ok: false, log: `failed skill dependencies: ${failed.join(", ")}` };

  const skillIds = outcome.edges.flatMap((edge) => (edge.ok ? edge.bundles.map((b) => b.skillId) : []));
  if (skillIds.length === 0) return { ok: false, log: "no declared skill dependency" };
  if (skillIds.length > MAX_DECLARED_ASSISTANT_SKILLS) {
    return { ok: false, log: `${skillIds.length} skills, more than ${MAX_DECLARED_ASSISTANT_SKILLS}` };
  }
  // The id is the resolver's own derived registration id, so stored
  // assignments and the read rule keep their keys. Only ids under the
  // assistant's namespace can be built (and read) as today's ids.
  const prefix = `${CINATRA_ASSISTANT_SKILL_NAMESPACE}:`;
  const foreign = skillIds.filter((id) => !id.startsWith(prefix) || id.length === prefix.length);
  if (foreign.length > 0) return { ok: false, log: `skill ids outside ${prefix}: ${foreign.join(", ")}` };
  return { ok: true, slugs: skillIds.map((id) => id.slice(prefix.length)) };
}

/**
 * Is the assistant's package one that core itself requires (a host-declared
 * system extension)? An in-memory answer: the set is read from the root
 * package.json once, at the inventory module's load.
 */
async function isAssistantPackageRequiredByCore(): Promise<boolean> {
  const { isSystemExtension } = await import("@cinatra-ai/extensions/system-extension-inventory");
  return isSystemExtension(BUILTIN_ASSISTANT_ALIAS.packageName);
}

/**
 * THE ONE SEAM through which every caller obtains the Cinatra assistant's
 * runtime config (cinatra#1927). No module other than this one calls
 * `buildCinatraAssistantRuntimeConfig()` (pinned by
 * cinatra-assistant-runtime-config-seam.test.ts).
 *
 * The skill list comes from the skill packages the assistant's package
 * declares as dependencies, when core requires that package (see
 * `isAssistantPackageRequiredByCore`), it is installed and every one of them
 * resolves: the resolved ids in declared order, the first is the system skill.
 * Otherwise it is the in-code `CINATRA_ASSISTANT_SKILL_BUNDLE` as a whole,
 * never a mix: silently when the package is not required or not installed,
 * with one log line in every other case (a broken package must not take the
 * assistant down nor run it with a partial skill list). Both are built by the
 * same builder, so persona, namespace and tool rounds are the same, and every
 * call returns a new object. A package core does not require costs one
 * in-memory membership check; only a required one is resolved, and that is
 * not cached (the resolver has no install/uninstall invalidation hook), so an
 * install or uninstall shows at the next call. It takes no
 * parameter: one caller must never get a narrower world than another
 * (cinatra#3487).
 */
export async function getCinatraAssistantRuntimeConfig(): Promise<AssistantRuntimeConfig> {
  let declared: DeclaredSkillSlugs;
  try {
    // TRUST FIRST, and cheap: a declared list is honoured only from the
    // assistant package when core itself requires it, i.e. a member of the
    // host-owned `cinatra.systemExtensions` set (read once per process; it is
    // a subset of `cinatra.extensions`, which the required lock pins by commit
    // and tree digest). A package that merely CALLS itself by that name (an
    // upload, an unsigned agent package) is not in the set and is ignored, the
    // same as "not installed": no disk scan, no database read, no log line
    // (knowing that such a package IS installed would need the scan).
    if (!(await isAssistantPackageRequiredByCore())) return buildCinatraAssistantRuntimeConfig();
    declared = await readDeclaredAssistantSkillSlugs();
  } catch (err) {
    declared = { ok: false, log: `skill dependency read failed: ${(err as Error)?.message ?? String(err)}` };
  }
  if (!declared.ok) {
    if (declared.log !== null) {
      console.warn(`[cinatra-assistant] in-code skill bundle kept; ${declared.log}`);
    }
    return buildCinatraAssistantRuntimeConfig();
  }
  return buildCinatraRuntimeConfigFrom({ ...cinatraAssistantConfig, skillBundle: declared.slugs });
}

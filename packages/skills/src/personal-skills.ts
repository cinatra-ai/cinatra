import { resolveConfiguredLlmRuntime, runResolvedDeterministicLlmTask, parseStructuredJson } from "@cinatra-ai/llm";
// Personal-skill authoring uses the installed-agents reader so users can
// only attach personal skills to actual installed agents, not workspace
// packages. `selectAttachableAgents` additionally drops internal `system-*`
// runtime templates, which are not user-facing attach targets.
import {
  getAssignedSkillIdsForAgent,
  readAgentsForSkillMatching,
} from "@/lib/agents-store";
import { resolveCanonicalAgentPackage } from "./agent-package-resolver";
import { selectAttachableAgents } from "./attachable-agents";
import type { CampaignStore } from "@/lib/types";
// SavedDraftUpdatePrompt is only used locally in this file.
type SavedDraftUpdatePrompt = {
  id: string;
  kind: "initial" | "follow_up";
  prompt: string;
  savedAt: string;
};
import { getInstalledSkillById, listInstalledSkills } from "./skills-registry";
import { getCustomSkillForAgent, listCustomSkills, listCustomSkillsForAgent, upsertCustomSkill, upsertSkill, resolveCustomSkillOwner, getAgentOwnership } from "./skills-store";

// Re-export the dev-bypass constant via the barrel form so static analysis
// correctly classifies this file as having no production references to
// LOCAL_USER_ID outside guarded blocks.
export { LOCAL_USER_ID } from "./constants";

type PersonalSkillResponse = {
  name?: string;
  description?: string;
  content?: string;
};

function injectBasedOnFrontmatter(content: string, basedOnIds: string[]): string {
  if (basedOnIds.length === 0) return content;

  const yamlList = basedOnIds.map((id) => `  - "${id}"`).join("\n");
  const basedOnBlock = `based_on:\n${yamlList}`;

  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (frontmatterMatch) {
    const frontmatterBody = frontmatterMatch[1];
    // Match an existing based_on block (key + its list items, until next non-indented line)
    const existingBlockRe = /(^|\n)based_on:\s*\n((?:[ \t]+-[ \t]+.*(?:\n|$))*)/;
    const updatedBody = existingBlockRe.test(frontmatterBody)
      ? frontmatterBody.replace(existingBlockRe, `$1${basedOnBlock}\n`)
      : `${frontmatterBody}\n${basedOnBlock}`;
    return `${content.slice(0, frontmatterMatch.index)}---\n${updatedBody}\n---\n${content.slice(frontmatterMatch[0].length)}`;
  }

  // No frontmatter at all — prepend a minimal one.
  return `---\n${basedOnBlock}\n---\n${content}`;
}

function syncSkillContentName(content: string, desiredName: string) {
  const normalizedName = desiredName.trim();
  if (!normalizedName) {
    return content;
  }

  const displayNameLine = `display_name: ${normalizedName}`;
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
  let nextContent = content;

  if (frontmatterMatch) {
    const frontmatterBody = frontmatterMatch[1];
    const updatedFrontmatterBody = /(^|\n)display_name:\s*.*?(?=\n|$)/.test(frontmatterBody)
      ? frontmatterBody.replace(/(^|\n)display_name:\s*.*?(?=\n|$)/, `$1${displayNameLine}`)
      : `${frontmatterBody}\n${displayNameLine}`;
    nextContent = `${content.slice(0, frontmatterMatch.index)}---\n${updatedFrontmatterBody}\n---\n${content.slice(frontmatterMatch[0].length)}`;
  }

  if (/^#\s+/m.test(nextContent)) {
    nextContent = nextContent.replace(/^#\s+.*$/m, `# ${normalizedName}`);
  }

  return nextContent;
}

function extractPersonalSkillResponse(value: unknown): PersonalSkillResponse | null {
  if (!value) {
    return null;
  }

  if (typeof value === "string") {
    return parseStructuredJson<PersonalSkillResponse>(value);
  }

  if (typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const directName = typeof record.name === "string" ? record.name.trim() : "";
  const directDescription = typeof record.description === "string" ? record.description.trim() : "";
  const directContent = typeof record.content === "string" ? record.content.trim() : "";

  if (directContent) {
    return {
      name: directName || undefined,
      description: directDescription || undefined,
      content: directContent,
    };
  }

  const nestedKeys = ["output_parsed", "json", "response", "result", "data"];
  for (const key of nestedKeys) {
    const nested = extractPersonalSkillResponse(record[key]);
    if (nested?.content?.trim()) {
      return nested;
    }
  }

  const output = record.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      const nested = extractPersonalSkillResponse(item);
      if (nested?.content?.trim()) {
        return nested;
      }
    }
  }

  const content = record.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const nested = extractPersonalSkillResponse(item);
      if (nested?.content?.trim()) {
        return nested;
      }
    }
  }

  for (const nestedValue of Object.values(record)) {
    const nested = extractPersonalSkillResponse(nestedValue);
    if (nested?.content?.trim()) {
      return nested;
    }
  }

  return null;
}

export async function getCustomSkillForCurrentUserAndAgent(
  agentId: string,
  ownerUserId?: string,
) {
  let resolved = ownerUserId;
  if (!resolved) {
    if (process.env.BETTER_AUTH_DEV_BYPASS === "true") {
      const constants = await import("./constants");
      resolved = constants.LOCAL_USER_ID;
    } else {
      throw new Error(
        "getCustomSkillForCurrentUserAndAgent: ownerUserId is required.",
      );
    }
  }
  return (
    (await getCustomSkillForAgent({ ownerUserId: resolved, agentId })) ??
    (await getSkillSavedUnderFullPackageName(resolved, agentId))
  );
}

/**
 * A step names its agent by the bare package slug; the run-completion autosave
 * stores a person's skill under the agent's full package name (cinatra#6807).
 * The slug finds that skill only through the ONE installed package it names. If
 * two installed packages share it, or the installed agents cannot all be read,
 * it names none, and no skill is returned. A skill of a package that is no
 * longer installed is not returned to another package with the same slug.
 */
async function getSkillSavedUnderFullPackageName(ownerUserId: string, slug: string) {
  if (slug.includes("/")) return null;
  const saved = (await listCustomSkills(ownerUserId)).filter((skill) => skill.agentId?.includes("/"));
  if (saved.length === 0) return null;
  const agent = await resolveCanonicalAgentPackage(slug, {
    readAgents: () => readAgentsForSkillMatching({ throwOnError: true }),
  });
  return agent.ok ? (saved.find((skill) => skill.agentId === agent.packageName) ?? null) : null;
}

/** A package name names the agent of that very package id; a name without a scope names an agent id. */
function isNamedAgent(agent: { id: string; packageId: string }, name: string) {
  return name.includes("/") ? agent.packageId === name : agent.id === name;
}

/** The id the skills page saves this package's skill under, when that id is this package's alone. */
async function pageSkillKeyFor(packageName: string) {
  if (!packageName.includes("/")) return null;
  // An unreadable installed list names no agent: the autosave then saves beside the page's skill.
  const agents = await readAgentsForSkillMatching({ throwOnError: true }).catch(() => []);
  const own = agents.find((agent) => agent.packageId === packageName);
  return own && agents.filter((agent) => agent.id === own.id).length === 1 ? own.id : null;
}

/**
 * The skill the person made on the skills page for this package's agent, which
 * an autosave updates instead of adding a second one. Only one that its owner
 * alone reads is taken.
 */
async function getPageSkillForAutosave(packageName: string, ownerUserId: string) {
  const key = await pageSkillKeyFor(packageName);
  if (!key) return null;
  const skill = await getCustomSkillForAgent({ ownerUserId, agentId: key });
  return skill && (await isReadByItsOwnerOnly(skill, ownerUserId)) ? skill : null;
}

/**
 * The write's own check of what was decided before the model call: the slug
 * still names only the run's agent (read just before the write; the installed
 * agents are not one table), and, under the catalog's lock, the skill is the row
 * that was read and is still read by its owner alone.
 */
async function guardPageSkillWrite(
  packageName: string,
  ownerUserId: string,
  read: NonNullable<Awaited<ReturnType<typeof getCustomSkillForAgent>>>,
) {
  const { PRIVATE_SKILL_CHANGED } = await import("./skill-packages");
  if ((await pageSkillKeyFor(packageName)) !== (read.agentId ?? "")) throw new Error(PRIVATE_SKILL_CHANGED);
  return guardPrivateSkillWrite(ownerUserId, read);
}

async function guardPrivateSkillWrite(
  ownerUserId: string,
  read: NonNullable<Awaited<ReturnType<typeof getCustomSkillForAgent>>>,
  automaticSave = false,
) {
  const { buildPrivateSkillUnchangedGuard, buildSkillDeliverableGuard } = await import("./skill-packages");
  const { postgresSchema } = await import("@/lib/database");
  const guards = buildPrivateSkillUnchangedGuard(postgresSchema, {
    id: read.id, ownerUserId, agentId: read.agentId ?? "", name: read.name, content: read.content,
    description: read.description,
  });
  if (automaticSave) guards.push(buildSkillDeliverableGuard(postgresSchema, read.id));
  return guards;
}

/** Reads the access policy (its own or its package's), the access labels and the co-owners. */
async function isReadByItsOwnerOnly(
  skill: NonNullable<Awaited<ReturnType<typeof getCustomSkillForAgent>>>,
  ownerUserId: string,
  packages?: import("./skill-packages").SkillsCatalogSnapshot["skillPackages"],
) {
  const { readSkillCoOwners, readSkillsCatalogSnapshot, resolveEffectiveSkillAccessPolicy } = await import("./skill-packages");
  const policy = resolveEffectiveSkillAccessPolicy(skill, packages ?? (await readSkillsCatalogSnapshot()).skillPackages ?? []);
  if (policy && ![policy.runListVisibility].flat().every((grant) => grant === "owner")) return false;
  if (skill.level !== "personal" || (skill.scope && skill.scope !== ownerUserId)) return false;
  return (await readSkillCoOwners(skill.id)).every((row) => row.userId === ownerUserId);
}

/** @deprecated Use getCustomSkillForCurrentUserAndAgent instead. */
export const getPersonalSkillForCurrentUserAndAgent = getCustomSkillForCurrentUserAndAgent;

export async function listCustomSkillsForCurrentUser(ownerUserId?: string) {
  let resolved = ownerUserId;
  if (!resolved) {
    if (process.env.BETTER_AUTH_DEV_BYPASS === "true") {
      const constants = await import("./constants");
      resolved = constants.LOCAL_USER_ID;
    } else {
      throw new Error(
        "listCustomSkillsForCurrentUser: ownerUserId is required.",
      );
    }
  }
  return listCustomSkills(resolved);
}

/** @deprecated Use listCustomSkillsForCurrentUser instead. */
export const listPersonalSkillsForCurrentUser = listCustomSkillsForCurrentUser;

export async function listCustomSkillsForCurrentUserAndAgent(
  agentId: string,
  userId?: string,
) {
  let resolved = userId;
  if (!resolved) {
    if (process.env.BETTER_AUTH_DEV_BYPASS === "true") {
      const constants = await import("./constants");
      resolved = constants.LOCAL_USER_ID;
    } else {
      throw new Error(
        "listCustomSkillsForCurrentUserAndAgent: userId is required.",
      );
    }
  }
  return listCustomSkillsForAgent({
    ownerUserId: resolved,
    agentId,
  });
}

/** @deprecated Use listCustomSkillsForCurrentUserAndAgent instead. */
export const listPersonalSkillsForCurrentUserAndAgent = listCustomSkillsForCurrentUserAndAgent;

export async function resolveCustomSkillContent(skillId?: string) {
  const normalized = String(skillId ?? "").trim();
  if (!normalized) {
    return undefined;
  }

  const skill = await getInstalledSkillById(normalized);
  return skill?.content;
}

export function buildDefaultPersonalSkillName(input: {
  campaignName: string;
  sourceLabel: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return `${input.campaignName} · ${input.sourceLabel} · ${timestamp}`;
}

export async function createOrUpdateCustomSkillForAgent(input: {
  agentId: string;
  promptEntries: SavedDraftUpdatePrompt[];
  skillName: string;
  existingSkillId?: string;
  automaticSave?: boolean;
  /**
   * Set by the run-completion autosave: a skill the person made on the skills
   * page for this agent is updated, under the key and name it has there.
   */
  updatePageSkill?: boolean;
  connection?: CampaignStore["openAIConnection"];
  userId?: string;
  // Optional run id; when set, the resolver reads run.projectId from the
  // agent_runs row to scope the assignment to a project.
  runId?: string;
  // Actor scope for the matched-skill catalog read. Required when threading
  // is available (server action, autosave job, MCP request). When
  // null/undefined the helper falls back to a userId-only synthetic
  // resolution so the legacy call path keeps working — but the actor IS the
  // gate that prevents admin-hidden `system` skill content/IDs from being
  // embedded in the personal-skill generation prompt or returned as
  // `basedOnSkillIds`.
  actor?: import("@/lib/authz").ActorContext;
}) {
  return saveCustomSkill(input, 1);
}

async function saveCustomSkill(
  input: Parameters<typeof createOrUpdateCustomSkillForAgent>[0],
  attempt: number,
): ReturnType<typeof upsertCustomSkill> {
  const promptEntries = input.promptEntries.filter((entry) => entry.prompt.trim().length > 0);
  if (promptEntries.length === 0) {
    throw new Error("No saved global draft update prompts are available yet.");
  }

  const { requireResourceAccess, buildSkillResourceRef } = await import("@cinatra-ai/agents/auth-policy");

  const createFresh = input.automaticSave && attempt === 3;
  const pageSkill =
    !createFresh && input.updatePageSkill && input.userId ? await getPageSkillForAutosave(input.agentId, input.userId) : null;
  const savedUnder = pageSkill?.agentId ?? input.agentId;

  let resolvedOwnerUserId = input.userId;
  if (!resolvedOwnerUserId && process.env.BETTER_AUTH_DEV_BYPASS === "true") {
    const constants = await import("./constants");
    resolvedOwnerUserId = constants.LOCAL_USER_ID;
  }
  if (!resolvedOwnerUserId) throw new Error("createOrUpdateCustomSkillForAgent: input.userId is required.");
  const ownerId = resolvedOwnerUserId;

  let existingPersonalSkill = pageSkill;
  let skillId = pageSkill?.id;
  const { PRIVATE_SKILL_CHANGED, buildSkillAbsentGuard, runSkillGuard } = await import("./skill-packages");
  function namedRefusal(err: Error) {
    return new Error(err.message.includes(`${PRIVATE_SKILL_CHANGED}_shared`)
      ? "This skill can be read by other people, so it was not changed. Leave out existingSkillId to save a new skill."
      : "The skill changed while it was being written, so it was not changed.");
  }
  async function targetGuards(id: string, row?: NonNullable<typeof pageSkill>) {
    const statements = row
      ? await guardPrivateSkillWrite(ownerId, row, input.automaticSave)
      : buildSkillAbsentGuard((await import("@/lib/database")).postgresSchema, id);
    try {
      await runSkillGuard(statements);
      return statements;
    } catch (err) {
      if (err instanceof Error && err.message.includes(PRIVATE_SKILL_CHANGED)) {
        if (!input.automaticSave) throw namedRefusal(err);
        return null;
      }
      throw err;
    }
  }
  let guards: Awaited<ReturnType<typeof guardPrivateSkillWrite>> = [];
  if (!createFresh && !pageSkill && input.existingSkillId) {
    const skills = await listCustomSkillsForCurrentUserAndAgent(input.agentId, ownerId);
    const named = skills.find((skill) => skill.id === input.existingSkillId);
    const namedGuards = named && await targetGuards(named.id, named);
    if (named && namedGuards) {
      guards = namedGuards;
      existingPersonalSkill = named;
      skillId = named.id;
    } else if (!input.automaticSave) {
      throw new Error("This skill was deleted while it was being written, so nothing was saved.");
    } else {
      const { createHash } = await import("node:crypto");
      const hash = createHash("sha256").update(ownerId + "\n" + input.agentId).digest("hex").slice(0, 12);
      const base = `custom:custom-skills:autosave-${hash}`;
      const { readSkillsCatalogSnapshot } = await import("./skill-packages");
      const catalog = await readSkillsCatalogSnapshot();
      for (let n = 1; ; n++) {
        skillId = n === 1 ? base : `${base}-${n}`;
        const row = catalog.skills.find((skill) => skill.id === skillId);
        if (row && (!row.isCustomSkill || row.ownerUserId !== ownerId || row.agentId !== input.agentId)) continue;
        const candidateGuards = await targetGuards(skillId, row);
        if (candidateGuards) {
          guards = candidateGuards;
          existingPersonalSkill = row ?? null;
          break;
        }
      }
    }
  }

  const [allAgents, assignedSkillIds, installedSkills] = await Promise.all([
    readAgentsForSkillMatching(),
    // Thread actor so the resolver's custom + workspace assignments resolve
    // under the actor's scope. Actor-less resolution is post-filtered below
    // so system-level skills are not exposed without authorization.
    getAssignedSkillIdsForAgent(input.agentId, input.actor, undefined, { snapshot: true }),
    listInstalledSkills({ snapshot: true }),
  ]);

  const agents = selectAttachableAgents(allAgents);
  const agent = agents.find((entry) => isNamedAgent(entry, input.agentId));
  if (!agent) {
    throw new Error("The requested agent is not installed.");
  }

  let matchedSkills = installedSkills.filter((skill) => assignedSkillIds.includes(skill.id));
  // Matched skill bodies are embedded verbatim in the LLM prompt below AND
  // their IDs are returned as `basedOnSkillIds`. Filter through
  // `requireResourceAccess` so admin-hidden system skill content cannot leak
  // into the generation prompt, persisted content, or returned
  // `basedOnSkillIds`. platform_admin is short-circuited inside
  // `requireResourceAccess`.
  if (input.actor) {
    const actor = input.actor;
    // Resolve package inheritance once for the leak-guard filter (W4).
    // Pure policy lookup — snapshot read (cinatra#1364).
    const { resolveEffectiveSkillAccessPolicy } = await import("./skills-store");
    const { readSkillsCatalogSnapshot } = await import("./skill-packages");
    const matchedSkillPackages = (await readSkillsCatalogSnapshot()).skillPackages ?? [];
    matchedSkills = matchedSkills.filter((skill) => {
      try {
        // See auth-policy.ts buildSkillResourceRef.
        requireResourceAccess(actor, buildSkillResourceRef({
          id: skill.id,
          level: skill.level,
          scope: skill.scope ?? null,
          // Canonical effective policy (W4): skill override else package's.
          accessPolicy: resolveEffectiveSkillAccessPolicy(skill, matchedSkillPackages),
        }));
        return true;
      } catch {
        return false;
      }
    });
  }
  if (matchedSkills.length === 0) {
    throw new Error("No matched skills are assigned to this agent.");
  }

  const outputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["name", "description", "content"],
    properties: {
      name: { type: "string" },
      description: { type: "string" },
      content: { type: "string" },
    },
  } as const;

  const system = [
    "You produce a delta SKILL.md — a personal customization layer that extends base skills.",
    "Do not reproduce base skill content verbatim. Do not merge or rewrite the base skills.",
    "Your output captures ONLY the user's specific additions, amendments, and removals on top of the base skills.",
    "Structure the body with these sections as needed: ## Additions / ## Amendments / ## Removals.",
    "Return only valid JSON matching the schema.",
    "The content field must be the full delta SKILL.md text, including frontmatter and markdown body.",
  ].join("\n");
  const user = [
    `Target agent identifier: ${agent.identifier}`,
    `Target agent name: ${agent.humanReadableName}`,
    `Target agent description: ${agent.description}`,
    "",
    "Target agent SKILL.md (for context — do not reproduce this):",
    agent.frontmatterRaw ? `---\n${agent.frontmatterRaw}\n---\n${agent.content}` : agent.content,
    "",
    `Base skills assigned to this agent (${matchedSkills.length}) — do not reproduce, only delta over them:`,
    ...matchedSkills.flatMap((skill, index) => ["", `Base skill ${index + 1}: ${skill.name} (${skill.id})`, `Description: ${skill.description}`, skill.content]),
    "",
    "Saved guidance prompts to distill into durable delta preferences:",
    ...promptEntries.map((entry, index) => `${index + 1}. [${entry.kind === "initial" ? "Initial emails" : "Follow-up emails"}] ${entry.prompt.trim()}`),
    existingPersonalSkill
      ? ["", "Existing personal skill delta for this user and agent:", existingPersonalSkill.content, "", "Update that existing delta rather than creating a second one."].join("\n")
      : "",
    "",
    "Requirements for the delta SKILL.md:",
    "- Capture only user-specific additions, amendments, or removals — nothing already in the base skills.",
    "- Do not reproduce base skill instructions verbatim.",
    "- Make the delta concise, actionable, and reusable.",
    "- Use identifier, display_name, description, and keywords in frontmatter.",
  ]
    .filter(Boolean)
    .join("\n");

  const logLabel = existingPersonalSkill ? "personal-skill-update" : "personal-skill-create";
  // PURPOSE POLICY: exact-default (llm-purpose-policy.ts, purpose
  // "personal-skill-generation"). The `allowAnthropicFallback: true` special
  // case this call used to carry is RETIRED in S6 (cinatra#2093): it existed
  // only because Anthropic was architecturally barred from the global default,
  // so an Anthropic-only install needed a per-purpose escape hatch to reach it
  // at all (cinatra#1850). Anthropic is now `defaultCapable`, so an
  // Anthropic-only install resolves Anthropic because it IS the stored default
  // — and a multi-provider install no longer risks this purpose silently
  // running on a provider the operator did not choose. Shared chokepoint for
  // the auditor drawer action, the background skill-autosave job, and the MCP
  // skills_personal_skill_create_or_update primitive.
  const runtime = await resolveConfiguredLlmRuntime();
  if (!runtime) {
    throw new Error("No LLM provider configured for personal skill generation.");
  }

  const runRequest = async (attempt: 1 | 2) =>
    runResolvedDeterministicLlmTask({
      runtime,
      system:
        attempt === 1
          ? system
          : [
              system,
              "Your first response did not contain a usable delta SKILL.md definition.",
              "On this retry, ensure that content is a complete delta SKILL.md string with frontmatter and markdown body.",
              "Do not omit content and do not return an empty object.",
            ].join("\n\n"),
      user:
        attempt === 1
          ? user
          : [
              user,
              "",
              "Retry requirement:",
              "- Return valid JSON only.",
              "- content must contain the full delta SKILL.md.",
              "- Do not summarize the delta SKILL.md; include the full text in content.",
            ].join("\n"),
      outputSchema,
      maxOutputTokens: attempt === 1 ? 5200 : 6200,
      reasoningEffort: "medium",
      logLabel: `${logLabel}${attempt === 1 ? "" : "-retry"}`,
      // cinatra#3745: the generation is offered no tool. The run-completion autosave
      // calls it with a run's prompts and no run request frame, so the empty
      // ceiling is explicit, never inferred.
      stepToolPolicy: { kind: "declared", tools: [] },
    });

  let response = await runRequest(1);
  let parsed = extractPersonalSkillResponse(response?.text) ?? extractPersonalSkillResponse(response?.rawBody);

  if (!String(parsed?.content ?? "").trim()) {
    response = await runRequest(2);
    parsed = extractPersonalSkillResponse(response?.text) ?? extractPersonalSkillResponse(response?.rawBody);
  }

  const content = String(parsed?.content ?? "").trim();
  if (!content) {
    throw new Error("The LLM provider did not return a custom skill definition.");
  }

  const name = pageSkill?.name || input.skillName.trim() || `${agent.humanReadableName} Custom Skill`;
  const description = String(parsed?.description ?? `Custom skill for ${agent.humanReadableName}.`).trim() || `Custom skill for ${agent.humanReadableName}.`;
  const normalizedContent = syncSkillContentName(content, name);
  const basedOnIds = matchedSkills.map((skill) => skill.id);
  const contentWithBasedOn = injectBasedOnFrontmatter(normalizedContent, basedOnIds);

  // Resolve ownership scope (project > team > org > user) and forward it to
  // upsertCustomSkill so the custom_skill_assignments row is written.
  // Without this, getAssignedSkillIdsForAgent cannot see the newly-saved
  // skill for the owning actor or any team/org member.
  let resolvedOwner: { ownerType: "user" | "team" | "project" | "organization" | "workspace"; ownerId: string };
  try {
    resolvedOwner = resolveCustomSkillOwner({
      actor: { principalId: resolvedOwnerUserId },
      agent: getAgentOwnership(agent),
      // run.projectId could be threaded via input.runId in the future;
      // omitted today because the run lookup is not yet wired here.
      run: undefined,
    });
  } catch {
    resolvedOwner = { ownerType: "user", ownerId: resolvedOwnerUserId };
  }
  const write = {
    skillId,
    ownerUserId: resolvedOwnerUserId,
    agentId: savedUnder,
    name,
    description,
    content: contentWithBasedOn,
    basedOnSkillId: matchedSkills[0]?.id,
    basedOnSkillIds: basedOnIds,
    ownerType: resolvedOwner.ownerType,
    ownerId: resolvedOwner.ownerId,
    createdBy: resolvedOwnerUserId,
  };
  if (!pageSkill && !input.automaticSave && !existingPersonalSkill) return upsertCustomSkill(write);
  try {
    return await upsertCustomSkill({
      ...write,
      ownerOnly: !existingPersonalSkill,
      guardWrite: async () => pageSkill ? guardPageSkillWrite(input.agentId, ownerId, pageSkill) : guards,
    });
  } catch (err) {
    if (!(err instanceof Error && err.message.includes(PRIVATE_SKILL_CHANGED))) throw err;
    if (!pageSkill) {
      if (!input.automaticSave) throw namedRefusal(err);
      if (attempt < 3) return saveCustomSkill(input, attempt + 1);
      throw new Error("The skill changed while it was being written, so it was not changed.");
    }
    // The page's skill changed during the model call: it is left as it is, and
    // the autosave goes its own road.
    return createOrUpdateCustomSkillForAgent({ ...input, updatePageSkill: false });
  }
}

/** @deprecated Use createOrUpdateCustomSkillForAgent instead. */
export const createOrUpdatePersonalSkillForAgent = createOrUpdateCustomSkillForAgent;

// ---------------------------------------------------------------------------
// Chat capture (cinatra#1367) — the CHAT-SHAPED distillation entry.
//
// The run-autosave entry above is run-specific: it requires an INSTALLED
// agentId and at least one matched base skill (it throws otherwise). Chat has
// neither today — the Cinatra assistant is not an agent_templates row until
// the #1037 P1 bootstrap lands — so chat capture distills into ONE standalone
// per-user personal skill: no installed-agent requirement, no matched-skills
// requirement (this is the issue's graceful no-matched-skills path applied to
// the whole chat target). When #1037 lands the target mapping, the
// (user, agent)-scoped delta arm composes on top; this standalone skill stays
// valid as the assistant-agnostic layer.
//
// Uniqueness contract: the skill id is DETERMINISTIC per user (hash-based —
// slugified user ids can collide across distinct raw ids), so "creation
// happens at most once per (user, target)" holds structurally: every capture
// upserts the same id, amending in place. Callers serialize concurrent
// captures per user (the pipeline's per-user lock); a duplicate would require
// two writers to mint DIFFERENT ids for one user, which the deterministic id
// makes impossible.
// ---------------------------------------------------------------------------

const CHAT_CAPTURE_SKILL_NAME = "Chat capture — personal instructions";

/** Deterministic per-user chat-capture skill id. */
export function buildChatCaptureSkillId(ownerUserId: string): string {
  // Lazy import keeps node:crypto out of any client bundle that pulls the
  // barrel (this module is server-side, but stay conservative).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const hash = createHash("sha256").update(ownerUserId).digest("hex").slice(0, 12);
  return `custom:personal-skills:chat-capture-${hash}`;
}

/**
 * Distill a captured durable instruction into the owner's standalone
 * chat-capture personal skill (create on first capture, amend in place after).
 *
 * `instruction` MUST already be redacted by the caller — this function
 * forwards it into an LLM prompt and persists the result (the #1367 redaction
 * guarantee covers classifier AND distiller inputs).
 */
export async function createOrUpdateChatCaptureSkill(input: {
  ownerUserId: string;
  /** Redacted, classifier-restated durable instruction. */
  instruction: string;
  /** Recorded in the skill body's provenance line — thread/turn traceability
   * additional to the skill_revisions row + the chat_capture_turns ledger. */
  provenance: { threadId: string; turnId: string };
}) {
  const ownerUserId = String(input.ownerUserId ?? "").trim();
  if (!ownerUserId) {
    throw new Error("createOrUpdateChatCaptureSkill: ownerUserId is required.");
  }
  const instruction = String(input.instruction ?? "").trim();
  if (!instruction) {
    throw new Error("createOrUpdateChatCaptureSkill: instruction is required.");
  }

  const { readSkillsCatalogSnapshot, buildSkillAbsentGuard, runSkillGuard, PRIVATE_SKILL_CHANGED, retryWhileSkillCatalogMoves } =
    await import("./skill-packages");
  const skillId = buildChatCaptureSkillId(ownerUserId);
  const { skills, skillPackages } = await readSkillsCatalogSnapshot();
  const existing = skills.find((skill) => skill.id === skillId);
  const shared = !!existing && (
    existing.ownerUserId !== ownerUserId ||
    !(await isReadByItsOwnerOnly(existing, ownerUserId, skillPackages))
  );
  if (shared) return null;

  const guardWrite = async () => existing
    ? guardPrivateSkillWrite(ownerUserId, existing)
    : buildSkillAbsentGuard((await import("@/lib/database")).postgresSchema, skillId);
  const guardRefused = (err: unknown) => err instanceof Error && err.message.includes(PRIVATE_SKILL_CHANGED);
  try {
    await runSkillGuard(await guardWrite());
  } catch (err) {
    if (guardRefused(err)) return null;
    throw err;
  }

  const { content, description } = await distillChatCaptureSkill(instruction, input.provenance, existing);
  const name = existing?.name ?? CHAT_CAPTURE_SKILL_NAME;
  const skillContent = syncSkillContentName(content, name);
  try {
    return await retryWhileSkillCatalogMoves(() => upsertSkill({
      type: "personal",
      packageName: "Custom Skills",
      skillId,
      ownerUserId,
      name,
      description,
      content: skillContent,
      revisionSource: "chat-capture",
      ownerOnly: !existing,
      guardWrite,
    }));
  } catch (err) {
    if (guardRefused(err)) return null;
    throw err;
  }
}

async function distillChatCaptureSkill(
  instruction: string,
  provenance: { threadId: string; turnId: string },
  existing?: Pick<import("./skills-store").PersistedSkill, "description" | "content">,
) {
  const outputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["description", "content"],
    properties: {
      description: { type: "string" },
      content: { type: "string" },
    },
  } as const;

  const system = [
    "You maintain a personal SKILL.md capturing a user's durable instructions to their AI assistant.",
    "You receive the CURRENT skill (possibly none) and ONE new durable instruction.",
    "Merge the instruction into the skill: add it, or amend/replace an existing entry it supersedes or contradicts (newest instruction wins).",
    "Keep the skill concise and deduplicated — one bullet per durable rule, grouped under ## Preferences / ## Rules / ## Corrections as appropriate.",
    "Preserve [REDACTED] placeholders verbatim; never invent redacted content.",
    "The content field must be the full SKILL.md text: YAML frontmatter (identifier, display_name, description, keywords) followed by the markdown body.",
    "Return only valid JSON matching the schema.",
  ].join("\n");
  const user = [
    existing?.content
      ? ["Current skill content:", existing.content].join("\n")
      : "There is no existing skill yet — create it.",
    "",
    "New durable instruction to merge:",
    instruction,
    "",
    `Provenance (record under a final "## Provenance" section as a bullet, appending to any existing bullets): captured from chat thread ${provenance.threadId}, turn ${provenance.turnId}.`,
  ].join("\n");

  // PURPOSE POLICY: exact-default (llm-purpose-policy.ts, purpose
  // "chat-capture-distillation"). Same retirement as
  // createOrUpdateCustomSkillForAgent above — the Anthropic last-resort opt-in
  // is gone with the global Anthropic exclusion it existed to work around.
  const runtime = await resolveConfiguredLlmRuntime();
  if (!runtime) {
    throw new Error("No LLM provider configured for chat-capture distillation.");
  }

  const runRequest = async (attempt: 1 | 2) =>
    runResolvedDeterministicLlmTask({
      runtime,
      system:
        attempt === 1
          ? system
          : [
              system,
              "Your first response did not contain a usable SKILL.md definition.",
              "On this retry, ensure content is the complete SKILL.md string with frontmatter and markdown body.",
            ].join("\n\n"),
      user,
      outputSchema,
      maxOutputTokens: attempt === 1 ? 3000 : 4000,
      reasoningEffort: "low",
      logLabel: `chat-capture-distill${attempt === 1 ? "" : "-retry"}`,
    });

  let response = await runRequest(1);
  let parsed = extractPersonalSkillResponse(response?.text) ?? extractPersonalSkillResponse(response?.rawBody);
  if (!String(parsed?.content ?? "").trim()) {
    response = await runRequest(2);
    parsed = extractPersonalSkillResponse(response?.text) ?? extractPersonalSkillResponse(response?.rawBody);
  }
  const content = String(parsed?.content ?? "").trim();
  if (!content) {
    throw new Error("The LLM provider did not return a chat-capture skill definition.");
  }

  const description =
    String(parsed?.description ?? "").trim() ||
    existing?.description ||
    "Durable personal instructions captured from chat conversations.";

  return { content, description };
}

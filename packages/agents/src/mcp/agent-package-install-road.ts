// cinatra#6316 — two rules of the agent source road, kept out of handlers.ts
// (which is at its size ceiling).
//
// 1. An agent package carries no skill (#2086 / #2089: the install pipeline
//    refuses an agent that ships a SKILL.md). Its instructions live in its
//    flow, in the model step's system_prompt; knowledge belongs in its own
//    skill package.
// 2. A package published to the instance's own registry (the private
//    destination) installs through the shared install road, like every other
//    package: the pipeline stores it, writes its install record and runs the
//    install gates, then the agent handler writes the template row from the
//    stored bytes. A direct install left no install record, so the boot rebuild
//    could not restore the agent on a new data volume.

import { readAgentTemplateByPackageName, updateAgentTemplate } from "../store";
import { claimOfAuthorizedTemplate } from "../agent-template-identity";

/**
 * The refusal of the SKILL.md text a write sends, or null. A kind that writes
 * one (skill, artifact) requires it; an agent package refuses any non-blank text.
 */
export function refuseSkillMdInAgentPackage(
  skillMd: unknown,
  writesSkillMd = false,
): { error: string; code?: "skill_md_in_agent_package" } | null {
  if (writesSkillMd) return skillMd ? null : { error: "skillMd is required (Markdown string)." };
  if (typeof skillMd !== "string" || skillMd.trim() === "") return null;
  return {
    error:
      "An agent package carries no SKILL.md. Put the agent's instructions into the system_prompt of its " +
      "model step in the flow (agent_source_write) and call agent_source_write_files without skillMd; " +
      "knowledge the agent needs belongs in its own skill package, declared as a dependency.",
    code: "skill_md_in_agent_package",
  };
}

/**
 * Install a package just published to the private destination through the
 * shared install road, then give its template the publisher and the published
 * status the direct install gave it. Throws what the road throws (an identity
 * conflict included).
 *
 * Before the install it records the publish (name, version, the integrity of
 * the bytes this instance sent): the install pipeline admits an unsigned
 * package from the local registry only when it resolves exactly those bytes
 * (`instance-local-publishes.ts`). With no integrity nothing is recorded and
 * the pipeline refuses the unsigned package, as it refuses any other.
 *
 * A package that already has a live install row is installed as an UPDATE
 * (the edit-and-republish case): a plain install over a live row is "already
 * installed" to the dispatcher and would keep the old version.
 */
export async function installPublishedAgentThroughPipeline(input: {
  packageName: string;
  packageVersion: string;
  integrity: string | undefined;
  publisherUserId: string | undefined;
  publisherOrgId: string | undefined;
}): Promise<void> {
  const { packageName, packageVersion, integrity, publisherUserId, publisherOrgId } = input;
  if (integrity) {
    const { recordInstanceLocalPublish } = await import("@/lib/instance-local-publishes");
    recordInstanceLocalPublish({ packageName, version: packageVersion, integrity });
  }
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const live = (await readInstalledExtensionsByPackageName(packageName)).some(
    (row) => row.status === "active" || row.status === "locked",
  );
  await import("@cinatra-ai/extensions/handler-bootstrap");
  const { installExtensionWithDependencies } = await import("@/lib/extension-install-batch");
  await installExtensionWithDependencies({
    packageName,
    version: packageVersion,
    ...(live ? { rootAction: "update" as const } : {}),
    actor: {
      actorType: "human",
      source: "ui",
      ...(publisherUserId ? { userId: publisherUserId } : {}),
      orgId: publisherOrgId ?? null,
    },
    ...(publisherOrgId
      ? { rowOwnership: { ownerLevel: "organization" as const, ownerId: publisherOrgId, organizationId: publisherOrgId } }
      : {}),
    allowedRootKinds: ["agent"],
  });
  const installed = await readAgentTemplateByPackageName(packageName);
  if (installed) {
    await updateAgentTemplate(
      installed.id,
      { ...(publisherUserId ? { creatorId: publisherUserId } : {}), status: "published" },
      claimOfAuthorizedTemplate({ orgId: publisherOrgId ?? null }),
    );
  }
}

"use server";

// Server actions for the MUTATING portlets (edit-text, agent-launcher) + the
// launcher's read resolver.
// Security model: every action re-derives the actor from SESSION (never trusts
// a client-supplied actor/scope), and gates EACH effect by the resource it
// touches — object.update on the parent object. A tampered client input
// therefore only ever resolves to a resource the session user is already
// authorized for. The current artifact ref is read from the GATED parent
// object server-side, not from the client.
import {
  resolvePortletAuthz,
  resolvePortletPrimitiveActor,
  objectResourceCheck,
} from "@/lib/dashboards/portlet-authz";
import { getObjectById } from "@/lib/objects-store";
import { enforceResourceAccess } from "@/lib/authz/enforce-resource-access";
import { authorArtifact } from "@/lib/artifacts/artifact-authoring";
import { getArtifact } from "@/lib/artifacts/artifact-service";
import { createSessionObjectsClient } from "@cinatra-ai/objects";
import { createDeterministicAgentsClient } from "@cinatra-ai/agents/mcp-client";
// The WordPress instance store is CONNECTOR-owned since cinatra#975 Wave 3 —
// the typed-picker options loader resolves the relocated client lazily and
// degrades to NO options when the owning connector is absent (there is no
// instance store to list).
import { resolveWordPressInstanceAdmin } from "@/lib/connector-client-providers";

// Default T = unknown so payload-less actions can return a bare `{ ok: true }`
// (`{ ok: true } & unknown` collapses to `{ ok: true }`; the previous
// `Record<string, never>` default made that literal unassignable).
export type PortletActionResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

// ---------------------------------------------------------------------------
// Artifact-edit-text — author a NEW artifact then ref-swap the parent
// object's pointer to it through the generic object update (`objects_update`),
// for any object type. The extension and MIME are derived server-side from
// the gated parent object's current artifact (never from the client). When the
// tile names a `parentRevisionField`, the new representation revision is
// written there in the same update, so an artifact/revision pair never points
// at two different artifacts. A config that still carries `refSwapPrimitive`
// was written for an object that pairs the two fields: without a
// `parentRevisionField` it is refused before any artifact is created.
// ---------------------------------------------------------------------------
export async function editArtifactTextAction(args: {
  parentObjectId: string;
  parentObjectField: string;
  parentRevisionField?: string;
  refSwapPrimitive?: string;
  title: string;
  content: string;
}): Promise<PortletActionResult<{ artifactId: string }>> {
  const authz = await resolvePortletAuthz();
  if (!authz.orgId || !authz.actorContext) {
    return { ok: false, code: "no_org", message: "Active organization required." };
  }
  // Gate object.update on the parent BEFORE any effect.
  const row = getObjectById(args.parentObjectId, { orgId: authz.orgId });
  if (!row) return { ok: false, code: "not_found", message: "Parent object not found." };
  try {
    await enforceResourceAccess(objectResourceCheck(row), authz.primitiveActor, "object.update", authz.roleHints);
  } catch {
    return { ok: false, code: "forbidden", message: "You cannot edit this object." };
  }
  const revisionField =
    typeof args.parentRevisionField === "string" && args.parentRevisionField.length > 0
      ? args.parentRevisionField
      : null;
  if (revisionField === args.parentObjectField) {
    return {
      ok: false,
      code: "port_edit_text_bad_revision_field",
      message: "The tile's parentRevisionField must differ from its parentObjectField.",
    };
  }
  if (args.refSwapPrimitive !== undefined && !revisionField) {
    return {
      ok: false,
      code: "port_edit_text_missing_revision_field",
      message:
        "This tile's configuration still names a refSwapPrimitive; add parentRevisionField " +
        "(the field holding the representation revision) to its configuration to edit here.",
    };
  }
  const data = (row.data ?? {}) as Record<string, unknown>;
  const currentArtifactId =
    typeof data[args.parentObjectField] === "string" ? (data[args.parentObjectField] as string) : null;
  if (!currentArtifactId) {
    return {
      ok: false,
      code: "port_edit_text_object_missing_refs",
      message: "Parent object is missing the artifact ref.",
    };
  }
  // Derive the extension + MIME from the CURRENT artifact (server-authoritative).
  const current = getArtifact({ artifactId: currentArtifactId, orgId: authz.orgId, actor: authz.actorContext });
  if (!current) return { ok: false, code: "artifact_not_found", message: "Current artifact not accessible." };
  const extension = current.primaryExtension || current.eligibleExtensions[0];
  if (!extension) return { ok: false, code: "artifact_no_extension", message: "Current artifact has no resolvable extension." };

  // A locked draft is refused before a new artifact is authored for it; the
  // generic update checks the same lock again before it writes.
  try {
    const { assertDraftableWriteAllowed } = await import("@/lib/objects/draftable-lock-gate");
    await assertDraftableWriteAllowed({ orgId: authz.orgId, objectTypeId: row.type, artifactId: row.id });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== "DRAFTABLE_LOCKED") throw err;
    return { ok: false, code: "draft_locked", message: (err as Error).message };
  }

  const emitted = await authorArtifact({
    orgId: authz.orgId,
    actor: authz.actorContext,
    extension,
    content: args.content,
    declaredMime: current.mime,
    title: args.title,
  });
  if (!emitted.ok) return { ok: false, code: emitted.reason, message: emitted.message };

  // Ref-swap the parent's pointer through the generic object update: it runs
  // its own object.update check, the retired-type, schema and draft-lock gates,
  // and records the change set the version-history portlet reads.
  try {
    await createSessionObjectsClient(authz.actorContext).update({
      objectId: row.id,
      data: {
        [args.parentObjectField]: emitted.artifactId,
        ...(revisionField ? { [revisionField]: emitted.representationRevisionId } : {}),
      },
    });
  } catch (err) {
    return {
      ok: false,
      code: "port_edit_text_update_failed",
      message: err instanceof Error ? err.message : "The object could not be updated.",
    };
  }
  return { ok: true, artifactId: emitted.artifactId };
}

// Typed-picker options loaders. The wordpress one strips every secret field
// (applicationPassword, siteUrl, username) — the client receives ONLY
// { id, label }. Same scope-leakage posture as the read loaders.
export type PortletPickerOption = { id: string; label: string };

export async function loadWordpressInstanceOptions(): Promise<PortletPickerOption[]> {
  const actor = await resolvePortletPrimitiveActor();
  if (!actor.orgId) return [];
  const instances = (await resolveWordPressInstanceAdmin()?.listWordPressInstances()) ?? [];
  return instances.map((i) => ({ id: i.id, label: i.name }));
}

// ---------------------------------------------------------------------------
// Agent-launcher — start an agent run. The agent_run handler runs an
// owner-only execute gate against the resolved template before any insert.
// ---------------------------------------------------------------------------
export async function launchAgentAction(args: {
  agentRef?: string;
  agentPackage?: string;
  inputParams?: string;
}): Promise<PortletActionResult<{ runId: string }>> {
  const actor = await resolvePortletPrimitiveActor();
  if (!actor.orgId) return { ok: false, code: "no_org", message: "Active organization required." };
  // Agent refs are package names (e.g. "@cinatra-ai/blog-draft-writer-agent");
  // the handler's packageName path includes the vendor-scope alias fallback.
  const packageName = args.agentPackage ?? args.agentRef;
  if (!packageName) return { ok: false, code: "no_agent", message: "No agent configured." };
  const client = createDeterministicAgentsClient({ actor });
  const res = await client.agent.run({ packageName, inputParams: args.inputParams });
  if ("error" in res) return { ok: false, code: "agent_run_failed", message: res.error };
  return { ok: true, runId: res.runId };
}

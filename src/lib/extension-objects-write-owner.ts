import "server-only";

// WHOSE RECORD a write through an extension's objects port is. A write made for a
// person, outside an agent run, is that person's own and private record. A call
// that names no person writes nothing. The port reads as the same person, so
// that the record can be read back. Inside an agent run the port keeps the run's
// rule.

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { resolveExtensionActorContext } from "@/lib/extension-host-actor";

/**
 * The person a write is made for, as the actor to save with, or `null` inside an
 * agent run. Throws where the call names no person who is a member now.
 */
export async function resolveOwnWriter(packageName: string): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  if (isRunCall(frame)) return null;
  const refuse = (why: string): never => {
    throw new Error(`[ExtensionHostContext] ${packageName}: ctx.objects.write stores nothing: ${why}.`);
  };
  const person = await personOfWrite(frame);
  if (!person) return refuse("the call names no person whose record it would be");
  return (await memberActor(person)) ?? refuse("the person is no member of the organisation");
}

/**
 * The person a read inside a request is made for: the one a write there would be
 * made for. `null` where the call names no such member, inside an agent run and
 * outside a request; the port then reads with the context's ordinary actor.
 */
export async function resolveOwnReader(): Promise<ActorContext | null> {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame || isRunCall(frame)) return null;
  const person = await personOfWrite(frame);
  if (!person) return null;
  const actor = await memberActor(person);
  if (!actor) return null;
  // The platform role the transport states for the request stays with its reads.
  const platformRole = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor.platformRole : frame.platformRole;
  return platformRole ? { ...actor, platformRole } : actor;
}

function isRunCall(frame: ReturnType<typeof mcpRequestContextStorage.getStore>): boolean {
  return Boolean(
    frame && (frame.runId || frame.runAttempt || frame.oboCeiling || frame.delegatedActor?.delegation === "agent_run"),
  );
}

async function memberActor({ userId, orgId }: { userId: string; orgId: string }): Promise<ActorContext | null> {
  const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
  const { betterAuthDb } = await import("@/lib/better-auth-db");
  // Read on the database itself, so that nothing comes from the cache of the request.
  const { orgRole } = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
  if (!orgRole) return null;
  return {
    principalType: "HumanUser",
    principalId: userId,
    organizationId: orgId,
    orgRole,
    authSource: "worker",
    policyVersion: POLICY_VERSION,
  };
}

/**
 * Inside a request of the transport, the person it states for this call: of a
 * chat turn, or of their own session or token. A service account and a call
 * between agents name none. Outside a request, a signed-in person's own context.
 */
async function personOfWrite(
  frame: ReturnType<typeof mcpRequestContextStorage.getStore>,
): Promise<{ userId: string; orgId: string } | null> {
  if (!frame) {
    const actor = await resolveExtensionActorContext();
    return actor?.principalType === "HumanUser" && actor.organizationId
      ? { userId: actor.principalId, orgId: actor.organizationId }
      : null;
  }
  if (frame.a2aActorContext) return null;
  const chat = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor : null;
  const userId = chat ? chat.userId : frame.personOfCall?.userId;
  const orgId = chat ? chat.orgId : frame.personOfCall?.organizationId;
  return userId && orgId ? { userId, orgId } : null;
}

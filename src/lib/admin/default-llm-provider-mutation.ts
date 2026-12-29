import "server-only";

import { randomUUID } from "node:crypto";
import { writeDefaultLlmProviderToDatabase } from "@/lib/database";
import { logAuditEventStrict } from "@/lib/authz/audit";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { defaultCapableProviders, type LlmProvider } from "@cinatra-ai/agents/llm-provider-policy";

// ---------------------------------------------------------------------------
// Single chokepoint for mutating the GLOBAL default LLM provider.
//
// The default LLM provider is a platform-level global setting reachable from
// (a) the admin API route and (b) the LLM-settings server actions. Every path
// MUST share the same fail-closed authority + strict-before-mutation audit, or
// hardening one path leaves the other open. This helper is that chokepoint:
//
//   1. Authority: platform_admin ONLY. `settings.update` alone is NOT enough
//      (it is also granted to org_admin), so we require the platform role on
//      the resolved actor. Callers that have not resolved an actor fail closed.
//   2. Strict audit BEFORE the write. If the audit insert throws we propagate
//      and DO NOT write — no unaudited privileged mutation.
//   3. The provider's connector is ACTIVE and declares it as a possible default
//      (cinatra#5115). Asked before the audit, and again right before the write,
//      because the connector can stop while the audit row is written. The boot
//      arm below does not ask: `pnpm provision:dev-instance` runs in a process
//      of its own, in which no connector is active.
//
// The provider value itself is still validated by the caller and re-validated
// by `writeDefaultLlmProviderToDatabase` — the authoritative fail-closed sink,
// which since S6 (cinatra#2093) DERIVES its eligible set from the ABI v2
// `defaultCapable` declaration flag rather than a hardcoded {openai,gemini}.
// This helper does not relax that; it is WIDENED accordingly (the `provider`
// parameter is now the open `LlmProvider` union, so Anthropic — un-fenced by
// S6 — flows through the SAME audited mutation as every other provider rather
// than needing a second write path).
// ---------------------------------------------------------------------------

export class DefaultLlmProviderAuthzError extends Error {
  constructor() {
    super("Platform administrator required to change the default LLM provider.");
    this.name = "DefaultLlmProviderAuthzError";
  }
}

export class DefaultLlmProviderAuditError extends Error {
  constructor() {
    super("Audit write failed; default LLM provider not updated.");
    this.name = "DefaultLlmProviderAuditError";
  }
}

export class DefaultLlmProviderNotActiveError extends Error {
  constructor() {
    super("The provider was not changed: its connector is not installed or active.");
    this.name = "DefaultLlmProviderNotActiveError";
  }
}

function assertConnectorActive(provider: LlmProvider): void {
  if (!defaultCapableProviders().includes(provider)) throw new DefaultLlmProviderNotActiveError();
}

/**
 * Authorize (platform-admin), strict-audit, then write the global default LLM
 * provider. Throws `DefaultLlmProviderAuthzError` for a non-platform actor,
 * `DefaultLlmProviderNotActiveError` when no active connector offers the provider
 * as a default, and `DefaultLlmProviderAuditError` if the pre-write audit insert
 * fails (the write is NOT performed in any of these cases).
 */
export async function updateDefaultLlmProvider(args: {
  actor: ActorContext | undefined;
  provider: LlmProvider;
  requestId?: string;
}): Promise<void> {
  const { actor, provider, requestId } = args;

  if (!actor || actor.platformRole !== "platform_admin") {
    throw new DefaultLlmProviderAuthzError();
  }
  assertConnectorActive(provider);

  try {
    await logAuditEventStrict({
      actorPrincipalId: actor.principalId,
      actorPrincipalType: "human",
      authSource: "route",
      organizationId: actor.organizationId,
      resourceType: "administration",
      resourceId: "llm_default_provider",
      operation: "settings.default_llm_provider.update",
      decision: "allowed",
      policyVersion: actor.policyVersion,
      requestId: requestId ?? randomUUID(),
      metadata: { provider },
    });
  } catch {
    throw new DefaultLlmProviderAuditError();
  }

  assertConnectorActive(provider);
  writeDefaultLlmProviderToDatabase(provider);
}

/**
 * The system principal that performs the boot-time provider bootstrap. Named,
 * so an auditor reading `audit_events` sees WHAT wrote the default rather than
 * a blank or — far worse — a person's id.
 */
export const PROVIDER_BOOTSTRAP_ACTOR_ID = "system:provider-connection-bootstrap";

/**
 * The BOOT-TIME arm of the same chokepoint: the environment bootstrap's audited
 * write of the global default LLM provider.
 *
 * There is no session and no human at boot, so the platform-admin authority
 * check above cannot apply — and must not be FAKED. Attributing this write to a
 * human principal would put a name on a change that person never made, which is
 * a worse failure than the one the check exists to prevent. What the chokepoint
 * actually guarantees is kept exactly: a STRICT audit lands BEFORE the write and
 * a failed audit means NO write; only the actor differs, and it is recorded
 * honestly as the system principal that performed it.
 *
 * AUTHORITY, stated: this is not a request-reachable path. Its only caller is
 * the provider-connection bootstrap boot phase, which is itself gated on the
 * host operator having placed the credential in the instance environment — the
 * same operator authority that provisions the encryption key and the database.
 */
export async function updateDefaultLlmProviderAtBoot(args: {
  provider: LlmProvider;
  requestId?: string;
}): Promise<void> {
  const { provider, requestId } = args;

  try {
    await logAuditEventStrict({
      actorPrincipalId: PROVIDER_BOOTSTRAP_ACTOR_ID,
      actorPrincipalType: "system",
      authSource: "worker",
      resourceType: "administration",
      resourceId: "llm_default_provider",
      operation: "settings.default_llm_provider.update",
      decision: "allowed",
      policyVersion: POLICY_VERSION,
      requestId: requestId ?? randomUUID(),
      metadata: { provider, source: "environment-bootstrap" },
    });
  } catch {
    throw new DefaultLlmProviderAuditError();
  }

  writeDefaultLlmProviderToDatabase(provider);
}

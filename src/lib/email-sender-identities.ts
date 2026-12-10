import "server-only";

// Host-side resolution of `email-sender-identities` capability providers
// (cinatra#151 Stage 4): a connector holding per-user verified sender
// identities (gmail's synced send-as aliases today) registers a structured
// provider from its own `register(ctx)`; the HITL field-renderer-context
// loader (packages/agents server action) resolves them HERE at call time —
// never by value-importing a connector package.
//
// Consumer-side hardening (the chat-user-context consumer pattern):
//   - deterministic order: providers sorted by packageName;
//   - structural validation: non-conforming impls are skipped with a warning;
//   - failure isolation: a throwing/rejecting provider is skipped with a
//     warning — it must never fail the loader (degraded -> fewer/empty apps).
//
// The read-only host tool `email_sender_identities_list` (cinatra#5649; its
// logic is at the end of this file, and src/lib/connector-inventory-mcp.ts
// registers it beside the connector inventory read) gives the same addresses
// to an agent run's flow step that declares it in `metadata.cinatra.tools`. It
// reads the CAPABILITY, so a step that uses it names no connector. The user is
// the human subject of the trusted request frame (for an agent run, the run's
// invoking user from its on-behalf-of token), never a tool input.

import { z } from "zod";
import type {
  EmailSenderIdentitiesProvider,
  EmailSenderIdentity,
} from "@cinatra-ai/sdk-extensions";
import { EMAIL_SENDER_IDENTITIES_CAPABILITY_ID } from "@cinatra-ai/sdk-extensions/internal";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

function isEmailSenderIdentitiesProvider(impl: unknown): impl is EmailSenderIdentitiesProvider {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as { app?: unknown; getSenderIdentities?: unknown };
  return (
    typeof candidate.app === "string" &&
    candidate.app.length > 0 &&
    typeof candidate.getSenderIdentities === "function"
  );
}

function isIdentity(value: unknown): value is EmailSenderIdentity {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { email?: unknown; displayName?: unknown };
  return (
    typeof candidate.email === "string" &&
    candidate.email.length > 0 &&
    (candidate.displayName === undefined || typeof candidate.displayName === "string")
  );
}

export type AppSenderIdentities = {
  /** Provider-agnostic app slug (e.g. "gmail"). */
  app: string;
  identities: EmailSenderIdentity[];
};

/**
 * Resolve the live sender-identity providers and collect each app's verified
 * identities for `userId`. Fail-soft per provider; deterministic order;
 * malformed identity rows are dropped (with a warning). Apps with ZERO
 * identities are omitted (the consumer derives "connected apps" from
 * non-empty contributions).
 */
export async function listEmailSenderIdentities(userId?: string): Promise<AppSenderIdentities[]> {
  const providers = [...resolveCapabilityProviders(EMAIL_SENDER_IDENTITIES_CAPABILITY_ID)].sort(
    (a, b) => a.packageName.localeCompare(b.packageName),
  );
  const out: AppSenderIdentities[] = [];
  for (const provider of providers) {
    if (!isEmailSenderIdentitiesProvider(provider.impl)) {
      console.warn(
        `[email-sender-identities] provider ${provider.packageName} has a non-conforming impl — skipped`,
      );
      continue;
    }
    try {
      const result = await provider.impl.getSenderIdentities({ userId });
      if (!Array.isArray(result)) {
        console.warn(
          `[email-sender-identities] provider ${provider.packageName} returned a non-array — skipped`,
        );
        continue;
      }
      const identities = result.filter((row) => {
        if (isIdentity(row)) return true;
        console.warn(
          `[email-sender-identities] provider ${provider.packageName} returned a malformed identity — dropped`,
        );
        return false;
      });
      if (identities.length > 0) {
        out.push({ app: provider.impl.app, identities });
      }
    } catch (err) {
      console.warn(
        `[email-sender-identities] provider ${provider.packageName} threw — skipped:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The read-only host tool `email_sender_identities_list` (cinatra#5649).
// ---------------------------------------------------------------------------

/** The tool's name. Registered as a STRING LITERAL in
 *  src/lib/connector-inventory-mcp.ts (the authz inventory builder reads the
 *  literal at the registerTool call); this constant is for tests. */
export const EMAIL_SENDER_IDENTITIES_TOOL_NAME = "email_sender_identities_list";

/** The input schema: empty and strict. The user comes from the request frame,
 *  so an input that names a user, an organization or a scope is refused. */
export const emailSenderIdentitiesListSchema = z.object({}).strict();

export const EMAIL_SENDER_IDENTITIES_TOOL_DESCRIPTION =
  "List the sending addresses of the invoking user's connected mailboxes, from " +
  "every connected source that provides them. Read-only. Takes no arguments: " +
  "the user comes from the request context. Returns { items: [{ id, title, " +
  "detail }], total }; `id` and `detail` are the address, `title` is " +
  "\"Name <address>\" when the address has a name, otherwise the address. The " +
  "order is the sources' order (sorted by source) and, within a source, the " +
  "source's own order; no address is marked as the default. An empty list " +
  "means that no connected source provides a sending address for this user.";

/** The refusal reason when the request frame carries no human user. */
export const EMAIL_SENDER_IDENTITIES_NO_USER_REASON = "email_sender_identities_no_invoking_user";

/** One row of the tool's result. */
export type EmailSenderIdentityItem = { id: string; title: string; detail: string };

/** The tool's result. */
export type EmailSenderIdentitiesListResult = { items: EmailSenderIdentityItem[]; total: number };

/** The capability's contributions as the tool's result, in their order. An
 *  address that two sources (or one source twice) give is listed once (the
 *  first; compared without case), so every id in the result is unique. */
export function toEmailSenderIdentitiesListResult(
  contributions: readonly AppSenderIdentities[],
): EmailSenderIdentitiesListResult {
  const seen = new Set<string>();
  const items: EmailSenderIdentityItem[] = [];
  for (const contribution of contributions) {
    for (const identity of contribution.identities) {
      const address = identity.email.trim();
      if (!address) continue;
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const name = identity.displayName?.trim();
      items.push({ id: address, title: name ? `${name} <${address}>` : address, detail: address });
    }
  }
  return { items, total: items.length };
}

export type EmailSenderIdentitiesToolDeps = {
  /** The human subject of the trusted request/run context, or null. */
  resolveSubjectUserId: () => Promise<string | null>;
  listIdentities: (userId: string) => Promise<AppSenderIdentities[]>;
};

const DEFAULT_EMAIL_SENDER_IDENTITIES_TOOL_DEPS: EmailSenderIdentitiesToolDeps = {
  resolveSubjectUserId: async () => {
    // The trusted resolver the connector host ports use: the run/worker frame,
    // then the MCP request frame, which carries the run's invoking user for an
    // agent run's on-behalf-of token. Lazily imported, like the inventory tool.
    const { resolveExtensionActorSummary } = await import("@/lib/extension-host-actor");
    const summary = await resolveExtensionActorSummary();
    return summary?.userId ?? null;
  },
  listIdentities: (userId) => listEmailSenderIdentities(userId),
};

/** Read the invoking user's sending addresses, or refuse when there is no user. */
export async function readEmailSenderIdentitiesForCurrentActor(
  deps: EmailSenderIdentitiesToolDeps = DEFAULT_EMAIL_SENDER_IDENTITIES_TOOL_DEPS,
): Promise<
  | { ok: true; result: EmailSenderIdentitiesListResult }
  | { ok: false; reason: typeof EMAIL_SENDER_IDENTITIES_NO_USER_REASON }
> {
  const userId = await deps.resolveSubjectUserId();
  if (!userId) return { ok: false, reason: EMAIL_SENDER_IDENTITIES_NO_USER_REASON };
  return { ok: true, result: toEmailSenderIdentitiesListResult(await deps.listIdentities(userId)) };
}

/** The tool's answer: the result as text and structured content, or a plain
 *  refusal when the request carries no user. The tool is registered beside the
 *  connector inventory read (src/lib/connector-inventory-mcp.ts). */
export async function emailSenderIdentitiesToolResponse(
  deps: EmailSenderIdentitiesToolDeps = DEFAULT_EMAIL_SENDER_IDENTITIES_TOOL_DEPS,
): Promise<{
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: true;
}> {
  const read = await readEmailSenderIdentitiesForCurrentActor(deps);
  if (!read.ok) {
    return {
      content: [
        {
          type: "text",
          text: `${read.reason}: this tool reads the sending addresses of the invoking user, and the request carries no user.`,
        },
      ],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(read.result) }],
    structuredContent: read.result as unknown as Record<string, unknown>,
  };
}

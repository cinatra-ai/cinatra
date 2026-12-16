// ---------------------------------------------------------------------------
// gmail-sender-condition — HOST-OWNED activation for the gmail-sender field
// renderer kind (cinatra#1625: the host owns WHEN a sender picker activates;
// the pack ships the COMPONENT that renders).
//
// The COMPONENT (GmailSenderFieldRenderer) migrated into @cinatra-ai/email-artifacts
// (src/renderers/gmail-sender.tsx). What stays host-side is this condition
// FACTORY: a step asks for the picker by its renderer id, and it is drawn only
// where a sender provider is connected and has addresses. register-default-renderers.ts
// wires it onto the "gmail-sender" kind via `makeCondition`.
//
// The field's NAME decides nothing here (cinatra#5849): a field called
// `senderEmail` or `from` that names no renderer is drawn by the schema form,
// like any other field, with the addresses its schema carries.
//
// This module names no extension and ships no "use client" — it is a pure
// predicate factory consumed by the host registration path.
// ---------------------------------------------------------------------------

import type { FieldRendererCondition } from "./field-renderer-registry";

/**
 * Condition FACTORY (cinatra#151 Stage 5): the match-ID set comes from the
 * binding registration (manifest-declared full ID + the host kind table's
 * bare compat aliases) — this module names no extension.
 */
export const makeGmailSenderCondition =
  (matchIds: readonly string[]): FieldRendererCondition =>
  (_fieldName, schema, context) => {
    if (!context.connectedApps.includes("gmail")) return false;
    if (!context.gmailAliases || context.gmailAliases.length === 0) return false;

    const xRenderer = (schema as { ["x-renderer"]?: string })["x-renderer"];
    return typeof xRenderer === "string" && matchIds.includes(xRenderer);
  };

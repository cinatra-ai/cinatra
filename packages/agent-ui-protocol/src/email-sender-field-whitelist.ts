// ---------------------------------------------------------------------------
// email-sender-field-whitelist — the field names the schema enricher
// (./schema-enricher.ts, its only reader) gives the sender's addresses. No
// renderer is chosen by them (cinatra#5849).
// ---------------------------------------------------------------------------

/**
 * Tight whitelist of field names that should be treated as email sender
 * fields ONLY if a sender provider is connected AND aliases are available.
 * A field outside this list declares the addresses as its `x-data-source`.
 */
export const EMAIL_SENDER_FIELD_WHITELIST: ReadonlySet<string> = new Set([
  "sender",
  "senderemail",
  "senderaddress",
  "fromemail",
  "fromaddress",
  "from",
  "replyto",
]);

/**
 * Normalize a raw HITL field name to the canonical lookup key:
 * lowercase + strip underscores, hyphens, and whitespace. Mirrors
 * the in-renderer normalization the migrated pack gmail-sender renderer uses.
 */
export function normalizeEmailSenderFieldName(name: string): string {
  return name.toLowerCase().replace(/[_\-\s]/g, "");
}

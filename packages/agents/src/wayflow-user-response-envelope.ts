import type { LlmAttachmentRef } from "@cinatra-ai/llm";

// ---------------------------------------------------------------------------
// Production HITL `userResponse` envelope serializer. Every HITL renderer
// emits `userResponse` as a text string OR a JSON-stringified
// structured payload, never wrapped in the WayFlow `user_envelope` shape
// — so artifact attachments captured by the HitlConversationPanel paperclip
// need a transport to the gate submission. This helper is the canonical
// wrapper.
//
// Contract (mirrors `src/app/api/llm-bridge/user-envelope.ts`'s parser
// at the receiving side):
//
//   userResponse =
//     attachments.length === 0
//       ? <payloadText>                                  // legacy: VERBATIM
//       : JSON.stringify({ text: <payloadText>, attachments });
//
// Keep the original payload text intact. A downstream node that parses
// JSON from the text field must receive the same string with or without attachments.

/** Cap the attachment list to the SAME 20-ref ceiling the
 *  receiving-side parser enforces (`src/app/api/llm-bridge/user-envelope.ts`
 *  inner array .max(20)). Defensive: a renderer mis-stashing more would
 *  produce a payload the parser rejects with a 400; truncating here
 *  preserves graceful degrade (the user re-submits a smaller selection
 *  on the next gate). */
const MAX_ATTACHMENTS = 20;

export type WrappedUserResponse =
  // No attachments → byte-identical legacy `payloadText`.
  | { wrapped: false; userResponse: string }
  // With attachments → JSON-stringified `{text, attachments}` envelope.
  | { wrapped: true; userResponse: string };

/**
 * Wrap (or pass through) a HITL renderer's `userResponse` text with the
 * WayFlow `user_envelope` shape when there are pending paperclip
 * attachments.
 *
 *   payloadText: the EXACT string the renderer would have emitted in the
 *     legacy path — either free text ("[Approved by operator]") or a
 *     JSON-stringified structured payload
 *     ({campaignId,approved,approvedAt} etc.). MUST stay byte-identical
 *     inside the envelope's `text` field so existing downstream
 *     consumers see the same shape they got without the envelope.
 *   attachments: undefined/empty → byte-identical legacy. Non-empty →
 *     wrap. The order is preserved (the receiving parser is order-
 *     stable). Capped at 20 (parser's max).
 *
 * Returns a discriminated `{wrapped, userResponse}` so callers can log
 * which path they took.
 *
 * Never throws — a malformed `attachments` value (cast via `as any`) is
 * filtered defensively in `pickAttachmentFields` below; the result is
 * always valid JSON the parser will accept.
 */
export function wrapUserResponseWithAttachments(
  payloadText: string,
  attachments?: ReadonlyArray<LlmAttachmentRef> | null,
): WrappedUserResponse {
  if (!attachments || attachments.length === 0) {
    // Back-compat invariant: NO attachments ⇒ the exact `payloadText` is
    // returned VERBATIM. Tests pin this.
    return { wrapped: false, userResponse: payloadText };
  }
  // Validate-then-cap (NOT slice-then-pick). The
  // bridge parser at `src/app/api/llm-bridge/user-envelope.ts` enforces
  // non-empty strings + originKind enum + size as nonneg int via Zod
  // `.strict()`. Emitting a partial/null-bearing ref would produce a
  // wrapped payload the bridge 400s. Defensive: validate every ref,
  // drop the invalid ones, cap the VALID-survivor set to MAX_ATTACHMENTS.
  // If ZERO refs survive validation, fall back to legacy byte-identical
  // text (the user can re-attach valid files; the gate is not blocked
  // by bad metadata). Uses the CANONICALIZER variant
  // (`sanitizeAttachmentRefForEmit`) — defensive on the WRITE side:
  // drops invalid optional fields rather than failing the whole ref,
  // strips extras.
  const valid: LlmAttachmentRef[] = [];
  for (const r of attachments) {
    const sanitized = sanitizeAttachmentRefForEmit(r);
    if (sanitized) {
      valid.push(sanitized);
      if (valid.length >= MAX_ATTACHMENTS) break;
    }
  }
  if (valid.length === 0) {
    return { wrapped: false, userResponse: payloadText };
  }
  return {
    wrapped: true,
    userResponse: JSON.stringify({ text: payloadText, attachments: valid }),
  };
}

const ORIGIN_KINDS = new Set<LlmAttachmentRef["originKind"]>([
  "upload",
  "email_attachment",
  "agent_generated",
  "external_link",
  "live_generator",
]);

/** Validate + strip a single ref to the parser-accepted strict shape.
 *  Returns the sanitized ref OR `null` when any required field is
 *  invalid (mirrors the bridge `refSchema` in
 *  `src/app/api/llm-bridge/user-envelope.ts:refSchema`). Never throws:
 *  a null/undefined/non-object input safely returns null too — the
 *  "never throws" contract holds against `as any` smuggling. */
/** EMIT-SIDE canonicalizer (lenient on the write boundary). Drops
 *  invalid optional fields, strips unknown extras. The bridge would
 *  still accept the projection — extras and invalid optionals are
 *  filtered out client-side BEFORE emission so a renderer using
 *  `as any` cannot produce a wrap that the bridge would 400 on. */
function sanitizeAttachmentRefForEmit(ref: unknown): LlmAttachmentRef | null {
  // ENTIRE body wrapped in try/catch so a Proxy with throwing getters,
  // a Symbol.toPrimitive that explodes, or any other adversarial
  // shape safely returns null — honoring the "never throws" contract
  // against `as any` smuggling.
  try {
    if (!ref || typeof ref !== "object") return null;
    const r = ref as Partial<LlmAttachmentRef>;
    const artifactId = typeof r.artifactId === "string" ? r.artifactId : "";
    const representationRevisionId =
      typeof r.representationRevisionId === "string"
        ? r.representationRevisionId
        : "";
    const digest = typeof r.digest === "string" ? r.digest : "";
    const mime = typeof r.mime === "string" ? r.mime : "";
    if (
      artifactId.length === 0 ||
      representationRevisionId.length === 0 ||
      digest.length === 0 ||
      mime.length === 0
    ) {
      return null;
    }
    if (
      typeof r.originKind !== "string" ||
      !ORIGIN_KINDS.has(r.originKind as LlmAttachmentRef["originKind"])
    ) {
      return null;
    }
    const out: LlmAttachmentRef = {
      artifactId,
      representationRevisionId,
      digest,
      mime,
      originKind: r.originKind as LlmAttachmentRef["originKind"],
    };
    if (typeof r.title === "string") out.title = r.title;
    if (typeof r.filename === "string") out.filename = r.filename;
    if (
      typeof r.size === "number" &&
      Number.isInteger(r.size) &&
      r.size >= 0
    ) {
      out.size = r.size;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Batch-v2 core support (cinatra#2396) — validation, the per-provider
 * sanitization pass and the outcome tallies.
 *
 * This leaf holds what the batch orchestration wrappers in `./index.ts` need
 * that is NOT provider-adapter code, so it is unit-testable without an adapter,
 * a registry, or a network. A batch runs only on the neutral `batchV2` surface
 * an adapter declares; core renders no provider's native batch body and reads no
 * provider's native result rows (cinatra#5112).
 *
 * SANITIZATION stays where cinatra#2339/#2343 put it — at the core→adapter
 * seam. {@link sanitizeBatchV2Requests} is the batch seam's single application
 * point, and it runs before anything crosses into a connector. Nothing
 * downstream re-sanitizes.
 */
import type {
  LlmBatchV2Counts,
  LlmBatchV2Outcome,
  LlmBatchV2Request,
  LlmProvider,
} from "./types";
import { sanitizeOutputSchemaForProvider } from "./structured-json";

/** Providers cap the correlation id at 64 characters. */
export const BATCH_V2_CUSTOM_ID_MAX_LENGTH = 64;

/**
 * Reject a malformed batch BEFORE it is dispatched.
 *
 * These are all conditions both providers reject anyway, but they reject them
 * after the request has been billed a round trip and with a vendor-shaped
 * message. Failing here keeps the diagnostic neutral and the failure cheap.
 */
export function assertValidBatchV2Requests(requests: LlmBatchV2Request[]): void {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new Error("Batch submit requires at least one request.");
  }
  const seen = new Set<string>();
  for (const request of requests) {
    const id = request?.customId;
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("Every batch request needs a non-empty `customId`.");
    }
    if (id.length > BATCH_V2_CUSTOM_ID_MAX_LENGTH) {
      throw new Error(
        `Batch request customId "${id}" exceeds ${BATCH_V2_CUSTOM_ID_MAX_LENGTH} characters.`,
      );
    }
    if (seen.has(id)) {
      // Results come back UNORDERED and are correlated only by customId, so a
      // duplicate makes a row unattributable — not a warning, a hard stop.
      throw new Error(`Duplicate batch request customId "${id}".`);
    }
    seen.add(id);
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new Error(`Batch request "${id}" needs at least one message.`);
    }
  }
}

/**
 * Apply the per-provider `outputSchema` policy to every request and NARROW each
 * message to the neutral `{role, content}` pair.
 *
 * The narrowing is deliberate, not defensive tidiness: `LlmMessage` carries
 * `resolvedAttachments` holding provider-native FILE ids, and a structurally
 * compatible caller object could smuggle them into a surface whose entire
 * premise is that it needs no prior upload.
 *
 * Returns fresh objects; the caller's array is never mutated.
 */
export function sanitizeBatchV2Requests(
  provider: LlmProvider,
  requests: LlmBatchV2Request[],
): LlmBatchV2Request[] {
  return requests.map((request) => ({
    customId: request.customId,
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.system === undefined ? {} : { system: request.system }),
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.outputSchema === undefined
      ? {}
      : { outputSchema: sanitizeOutputSchemaForProvider(provider, request.outputSchema) }),
  }));
}

/** Sum a normalized outcome list into {@link LlmBatchV2Counts}. */
export function countOutcomes(outcomes: LlmBatchV2Outcome[]): LlmBatchV2Counts {
  const counts: LlmBatchV2Counts = {
    total: outcomes.length,
    processing: 0,
    succeeded: 0,
    errored: 0,
    canceled: 0,
    expired: 0,
  };
  for (const outcome of outcomes) {
    if (outcome.status === "succeeded") counts.succeeded += 1;
    else if (outcome.status === "errored") counts.errored += 1;
    else if (outcome.status === "canceled") counts.canceled += 1;
    else counts.expired += 1;
  }
  return counts;
}

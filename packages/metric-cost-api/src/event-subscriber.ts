import "server-only";
import { randomUUID } from "node:crypto";
import { onUsageEvent } from "@cinatra-ai/metric-contracts";
import type { UsageEvent } from "@cinatra-ai/metric-contracts";
import { insertUsageEvent } from "./store";
import {
  computeLlmCostUsd,
  computeApolloCostUsd,
  computeImageCostUsd,
} from "./pricing";

/** `cost_usd` is numeric(12,8): four digits before the decimal point. */
const COST_USD_LIMIT = 10_000;

/**
 * The cost as the column stores it, or `null` (unknown cost) when it has no
 * price or does not fit. Postgres refuses the whole row for a cost that does not
 * fit, and a lost event is worse than an unpriced one.
 */
function storableCostUsd(costUsd: number | null, model: string | null): string | null {
  if (costUsd === null) return null;
  const text = costUsd.toFixed(8);
  // Compared after rounding: 9999.999999999 rounds up to the limit. NaN fails too.
  if (Math.abs(Number(text)) < COST_USD_LIMIT) return text;
  console.warn(`[metric-cost-api] the cost of a "${model}" call does not fit the ledger; stored as unknown`);
  return null;
}

let started = false;

export function startUsageEventSubscriber(): void {
  if (started) return;
  started = true;

  onUsageEvent(async (event: UsageEvent) => {
    try {
      if (event.source === "llm") {
        // cinatra#2641. An image call's dominant charge is PER IMAGE, so it is
        // priced off the PER-IMAGE card. The per-TOKEN completion card is never
        // run over it: an image row carries no completion tokens, that card
        // would answer 0, and a stored "0.00000000" reads as "this image was
        // free".
        //
        // `provider` is part of the rate identity, not just `model`: a model
        // NAME is a string an adapter chooses, while the provider comes from the
        // adapter the metering seam wrapped.
        //
        // `computeImageCostUsd` answers null whenever the adapter attested no
        // image usage, the provider/model pair has no rate, or a billed
        // component (a provider that also charges the prompt) went unreported —
        // which is the counted-but-unpriced row (`cost_usd` NULL) this path
        // wrote before it was priceable, rendered by the dashboard as an
        // explicit unknown cost. So an adapter that has not adopted the ABI's
        // optional image usage keeps exactly the behaviour it had.
        //
        // The prompt quantity is read from the SAME field that is persisted
        // below, so a stored cost is always backed by the stored row. What the
        // flag adds is the one thing the NOT NULL column cannot say: an
        // unreported prompt reaches here as `0`, and `0` is also a VALID
        // reported count. Without the flag this would price the images of a
        // response that reported no prompt usage at all and drop the prompt
        // charge silently.
        const costUsd =
          event.operation === "image"
            ? computeImageCostUsd({
                provider: event.provider,
                model: event.model,
                images: event.imageCount,
                inputTokens: event.imagePromptTokensReported
                  ? event.inputTokens
                  : undefined,
              })
            : await computeLlmCostUsd({
                provider: event.provider,
                model: event.model,
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                cachedInputTokens: event.cachedInputTokens,
                cacheReadInputTokens: event.cacheReadInputTokens,
                cacheCreationInputTokens: event.cacheCreationInputTokens,
                // cinatra#2578: asynchronous batch work is billed at half the
                // synchronous rate this module's card carries. Pricing a batch
                // row off the plain card would overstate that spend ~2x.
                batch: event.operation === "batch",
              });
        await insertUsageEvent({
          id: randomUUID(),
          occurredAt: new Date(event.occurredAt),
          source: "llm",
          provider: event.provider,
          requestedProvider: event.requestedProvider ?? null,
          effectiveProvider: event.effectiveProvider ?? null,
          model: event.model,
          operation: event.operation ?? "generate",
          agentLabel: event.agentLabel,
          skillLabel: event.skillLabel ?? null,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cachedInputTokens: event.cachedInputTokens,
          reasoningOutputTokens: event.reasoningOutputTokens,
          creditsConsumed: 0,
          costUsd: storableCostUsd(costUsd, event.model),
          idempotencyKey: event.idempotencyKey,
        });
      } else if (event.source === "graphiti") {
        // cinatra#2582. One episode handed to the knowledge-graph indexer, whose
        // per-episode OpenAI fan-out is billed on the injected key and is NOT
        // reported back by the wrapper. Persisted with `cost_usd` NULL — the
        // dashboard's own "unknown cost" counter is the honest surface for it.
        // Zeroing the token columns is a schema NOT-NULL requirement, not a
        // claim: the dollars live in the NULL cost, never in a made-up estimate.
        await insertUsageEvent({
          id: randomUUID(),
          occurredAt: new Date(event.occurredAt),
          source: "graphiti",
          provider: event.provider,
          model: null,
          operation: event.operation,
          agentLabel: null,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          creditsConsumed: 0,
          costUsd: null,
          idempotencyKey: event.idempotencyKey,
        });
      } else if (event.source === "apollo") {
        const costUsd = computeApolloCostUsd({
          operation: event.operation,
          creditsConsumed: event.creditsConsumed,
        });
        await insertUsageEvent({
          id: randomUUID(),
          occurredAt: new Date(event.occurredAt),
          source: "apollo",
          provider: "apollo",
          model: null,
          operation: event.operation,
          agentLabel: event.agentLabel,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          creditsConsumed: event.creditsConsumed,
          costUsd: storableCostUsd(costUsd, event.operation),
          idempotencyKey: event.idempotencyKey,
        });
      } else if (event.source === "extension-service") {
        // cinatra#5066. The extension states the cost of its own call, so it is
        // stored as given and no price table is read. `unit` and `quantity`
        // have no column yet; `credits_consumed` is not used for them, because
        // the unit can be anything.
        await insertUsageEvent({
          id: randomUUID(),
          occurredAt: new Date(event.occurredAt),
          source: "service",
          provider: event.provider,
          model: null,
          operation: event.operation,
          agentLabel: event.agentLabel,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          creditsConsumed: 0,
          costUsd: storableCostUsd(event.costUsd, `${event.provider} ${event.operation}`),
          idempotencyKey: event.idempotencyKey,
        });
      }
    } catch (err) {
      // Never throw from subscriber — a DB failure must not crash the LLM call
      console.error("[metric-cost-api] Failed to record usage event:", err);
    }
  });
}

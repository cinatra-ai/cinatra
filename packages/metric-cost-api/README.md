# @cinatra-ai/metric-cost-api

Computes pricing for captured LLM and connector usage events, persists cost and
token data to PostgreSQL, and serves the cost-analytics dashboard. It subscribes
to the usage-event stream from `@cinatra-ai/metric-usage-api`, prices each event,
and exposes summary, breakdown, time-series, budget, and OpenTelemetry-trace
queries used by the admin analytics screens and MCP primitives.

## Public API

- `createMetricsCostModule` — host module: registers capabilities, starts the subscriber.
- `startUsageEventSubscriber` — subscribes to usage events and persists priced rows. A `service` event carries its own cost, which is stored as given.
- `computeLlmCostUsd` — derive the USD cost of an LLM call from its usage. With `provider`, the price the provider's own connector states (`readPricing`) is read before the stored price list, and a stored price of that provider before one found by the model name alone. A statement that cannot be used, for example one dated on a day that does not exist, is not replaced by a price a person entered for another provider.
- `insertUsageEvent` — write a priced usage event.
- `readCostSummary`, `readCostByProvider`, `readCostByAgent`, `readCostBySkill` — cost rollups.
- `readCostTimeSeries`, `readRecentEvents` — cost over time and recent activity.
- `readTokenTimeSeries`, `readTokenByProvider` — token-usage queries.
- `readBudgetConfig` / `writeBudgetConfig` — budget alert configuration.
- `readLegacyCosts`, `insertLegacyCostEntry`, `updateLegacyCostEntry`, `deleteLegacyCostEntry` — one-time fixed-cost entries.
- `readModelPricing`, `upsertModelPricingRows`, `readModelPricingByModel`, `updateModelPricingRow` — model price table access.
- `runLiteLlmSync`, `runLiteLlmPricingSyncJob` — refresh the stored price list from the installed provider of the `model-price-list` capability.
- `readRecentTraces`, `readTracesByRunId` — OpenTelemetry span queries.
- `PostgresSpanExporter`, `traces`, `db` — OTel span exporter, table symbol, and database handle.
- `MetricsCostOverviewScreen`, `MetricsCostPricingScreen`, `MetricsTracesScreen` — analytics screens.
- Types: `CostSummaryRow`, `CostByProviderRow`, `CostByAgentRow`, `CostBySkillRow`, `CostTimeSeriesRow`, `BudgetConfig`, `LegacyCostEntry`, `ModelPricingRow`, `LiteLlmSyncResult`, `TokenTimeSeriesRow`, `TokenByProviderRow`, `TraceSpanRow`.

## Usage

```ts
import { computeLlmCostUsd, readCostSummary } from "@cinatra-ai/metric-cost-api";

const costUsd = await computeLlmCostUsd({
  model: "gpt-4o",
  inputTokens: 1200,
  outputTokens: 350,
});

const summary = await readCostSummary();
```

## Docs

See https://docs.cinatra.ai

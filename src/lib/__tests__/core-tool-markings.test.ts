/**
 * Core's own tools declare the five markings with these values (cinatra#6471, first
 * stage: the metric and dashboard tools).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the
 * registrations make them: a changed value, a missing `annotations` object or a new tool
 * of these registries fails until the table is changed with it.
 *
 * The last case pins that a marking on a core registration does not decide what the
 * delegated chat may call: core's chat class comes from the host's own declaration.
 */
// red-first-expect: expected undefined to be false
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { describe, expect, it } from "vitest";

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { registerDashboardPrimitives } from "../../../packages/dashboards/src/mcp/registry";
import { registerDashboardCubePrimitives } from "../../../packages/dashboards/src/mcp-cubes/registry";
import { registerMetricCostPrimitives } from "../../../packages/metric-cost-api/src/mcp/registry";
import { registerMetricUsagePrimitives } from "../../../packages/metric-usage-api/src/mcp/registry";

type Registered = Record<string, { annotations?: unknown }>;

/** Each registration a registry makes, by tool name. */
function registrationsOf(register: (server: never) => void): Registered {
  const seen: Registered = {};
  register({
    registerTool: (name: string, config: { annotations?: unknown }) => {
      seen[name] = config;
    },
    registerResource: () => undefined,
  } as never);
  return seen;
}

const markingsOf = (register: (server: never) => void) =>
  Object.fromEntries(Object.entries(registrationsOf(register)).map(([name, config]) => [name, config.annotations]));

/** A tool that only reads this instance's own store. */
const reads = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

describe("the markings of core's metric and dashboard tools", () => {
  it("the metric cost tools only read", () => {
    expect(markingsOf(registerMetricCostPrimitives)).toStrictEqual({
      metric_cost_summary: reads("LLM cost summary"),
      metric_cost_by_provider: reads("LLM cost by provider"),
      metric_cost_by_agent: reads("LLM cost by agent"),
      metric_cost_recent_events: reads("Recent LLM cost events"),
      metric_cost_budget_get: reads("LLM cost budget"),
      metric_cost_timeseries: reads("Daily LLM cost"),
    });
  });

  it("the metric usage tools only read", () => {
    expect(markingsOf(registerMetricUsagePrimitives)).toStrictEqual({
      metric_usage_events: reads("Daily token usage"),
      metric_usage_summary: reads("Token usage by provider"),
    });
  });

  it("the dashboard cube tools only read", () => {
    expect(markingsOf(registerDashboardCubePrimitives)).toStrictEqual({
      dashboards_cube_discover: reads("Discover data cubes"),
      dashboards_cube_validate: reads("Check a cube query"),
      dashboards_cube_load: reads("Run a cube query"),
      dashboards_cube_chart: reads("Chart a cube query"),
    });
  });

  it("the dashboard tools that write say so, and only the create adds without overwriting", () => {
    expect(markingsOf(registerDashboardPrimitives)).toStrictEqual({
      dashboards_list: reads("List dashboards"),
      dashboards_get: reads("Read a dashboard"),
      dashboards_create: { title: "Create a dashboard", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      dashboards_update: { title: "Update a dashboard", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      dashboards_publish: { title: "Publish a dashboard", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      dashboards_archive: { title: "Archive a dashboard", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    });
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const all: Registered = {
      ...registrationsOf(registerMetricCostPrimitives),
      ...registrationsOf(registerMetricUsagePrimitives),
      ...registrationsOf(registerDashboardCubePrimitives),
      ...registrationsOf(registerDashboardPrimitives),
    };
    expect(Object.keys(all)).toHaveLength(18);
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const [name, config] of Object.entries(all)) {
      const { annotations: _markings, ...unmarked } = config;
      // The marking's own answer (`onlyReads`, cinatra#6459) is no part of the chat class.
      const { onlyReads: _reads, ...plan } = planPrimitiveRegistration({ name, config, order: 0, host });
      const { onlyReads, ...unmarkedPlan } = planPrimitiveRegistration({ name, config: unmarked, order: 0, host });
      expect(onlyReads, name).toBe(false);
      expect(plan, name).toStrictEqual(unmarkedPlan);
    }
  });
});

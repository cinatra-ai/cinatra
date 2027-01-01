/**
 * Capability-surface consumption tests for the packages/agents connector
 * edges (cinatra#151 Stage 4). The CTA appointment-schedules action resolves
 * `appointment-schedules` from the REAL cross-compilation registry without
 * importing the Google Calendar connector package.
 *
 * Pinned here:
 *   - empty registry -> empty contributions (the connectors are
 *     acquirable-on-demand, NOT required — absence is a normal state);
 *   - structural validation (non-conforming impls skipped; malformed rows
 *     dropped);
 *   - per-provider failure isolation + deterministic packageName ordering
 *     (the chat-user-context consumer contract);
 *   - the userId is forwarded to each provider.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  registerCapabilityProvider,
  __resetCapabilityRegistry,
} from "@/lib/extension-capabilities-registry";
import {
  APPOINTMENT_SCHEDULES_CAPABILITY_ID,
} from "@cinatra-ai/sdk-extensions/internal";
import { listAppointmentSchedules } from "@/lib/appointment-schedules";

afterEach(() => {
  __resetCapabilityRegistry();
  vi.restoreAllMocks();
});

it("core no longer offers the agent builder a CRM list reader", async () => {
  const providers = await import("@/lib/crm-integration-providers");
  expect(Object.keys(providers)).not.toContain("resolveCrmListReader");
});

it("core no longer keeps a sender identity reader of its own", () => {
  expect(existsSync(join(__dirname, "..", "email-sender-identities.ts"))).toBe(false);
});

describe("listAppointmentSchedules", () => {
  it("returns [] when no provider is registered", async () => {
    expect(await listAppointmentSchedules("user-1")).toEqual([]);
  });

  it("collects schedules in deterministic provider order, forwards userId, drops malformed rows, isolates failures", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerCapabilityProvider(APPOINTMENT_SCHEDULES_CAPABILITY_ID, {
      packageName: "@test/zeta-calendar",
      impl: {
        getSchedules: () => [
          { title: "Z call", bookingPageUrl: "https://z.example/book" },
          { title: 42, bookingPageUrl: null },
        ],
      },
    });
    const getSchedules = vi.fn(async () => [
      { title: "A call", bookingPageUrl: "https://a.example/book" },
    ]);
    registerCapabilityProvider(APPOINTMENT_SCHEDULES_CAPABILITY_ID, {
      packageName: "@test/alpha-calendar",
      impl: { getSchedules },
    });
    registerCapabilityProvider(APPOINTMENT_SCHEDULES_CAPABILITY_ID, {
      packageName: "@test/broken-calendar",
      impl: {
        getSchedules: () => {
          throw new Error("host service not registered");
        },
      },
    });
    expect(await listAppointmentSchedules("user-42")).toEqual([
      { title: "A call", bookingPageUrl: "https://a.example/book" },
      { title: "Z call", bookingPageUrl: "https://z.example/book" },
    ]);
    expect(getSchedules).toHaveBeenCalledWith({ userId: "user-42" });
    expect(warn).toHaveBeenCalled();
  });
});

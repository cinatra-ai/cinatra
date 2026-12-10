import "server-only";

// Host-side resolution of `appointment-schedules` capability providers
// (cinatra#151 Stage 4): a connector holding per-user bookable appointment
// schedules (google-calendar's synced booking pages today) registers a
// structured provider from its own `register(ctx)`; the CTA server action
// (packages/agents cta-actions) resolves them HERE at call time — never by
// value-importing a connector package.
//
// Consumer-side hardening (the chat-user-context consumer pattern):
//   - deterministic order: providers sorted by packageName;
//   - structural validation: non-conforming impls/rows skipped with a warning;
//   - failure isolation: a throwing/rejecting provider is skipped with a
//     warning — degraded -> fewer/zero schedules, never a crash. With NO
//     provider registered (connector absent/inactive — it is acquirable-on-
//     demand, not required) the result is simply [].
//
// The read-only host tool `appointment_schedules_list` (cinatra#5291, end of
// this file) gives the same rows to an agent run's flow step that declares it
// in `metadata.cinatra.tools`. It reads the CAPABILITY, so a step that uses it
// names no connector. The user is the human subject of the trusted request
// frame (for an agent run, the run's invoking user from its on-behalf-of
// token), never a tool input.

import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  AppointmentScheduleEntry,
  AppointmentSchedulesProvider,
} from "@cinatra-ai/sdk-extensions";
import { APPOINTMENT_SCHEDULES_CAPABILITY_ID } from "@cinatra-ai/sdk-extensions/internal";
import type { McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";

function isAppointmentSchedulesProvider(impl: unknown): impl is AppointmentSchedulesProvider {
  if (typeof impl !== "object" || impl === null) return false;
  return typeof (impl as { getSchedules?: unknown }).getSchedules === "function";
}

function isScheduleEntry(value: unknown): value is AppointmentScheduleEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { title?: unknown; bookingPageUrl?: unknown };
  return typeof candidate.title === "string" && typeof candidate.bookingPageUrl === "string";
}

/**
 * Resolve the live appointment-schedule providers and collect the user's
 * bookable schedules. Fail-soft per provider; deterministic order; malformed
 * rows are dropped (with a warning).
 */
export async function listAppointmentSchedules(
  userId?: string,
): Promise<AppointmentScheduleEntry[]> {
  const providers = [...resolveCapabilityProviders(APPOINTMENT_SCHEDULES_CAPABILITY_ID)].sort(
    (a, b) => a.packageName.localeCompare(b.packageName),
  );
  const out: AppointmentScheduleEntry[] = [];
  for (const provider of providers) {
    if (!isAppointmentSchedulesProvider(provider.impl)) {
      console.warn(
        `[appointment-schedules] provider ${provider.packageName} has a non-conforming impl — skipped`,
      );
      continue;
    }
    try {
      const result = await provider.impl.getSchedules({ userId });
      if (!Array.isArray(result)) {
        console.warn(
          `[appointment-schedules] provider ${provider.packageName} returned a non-array — skipped`,
        );
        continue;
      }
      for (const row of result) {
        if (isScheduleEntry(row)) {
          out.push({ title: row.title, bookingPageUrl: row.bookingPageUrl });
        } else {
          console.warn(
            `[appointment-schedules] provider ${provider.packageName} returned a malformed schedule — dropped`,
          );
        }
      }
    } catch (err) {
      console.warn(
        `[appointment-schedules] provider ${provider.packageName} threw — skipped:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The read-only host tool `appointment_schedules_list` (cinatra#5291).
// ---------------------------------------------------------------------------

/** The tool's name. Registered as a STRING LITERAL below (the authz inventory
 *  builder reads `server.registerTool("<name>"`); this constant is for tests. */
export const APPOINTMENT_SCHEDULES_TOOL_NAME = "appointment_schedules_list";

/** The input schema: empty and strict. The user comes from the request frame,
 *  so an input that names a user, an organization or a scope is refused. */
export const appointmentSchedulesListSchema = z.object({}).strict();

export const APPOINTMENT_SCHEDULES_TOOL_DESCRIPTION =
  "List the booking pages (appointment schedules) of the invoking user, from " +
  "every connected source that provides them. Read-only. Takes no arguments: " +
  "the user comes from the request context. Returns { items: [{ id, title, url }], " +
  "total }; `id` is stable for the same booking page url. An empty list means " +
  "that no connected source provides a booking page for this user.";

/** The refusal reason when the request frame carries no human user. */
export const APPOINTMENT_SCHEDULES_NO_USER_REASON = "appointment_schedules_no_invoking_user";

/** One row of the tool's result. */
export type AppointmentScheduleItem = { id: string; title: string; url: string };

/** The tool's result. */
export type AppointmentSchedulesListResult = { items: AppointmentScheduleItem[]; total: number };

/** A stable id for a booking page: the capability gives none, so it is derived
 *  from the url (the same url always gives the same id). */
export function appointmentScheduleItemId(url: string): string {
  return `schedule-${createHash("sha256").update(url).digest("hex").slice(0, 16)}`;
}

/** The capability's rows as the tool's result. A url that two sources both
 *  give is listed once (the first), so every id in the result is unique. */
export function toAppointmentSchedulesListResult(
  entries: readonly AppointmentScheduleEntry[],
): AppointmentSchedulesListResult {
  const seen = new Set<string>();
  const items: AppointmentScheduleItem[] = [];
  for (const entry of entries) {
    const id = appointmentScheduleItemId(entry.bookingPageUrl);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, title: entry.title, url: entry.bookingPageUrl });
  }
  return { items, total: items.length };
}

export type AppointmentSchedulesToolDeps = {
  /** The human subject of the trusted request/run context, or null. */
  resolveSubjectUserId: () => Promise<string | null>;
  listSchedules: (userId: string) => Promise<AppointmentScheduleEntry[]>;
};

const DEFAULT_APPOINTMENT_SCHEDULES_TOOL_DEPS: AppointmentSchedulesToolDeps = {
  resolveSubjectUserId: async () => {
    // The trusted resolver the connector host ports use: the run/worker frame,
    // then the MCP request frame, which carries the run's invoking user for an
    // agent run's on-behalf-of token. Lazily imported, like the inventory tool.
    const { resolveExtensionActorSummary } = await import("@/lib/extension-host-actor");
    const summary = await resolveExtensionActorSummary();
    return summary?.userId ?? null;
  },
  listSchedules: (userId) => listAppointmentSchedules(userId),
};

/** Read the invoking user's booking pages, or refuse when there is no user. */
export async function readAppointmentSchedulesForCurrentActor(
  deps: AppointmentSchedulesToolDeps = DEFAULT_APPOINTMENT_SCHEDULES_TOOL_DEPS,
): Promise<
  | { ok: true; result: AppointmentSchedulesListResult }
  | { ok: false; reason: typeof APPOINTMENT_SCHEDULES_NO_USER_REASON }
> {
  const userId = await deps.resolveSubjectUserId();
  if (!userId) return { ok: false, reason: APPOINTMENT_SCHEDULES_NO_USER_REASON };
  return { ok: true, result: toAppointmentSchedulesListResult(await deps.listSchedules(userId)) };
}

function registerAppointmentSchedulesTool(server: McpRuntimeToolServer) {
  server.registerTool(
    "appointment_schedules_list",
    {
      title: "appointment_schedules_list",
      description: APPOINTMENT_SCHEDULES_TOOL_DESCRIPTION,
      inputSchema: appointmentSchedulesListSchema,
    },
    (async () => {
      const read = await readAppointmentSchedulesForCurrentActor();
      if (!read.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `${read.reason}: this tool reads the booking pages of the invoking user, and the request carries no user.`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(read.result) }],
        structuredContent: read.result as unknown as Record<string, unknown>,
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
  );
}

/** The host capability module that registers `appointment_schedules_list`. */
export function createAppointmentSchedulesMcpModule() {
  return { registerCapabilities: registerAppointmentSchedulesTool };
}

import { z } from "zod";

// ---------------------------------------------------------------------------
// Zod schemas for @cinatra-ai/trigger primitives.
// These mirror the field shape consumed by trigger-service.ts
// (setRunTriggerForActor / getRunTriggerForActor / deleteRunTriggerForActor).
// ---------------------------------------------------------------------------

export const runIdSchema = z.object({
  runId: z.string().min(1),
});

/** The choice as `trigger_config_get` returns it: the fields its frequency uses. The service refuses a missing one. */
const scheduleSelectionSchema = z.object({
  frequency: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]),
  interval: z.number().optional().describe("Repeat every N periods. For daily, weekly and monthly."),
  weekdays: z.array(z.number()).optional().describe("0=Sunday to 6=Saturday. For weekly."),
  quarterAnchor: z.enum(["start", "end"]).optional().describe("For quarterly."),
  yearlyMonth: z.number().optional().describe("1 to 12. For yearly."),
  monthlyMode: z.enum(["date", "weekday"]).optional().describe("For monthly, quarterly and yearly."),
  dayOfMonth: z.number().optional().describe("With monthlyMode date."),
  nthWeek: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional().describe("With monthlyMode weekday."),
  monthlyWeekday: z.number().optional().describe("0=Sunday to 6=Saturday. With monthlyMode weekday."),
  hour: z.number(),
  minute: z.number(),
});

export const triggerConfigSetSchema = z.object({
  runId: z.string().min(1),
  triggerType: z.enum(["immediate", "scheduled", "recurring"]),
  scheduledAt: z.string().datetime().nullable().optional(),
  cronExpression: z.string().nullable().optional(),
  selection: scheduleSelectionSchema.optional(),
  timezone: z.string().min(1).default("UTC"),
  enabled: z.boolean().default(true),
});

export type TriggerConfigSetInput = z.infer<typeof triggerConfigSetSchema>;
export type RunIdInput = z.infer<typeof runIdSchema>;

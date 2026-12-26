import { z } from "zod";

// ---------------------------------------------------------------------------
// Zod schemas for @cinatra-ai/trigger primitives.
// These mirror the field shape consumed by trigger-service.ts
// (setRunTriggerForActor / getRunTriggerForActor / deleteRunTriggerForActor).
// ---------------------------------------------------------------------------

export const runIdSchema = z.object({
  runId: z.string().min(1),
});

export const triggerConfigSetSchema = z.object({
  runId: z.string().min(1),
  triggerType: z.enum(["immediate", "scheduled", "recurring"]),
  scheduledAt: z.string().datetime().nullable().optional(),
  cronExpression: z.string().nullable().optional(),
  selection: z.object({
    frequency: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]),
    interval: z.number(), weekdays: z.array(z.number()), dayOfMonth: z.number(),
    monthlyMode: z.enum(["date", "weekday"]),
    nthWeek: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    monthlyWeekday: z.number(), quarterAnchor: z.enum(["start", "end"]),
    yearlyMonth: z.number(), hour: z.number(), minute: z.number(),
  }).optional(),
  timezone: z.string().min(1).default("UTC"),
  enabled: z.boolean().default(true),
});

export type TriggerConfigSetInput = z.infer<typeof triggerConfigSetSchema>;
export type RunIdInput = z.infer<typeof runIdSchema>;

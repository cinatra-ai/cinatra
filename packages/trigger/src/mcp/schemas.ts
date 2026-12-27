import { z } from "zod";
import { judgeRecurrence } from "@cinatra-ai/agents/trigger-recurrence";

// ---------------------------------------------------------------------------
// Zod schemas for @cinatra-ai/trigger primitives.
// These mirror the field shape consumed by trigger-service.ts
// (setRunTriggerForActor / getRunTriggerForActor / deleteRunTriggerForActor).
// ---------------------------------------------------------------------------

export const runIdSchema = z.object({
  runId: z.string().min(1),
});

const triggerConfig = z.object({
  runId: z.string().min(1),
  triggerType: z.enum(["immediate", "scheduled", "recurring"]),
  scheduledAt: z.string().datetime().nullable().optional(),
  cronExpression: z.string().min(1).nullable().optional(),
  selection: z.object({
    frequency: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]),
    interval: z.number().optional(),
    weekdays: z.array(z.number()).optional(),
    dayOfMonth: z.number().optional(),
    monthlyMode: z.enum(["date", "weekday"]).optional(),
    nthWeek: z.number().optional(),
    monthlyWeekday: z.number().optional(),
    quarterAnchor: z.enum(["start", "end"]).optional(),
    yearlyMonth: z.number().optional(),
    hour: z.number().optional(),
    minute: z.number().optional(),
  }).optional(),
  timezone: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
});

export const triggerConfigSetSchema = z.preprocess((value, ctx) => {
  const input = value as Record<string, unknown> | null;
  if (input?.triggerType === "recurring" && input.selection !== undefined) {
    const result = judgeRecurrence({ selection: input.selection }, input.timezone, Date.now());
    if ("error" in result) {
      ctx.addIssue({ code: "custom", message: result.error });
      return z.NEVER;
    }
  }
  return value;
}, triggerConfig);

export type TriggerConfigSetInput = z.infer<typeof triggerConfigSetSchema>;
export type RunIdInput = z.infer<typeof runIdSchema>;

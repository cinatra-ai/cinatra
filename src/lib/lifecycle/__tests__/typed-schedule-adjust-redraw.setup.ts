/**
 * THE FLOOR THE TYPED-ADJUST TIER STANDS ON (cinatra#2853, the second fix leg).
 *
 * The bound-card road's module graph opens its pool and reads the Better Auth
 * tables at IMPORT time — before any `beforeAll` hook runs — so a scratch schema
 * that gains its tables inside the hook is already too late. This is a vitest
 * `globalSetup`, which runs before the test module is loaded at all: it creates
 * the minimal `public` floor the store's cross-schema references point at, then
 * replays the store DDL and the grant ledger's own bootstrap into the throwaway
 * schema. `teardown` drops it again.
 *
 * Mirrors the shape and the reasoning of the sibling widget tier's setup; the
 * floor is deliberately minimal and cannot stand in for the real auth schema.
 */
import { scheduleSchema } from "@/lib/test-support/schedule-schema";
import { lentActionGrantSchemaQueries } from "@/lib/lent-action-grant-schema";

export const X2853_SCHEMA = process.env.CINATRA_X2853_SCHEMA ?? "";

export const { setup, teardown } = scheduleSchema(
  X2853_SCHEMA,
  "2853",
  lentActionGrantSchemaQueries,
);

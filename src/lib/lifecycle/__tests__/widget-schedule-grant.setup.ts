/**
 * THE FLOOR THIS TIER STANDS ON (cinatra#3052), built BEFORE the suite imports.
 *
 * The widget flow's module graph opens its pool and reads the Better Auth
 * tables at IMPORT time — before any `beforeAll` hook runs — so a scratch
 * database that gains its tables inside the hook is already too late. This is a
 * vitest `globalSetup`, which runs before the test module is loaded at all: it
 * creates the minimal `public` floor the store's cross-schema foreign keys and
 * the widget predicates point at, then replays the store DDL into the
 * throwaway schema. `teardown` drops it again.
 *
 * The floor is deliberately minimal and cannot stand in for the real auth
 * schema: enough columns for the references to resolve and for the seeds the
 * suite writes, in the spirit of `scripts/check-fresh-schema-ddl.mjs`'s own
 * precondition block rather than a copy of it. On a database provisioned the
 * repository's own way every statement is an `IF NOT EXISTS` no-op.
 */
import { scheduleSchema } from "@/lib/test-support/schedule-schema";

export const X3052_SCHEMA = process.env.CINATRA_X3052_SCHEMA ?? "";

export const { setup, teardown } = scheduleSchema(
  X3052_SCHEMA,
  "3052",
);

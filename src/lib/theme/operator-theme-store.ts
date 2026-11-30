import "server-only";

// THE STORE of the operator theme (cinatra#4730): one record per instance.
//
// It follows the instance-settings road the application already has: the
// instance toggles (`singleOrg`, `closedRegistration`) live as one JSON value
// under a connector-config key (src/lib/authz/instance-mode.ts, `instance_identity`)
// in the metadata table, read through `readConnectorConfigFromDatabase` with
// its 10 s per-process cache and written through `writeConnectorConfigToDatabase`,
// which refreshes that cache. No new table and no migration: the metadata table
// is part of the bootstrap DDL on every install.
//
// The read is synchronous and never throws: the root layout calls it on every
// request and renders the default look when the row is missing or unreadable.
// A row that does not pass the validator (a hand edit, a value from an older
// shape) is treated as absent, so a failing palette is never rendered.

import {
  deleteConnectorConfig,
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
} from "@/lib/database";
import type { OperatorThemeSet } from "./operator-theme";
import { validateOperatorTheme } from "./validate-overrides";

/** The connector-config key the record lives under. */
export const OPERATOR_THEME_CONFIG_KEY = "instance_appearance";

/**
 * The stored operator theme, validated on read, or `null` when none is stored
 * or the stored value does not pass (expert mode on read, so a shadow an admin
 * stored in expert mode still renders).
 */
export function readOperatorTheme(): OperatorThemeSet | null {
  try {
    const raw = readConnectorConfigFromDatabase<unknown>(OPERATOR_THEME_CONFIG_KEY, null);
    if (raw === null || raw === undefined) return null;
    const result = validateOperatorTheme(raw, { expert: true });
    return result.ok ? result.value : null;
  } catch {
    return null;
  }
}

/**
 * Persist an already VALIDATED set. Callers go through
 * `src/lib/admin/operator-theme-mutation.ts`, which validates, authorizes and
 * audits; this function is the sink and does not re-check authority.
 */
export function writeOperatorTheme(set: OperatorThemeSet): void {
  writeConnectorConfigToDatabase(OPERATOR_THEME_CONFIG_KEY, set);
}

/** Remove the record: the instance renders the pack's defaults again. */
export function clearOperatorTheme(): void {
  deleteConnectorConfig(OPERATOR_THEME_CONFIG_KEY);
}

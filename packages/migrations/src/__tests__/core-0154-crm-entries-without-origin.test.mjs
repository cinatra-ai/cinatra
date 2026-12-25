// core__0154 (cinatra#7129): the statements in order. Their effect on real rows
// is proven in src/lib/__tests__/integration/crm-entry-origin-7129.integration.test.ts.
import { describe, expect, it } from "vitest";

import {
  buildPurgeSql,
  CRM_ENTRY_TYPES,
  down,
  OBJECT_ID_REFERENCING_TABLES,
  up,
} from "../../../../migrations/core/core__0154_remove-crm-entries-without-origin.mjs";

const sql = buildPurgeSql();
const at = (text) => sql.findIndex((s) => s.includes(text));

describe("core__0154", () => {
  it("captures only the two entry types, and only without a named CRM", () => {
    expect(CRM_ENTRY_TYPES).toHaveLength(2);
    for (const type of CRM_ENTRY_TYPES) expect(sql[0]).toContain(`'${type}'`);
    expect(sql[0]).toContain("data->>'external_source'");
  });

  it("removes everything that names an entry before the entry, and events before their change set", () => {
    const last = sql.length - 1;
    expect(sql[last]).toBe("DELETE FROM objects WHERE id IN (SELECT id FROM _purge_crm_entry)");
    for (const table of OBJECT_ID_REFERENCING_TABLES) {
      expect(at(`DELETE FROM ${table} `)).toBeGreaterThan(0);
      expect(at(`DELETE FROM ${table} `)).toBeLessThan(last);
    }
    expect(at("DELETE FROM remote_effect_attempts ")).toBeLessThan(at("DELETE FROM object_change_event "));
    expect(at("DELETE FROM object_change_event ")).toBeLessThan(at("DELETE FROM change_set "));
  });

  it("runs every statement, and cannot be undone", () => {
    const ran = [];
    up({ sql: (text) => ran.push(text) });
    expect(ran).toEqual(sql.map((s) => `${s};`));
    expect(() => down({})).toThrow(/irreversible/);
  });
});

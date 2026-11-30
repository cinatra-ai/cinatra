/**
 * What the extension-data tool will compile, and what it refuses
 * (cinatra#3031, epic #3023 W7; plan (C) enabler 0.25).
 *
 * "operating only on the calling extension's declared tables and declared
 * columns — select, insert, update and delete on the caller's own rows — with
 * the caller derived from the run's extension identity, the organisation column
 * injected by the host, parameters only, no raw statement".
 *
 * Every one of those clauses is a property of ONE pure function, so it is read
 * here as text rather than inferred from a database's behaviour: the statement
 * this builder emits IS the whole surface an extension can reach.
 */
import { describe, expect, it } from "vitest";

import {
  buildExtensionDataStatement,
  EXTENSION_DATA_MAX_IN_TEXT_LENGTH,
  EXTENSION_DATA_MAX_LIMIT,
  ExtensionDataRefusal,
  runExtensionDataOperation,
} from "@/lib/extension-data-tool";
import { parseDeclaredTables } from "@cinatra-ai/sdk-extensions/manifest";
import { WORKSPACE_SCOPE_SENTINEL } from "@/lib/assignment-scope";

const PACKAGE = "@cinatra-ai/w7-fixture";
const SCHEMA = "cinatra";
const TABLES = parseDeclaredTables(
  [
    {
      name: "idea_reservations",
      organizationColumn: "org_id",
      columns: [
        { name: "id", type: "text", notNull: true, primaryKey: true },
        { name: "org_id", type: "text", notNull: true },
        { name: "idea_artifact_id", type: "text", notNull: true },
        { name: "state", type: "text", notNull: true },
      ],
    },
  ],
  PACKAGE,
);

const build = (request: Parameters<typeof buildExtensionDataStatement>[0]["request"]) =>
  buildExtensionDataStatement({
    packageName: PACKAGE,
    schemaName: SCHEMA,
    tables: TABLES,
    orgId: "org-w7",
    request,
  });

/**
 * A second declared table whose rows belong to ONE RUN (cinatra#3249): it names
 * its run column beside its organisation column, and the host binds the one
 * exactly as it binds the other.
 */
const RUN_BOUND_TABLES = parseDeclaredTables(
  [
    {
      name: "run_reservations",
      organizationColumn: "org_id",
      runColumn: "run_id",
      columns: [
        { name: "id", type: "text", notNull: true, primaryKey: true },
        { name: "org_id", type: "text", notNull: true },
        { name: "run_id", type: "text", notNull: true },
        { name: "state", type: "text", notNull: true },
      ],
    },
  ],
  PACKAGE,
);
const RUN_BOUND_PHYSICAL = "ext_cinatra_ai_w7_fixture_run_reservations";
const RUN = "run-3249";

const buildRunBound = (request: Parameters<typeof buildExtensionDataStatement>[0]["request"]) =>
  buildExtensionDataStatement({
    packageName: PACKAGE,
    schemaName: SCHEMA,
    tables: RUN_BOUND_TABLES,
    orgId: "org-w7",
    runId: RUN,
    request,
  });

/**
 * A THIRD declared table, bound to the run AND to the SCOPE that run belongs
 * to (cinatra#3249, decision A per scope): the kind of scope and the id inside
 * it, in the host's own per-scope vocabulary — the workspace, an organisation,
 * a team, a project, a person's own scope.
 */
const SCOPE_BOUND_TABLES = parseDeclaredTables(
  [
    {
      name: "scope_reservations",
      organizationColumn: "org_id",
      runColumn: "run_id",
      scopeKindColumn: "scope_kind",
      scopeIdColumn: "scope_id",
      columns: [
        { name: "id", type: "text", notNull: true, primaryKey: true },
        { name: "org_id", type: "text", notNull: true },
        { name: "run_id", type: "text", notNull: true },
        { name: "scope_kind", type: "text", notNull: true },
        { name: "scope_id", type: "text", notNull: true },
        { name: "state", type: "text", notNull: true },
      ],
    },
  ],
  PACKAGE,
);
const SCOPE_BOUND_PHYSICAL = "ext_cinatra_ai_w7_fixture_scope_reservations";
/** The scope THIS run belongs to — the host's value, read off the run. */
const SCOPE = { kind: "project", id: "project-77" } as const;

const buildScopeBound = (
  request: Parameters<typeof buildExtensionDataStatement>[0]["request"],
  // `null` is this helper's "the call carries NO scope": an explicit
  // `undefined` would re-apply the default and prove nothing.
  scope: { kind: "workspace" | "organization" | "team" | "project" | "user"; id: string } | null = SCOPE,
) =>
  buildExtensionDataStatement({
    packageName: PACKAGE,
    schemaName: SCHEMA,
    tables: SCOPE_BOUND_TABLES,
    orgId: "org-w7",
    runId: RUN,
    scope: scope ?? undefined,
    request,
  });

describe("the statement the tool compiles", () => {
  it("selects from the prefixed physical table, with the organisation injected first", () => {
    const c = build({ operation: "select", table: "idea_reservations", where: { state: "reserved" } });
    expect(c.text).toBe(
      'SELECT "id", "org_id", "idea_artifact_id", "state" FROM ' +
        '"cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations" ' +
        'WHERE "org_id" = $1 AND "state" = $2 LIMIT 100',
    );
    expect(c.values).toEqual(["org-w7", "reserved"]);
    expect(c.physicalTable).toBe("ext_cinatra_ai_w7_fixture_idea_reservations");
  });

  it("inserts with the organisation the HOST supplies", () => {
    const c = build({
      operation: "insert",
      table: "idea_reservations",
      values: { id: "r1", idea_artifact_id: "a1", state: "reserved" },
    });
    expect(c.text).toContain('INSERT INTO "cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations"');
    expect(c.text).toContain('("org_id", "id", "idea_artifact_id", "state") VALUES ($1, $2, $3, $4)');
    expect(c.values[0]).toBe("org-w7");
    expect(c.rowKeys).toEqual({ id: "r1", idea_artifact_id: "a1", state: "reserved" });
  });

  it("updates and deletes only inside the run's organisation", () => {
    const u = build({
      operation: "update",
      table: "idea_reservations",
      values: { state: "drafted" },
      where: { id: "r1" },
    });
    expect(u.text).toBe(
      'UPDATE "cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations" SET "state" = $1 ' +
        'WHERE "org_id" = $2 AND "id" = $3 ' +
        'RETURNING "id", "org_id", "idea_artifact_id", "state"',
    );
    const d = build({ operation: "delete", table: "idea_reservations", where: { id: "r1" } });
    expect(d.text).toContain('WHERE "org_id" = $1 AND "id" = $2');
  });

  it("passes every caller value as a PARAMETER, never as text in the statement", () => {
    const c = build({
      operation: "select",
      table: "idea_reservations",
      where: { id: "'; DROP TABLE objects; --" },
    });
    expect(c.text).not.toContain("DROP TABLE");
    expect(c.values).toContain("'; DROP TABLE objects; --");
  });

  it("caps the page a select may ask for", () => {
    const c = build({ operation: "select", table: "idea_reservations", limit: 10_000 });
    expect(c.text).toContain(`LIMIT ${EXTENSION_DATA_MAX_LIMIT}`);
  });
});

describe("what the tool refuses", () => {
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e as ExtensionDataRefusal;
    }
    throw new Error("expected a refusal");
  };

  it("a table the calling extension does not declare", () => {
    const e = refusal(() => build({ operation: "select", table: "objects" }));
    expect(e.reason).toBe("table-not-declared");
    expect(e.message).toContain("does not declare a table named");
  });

  it("a column the table does not declare, in a filter or in a value", () => {
    expect(refusal(() => build({ operation: "select", table: "idea_reservations", where: { nope: 1 } })).reason).toBe(
      "column-not-declared",
    );
    expect(
      refusal(() =>
        build({ operation: "insert", table: "idea_reservations", values: { nope: 1 } }),
      ).reason,
    ).toBe("column-not-declared");
    expect(
      refusal(() =>
        build({ operation: "select", table: "idea_reservations", columns: ["nope"] }),
      ).reason,
    ).toBe("column-not-declared");
  });

  it("a request that tries to name the organisation itself", () => {
    expect(
      refusal(() =>
        build({ operation: "select", table: "idea_reservations", where: { org_id: "other-org" } }),
      ).reason,
    ).toBe("organisation-is-the-hosts");
    expect(
      refusal(() =>
        build({ operation: "insert", table: "idea_reservations", values: { org_id: "other-org" } }),
      ).reason,
    ).toBe("organisation-is-the-hosts");
  });

  it("a run with no organisation — rather than reading across tenants", () => {
    const e = refusal(() =>
      buildExtensionDataStatement({
        packageName: PACKAGE,
        schemaName: SCHEMA,
        tables: TABLES,
        orgId: "",
        request: { operation: "select", table: "idea_reservations" },
      }),
    );
    expect(e.reason).toBe("no-organisation");
  });

  it("an operation outside select / insert / update / delete", () => {
    const e = refusal(() =>
      build({ operation: "truncate" as never, table: "idea_reservations" }),
    );
    expect(e.reason).toBe("unknown-operation");
  });
});

// ---------------------------------------------------------------------------
// THE TWO CONDITIONAL OPERATIONS (cinatra#3525).
//
// The step of an extension's run that reserves one row of its own table needs
// the decision to be the database's: a conditional insert whose conflict is
// reported as a conflict, and a conditional update that moves rows only while
// the columns the caller names still carry what it expects. Both are scoped to
// the calling extension's own declared table and its own declared columns.
// ---------------------------------------------------------------------------

const ROW = { id: "r1", idea_artifact_id: "a1", state: "reserved" };

/** The same reader the refusal cases above use, at this file's own scope. */
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as ExtensionDataRefusal;
  }
  throw new Error("expected a refusal");
};

describe("the conditional insert the tool compiles", () => {
  it("is ONE statement: it inserts, or it hands back the row that won", () => {
    const c = build({
      operation: "insertIfAbsent",
      table: "idea_reservations",
      row: ROW,
      conflictKeys: ["idea_artifact_id"],
    });
    expect(c.resultShape).toBe("insertIfAbsent");
    // One round trip: one statement, no separator, no second read.
    expect(c.text.split(";")).toHaveLength(1);
    expect(c.text).toContain(
      'INSERT INTO "cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations" ' +
        '("org_id", "id", "idea_artifact_id", "state") VALUES ($1, $2, $3, $4)',
    );
    expect(c.text).toContain("ON CONFLICT DO NOTHING");
    expect(c.text).toContain("UNION ALL");
    // The fallback read is the caller's own row, inside the run's organisation.
    expect(c.text).toContain('WHERE "org_id" = $5 AND "idea_artifact_id" = $6');
    // The projection is named three times and each naming is the same list.
    expect(c.text.split('"id", "org_id", "idea_artifact_id", "state"')).toHaveLength(4);
    expect(c.values).toEqual(["org-w7", "r1", "a1", "reserved", "org-w7", "a1"]);
    expect(c.physicalTable).toBe("ext_cinatra_ai_w7_fixture_idea_reservations");
    expect(c.rowKeys).toEqual(ROW);
  });

  it("refuses a conflict key the row does not carry", () => {
    const e = refusal(() =>
      build({
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: ROW,
        conflictKeys: ["id", "state", "missing_here"],
      }),
    );
    expect(e.reason).toBe("column-not-declared");
  });

  it("refuses a conflict key that names the organisation the host injects", () => {
    const e = refusal(() =>
      build({
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: ROW,
        conflictKeys: ["org_id"],
      }),
    );
    expect(e.reason).toBe("organisation-is-the-hosts");
  });

  it("refuses a conditional insert that names no conflict at all", () => {
    const e = refusal(() =>
      build({ operation: "insertIfAbsent", table: "idea_reservations", row: ROW }),
    );
    expect(e.reason).toBe("no-conflict-keys");
  });

  it("refuses a conflict key the row leaves out", () => {
    const e = refusal(() =>
      build({
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: { idea_artifact_id: "a1" },
        conflictKeys: ["id"],
      }),
    );
    expect(e.reason).toBe("conflict-key-not-in-row");
  });

  it("names a repeated projection column once, so the common table stays unambiguous", () => {
    const c = build({
      operation: "insertIfAbsent",
      table: "idea_reservations",
      columns: ["id", "state", "id"],
      row: ROW,
      conflictKeys: ["idea_artifact_id"],
    });
    expect(c.text).toContain('RETURNING "id", "state")');
    expect(c.text).not.toContain('"id", "state", "id"');
    // The plain operations keep the projection the caller wrote.
    expect(
      build({
        operation: "select",
        table: "idea_reservations",
        columns: ["id", "state", "id"],
      }).text,
    ).toContain('SELECT "id", "state", "id" FROM');
  });

  it("matches a null conflict key with IS NOT DISTINCT FROM, since = NULL never matches", () => {
    const c = build({
      operation: "insertIfAbsent",
      table: "idea_reservations",
      row: { id: "r1", idea_artifact_id: null, state: "reserved" },
      conflictKeys: ["idea_artifact_id"],
    });
    expect(c.text).toContain('"idea_artifact_id" IS NOT DISTINCT FROM $6');
    expect(c.values[5]).toBeNull();
  });

  it("refuses a conditional insert with no row to write", () => {
    const e = refusal(() =>
      build({ operation: "insertIfAbsent", table: "idea_reservations", conflictKeys: ["id"] }),
    );
    expect(e.reason).toBe("no-values");
  });
});

describe("the conditional update the tool compiles", () => {
  it("moves the rows the caller names only while its columns still hold what it expects", () => {
    const c = build({
      operation: "updateWhere",
      table: "idea_reservations",
      set: { state: "drafted" },
      where: { id: "r1" },
      expect: { state: "reserved" },
    });
    expect(c.text).toBe(
      'UPDATE "cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations" SET "state" = $1 ' +
        'WHERE "org_id" = $2 AND "id" = $3 AND "state" = $4',
    );
    expect(c.values).toEqual(["drafted", "org-w7", "r1", "reserved"]);
    expect(c.resultShape).toBe("updated");
  });

  it("is an ordinary scoped update when the caller expects nothing in particular", () => {
    const c = build({
      operation: "updateWhere",
      table: "idea_reservations",
      set: { state: "drafted" },
      where: { id: "r1" },
    });
    expect(c.values).toEqual(["drafted", "org-w7", "r1"]);
  });

  it("refuses a set, a filter or an expectation the table does not declare", () => {
    expect(
      refusal(() =>
        build({ operation: "updateWhere", table: "idea_reservations", set: { nope: 1 } }),
      ).reason,
    ).toBe("column-not-declared");
    expect(
      refusal(() =>
        build({
          operation: "updateWhere",
          table: "idea_reservations",
          set: { state: "drafted" },
          expect: { nope: 1 },
        }),
      ).reason,
    ).toBe("column-not-declared");
  });

  it("matches a null expectation and a null filter with IS NOT DISTINCT FROM", () => {
    const c = build({
      operation: "updateWhere",
      table: "idea_reservations",
      set: { state: "drafted" },
      where: { idea_artifact_id: null },
      expect: { state: null },
    });
    expect(c.text).toBe(
      'UPDATE "cinatra"."ext_cinatra_ai_w7_fixture_idea_reservations" SET "state" = $1 ' +
        'WHERE "org_id" = $2 AND "idea_artifact_id" IS NOT DISTINCT FROM $3 ' +
        'AND "state" IS NOT DISTINCT FROM $4',
    );
    expect(c.values).toEqual(["drafted", "org-w7", null, null]);
  });

  it("refuses a conditional update that sets nothing", () => {
    const e = refusal(() => build({ operation: "updateWhere", table: "idea_reservations" }));
    expect(e.reason).toBe("no-values");
  });
});

describe("the run a run-bound table's rows belong to (cinatra#3249)", () => {
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e as ExtensionDataRefusal;
    }
    throw new Error("expected a refusal");
  };

  it("fills the run column from the BOUND run on insertIfAbsent, unnamed by the caller", () => {
    const c = buildRunBound({
      operation: "insertIfAbsent",
      table: "run_reservations",
      row: { id: "r1", state: "reserved" },
      conflictKeys: ["id"],
    });
    expect(c.text).toContain('("org_id", "run_id", "id", "state") VALUES ($1, $2, $3, $4)');
    // The conflict lookup stays inside the org, and the run decides the ORDER
    // rather than the membership: this run's own row is preferred, a sibling
    // run's row of the same scope is still found when this run has none.
    expect(c.text).toContain('WHERE "org_id" = $5 AND "id" = $6 ORDER BY ("run_id" = $7) DESC');
    expect(c.values).toEqual(["org-w7", RUN, "r1", "reserved", "org-w7", "r1", RUN]);
    expect(c.physicalTable).toBe(RUN_BOUND_PHYSICAL);
    // The audit's row keys name what the CALLER wrote, as they do today.
    expect(c.rowKeys).toEqual({ id: "r1", state: "reserved" });
  });

  it("fills the run column on the plain insert the same way", () => {
    const c = buildRunBound({
      operation: "insert",
      table: "run_reservations",
      values: { id: "r1", state: "reserved" },
    });
    expect(c.text).toContain('("org_id", "run_id", "id", "state") VALUES ($1, $2, $3, $4)');
    expect(c.values.slice(0, 2)).toEqual(["org-w7", RUN]);
  });

  it("substitutes the bound run on a select asking for THIS RUN'S rows", () => {
    const c = buildRunBound({
      operation: "select",
      table: "run_reservations",
      where: { state: "reserved", run_id: { boundRun: true } },
    });
    expect(c.text).toBe(
      'SELECT "id", "org_id", "state" FROM ' +
        `"cinatra"."${RUN_BOUND_PHYSICAL}" ` +
        'WHERE "org_id" = $1 AND "state" = $2 AND "run_id" = $3 LIMIT 100',
    );
    expect(c.values).toEqual(["org-w7", "reserved", RUN]);
    // The marker is the host's own value, never a row key the caller chose.
    expect(c.rowKeys).toEqual({ state: "reserved" });
  });

  it("substitutes the bound run on a conditional update asking for THIS RUN'S rows", () => {
    const c = buildRunBound({
      operation: "updateWhere",
      table: "run_reservations",
      set: { state: "drafted" },
      where: { run_id: { boundRun: true }, id: "r1" },
      expect: { state: "reserved" },
    });
    expect(c.text).toBe(
      `UPDATE "cinatra"."${RUN_BOUND_PHYSICAL}" SET "state" = $1 ` +
        'WHERE "org_id" = $2 AND "run_id" = $3 AND "id" = $4 AND "state" = $5',
    );
    expect(c.values).toEqual(["drafted", "org-w7", RUN, "r1", "reserved"]);
  });

  /**
   * THE RUN COLUMN IS NOT PROJECTED (adopted from the convergence round). The
   * organisation and the scope may be projected — every row a call can reach
   * carries the one organisation and the one scope the call already stands in —
   * but the run is no floor, so a scope-wide read reaches SIBLING runs' rows,
   * and projecting the column would hand the module their run identifiers.
   */
  it("keeps the run column out of the default projection", () => {
    const c = buildRunBound({ operation: "select", table: "run_reservations" });
    expect(c.text).toContain('SELECT "id", "org_id", "state" FROM');
    expect(c.text).not.toContain('"run_id"');
  });

  it("refuses a request that names the run column in its PROJECTION", () => {
    const e = refusal(() =>
      buildRunBound({
        operation: "select",
        table: "run_reservations",
        columns: ["id", "run_id"],
      }),
    );
    expect(e.reason).toBe("run-is-the-hosts");
    expect(e.message).toContain("in a projection either");
  });

  it("leaves a table that binds no run projecting every declared column", () => {
    const c = build({ operation: "select", table: "idea_reservations" });
    expect(c.text).toContain('SELECT "id", "org_id", "idea_artifact_id", "state" FROM');
  });

  it("refuses a LITERAL run value in a where clause", () => {
    const e = refusal(() =>
      buildRunBound({
        operation: "select",
        table: "run_reservations",
        where: { run_id: "another-run" },
      }),
    );
    expect(e.reason).toBe("run-is-the-hosts");
    expect(e.message).toContain('the run column "run_id" is bound by the host');
  });

  it("refuses a caller that names the run column in the row it writes", () => {
    const e = refusal(() =>
      buildRunBound({
        operation: "insertIfAbsent",
        table: "run_reservations",
        row: { id: "r1", run_id: "another-run" },
        conflictKeys: ["id"],
      }),
    );
    expect(e.reason).toBe("run-is-the-hosts");
  });

  it("refuses the run column in a conditional update's `set` and in its `expect`", () => {
    expect(
      refusal(() =>
        buildRunBound({
          operation: "updateWhere",
          table: "run_reservations",
          set: { run_id: "another-run" },
        }),
      ).reason,
    ).toBe("run-is-the-hosts");
    expect(
      refusal(() =>
        buildRunBound({
          operation: "updateWhere",
          table: "run_reservations",
          set: { state: "drafted" },
          expect: { run_id: "another-run" },
        }),
      ).reason,
    ).toBe("run-is-the-hosts");
  });

  it("refuses the marker on a column that is not the declared run column", () => {
    const e = refusal(() =>
      buildRunBound({
        operation: "select",
        table: "run_reservations",
        where: { state: { boundRun: true } },
      }),
    );
    expect(e.reason).toBe("bound-run-marker-not-the-run-column");
  });

  it("refuses a run-bound table when the call carries no run at all", () => {
    const e = refusal(() =>
      buildExtensionDataStatement({
        packageName: PACKAGE,
        schemaName: SCHEMA,
        tables: RUN_BOUND_TABLES,
        orgId: "org-w7",
        request: { operation: "insert", table: "run_reservations", values: { id: "r1", state: "s" } },
      }),
    );
    expect(e.reason).toBe("no-run");
  });

  it("leaves a table that declares NO run column exactly as it was", () => {
    const c = build({
      operation: "insertIfAbsent",
      table: "idea_reservations",
      row: { id: "r1", idea_artifact_id: "a1", state: "reserved" },
      conflictKeys: ["idea_artifact_id"],
    });
    expect(c.text).toContain('("org_id", "id", "idea_artifact_id", "state") VALUES ($1, $2, $3, $4)');
    expect(c.text).toContain('WHERE "org_id" = $5 AND "idea_artifact_id" = $6');
    expect(c.values).toEqual(["org-w7", "r1", "a1", "reserved", "org-w7", "a1"]);
    // And the marker means nothing there: the table binds its rows to no run.
    expect(
      refusal(() =>
        build({
          operation: "select",
          table: "idea_reservations",
          where: { state: { boundRun: true } },
        }),
      ).reason,
    ).toBe("bound-run-marker-not-the-run-column");
  });
});

describe("the scope a scope-bound table's rows belong to (cinatra#3249, per scope)", () => {
  const refusal = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e as ExtensionDataRefusal;
    }
    throw new Error("expected a refusal");
  };

  it("fills the run AND the scope columns from the BOUND run on insertIfAbsent", () => {
    const c = buildScopeBound({
      operation: "insertIfAbsent",
      table: "scope_reservations",
      row: { id: "r1", state: "reserved" },
      conflictKeys: ["id"],
    });
    expect(c.text).toContain(
      '("org_id", "run_id", "scope_kind", "scope_id", "id", "state") ' +
        "VALUES ($1, $2, $3, $4, $5, $6)",
    );
    // The row the conflict keys stand under is looked for inside the bound
    // SCOPE, as it is looked for inside the organisation — and NOT inside the
    // bound run, which is no floor: the run only orders the two candidates.
    expect(c.text).toContain(
      'WHERE "org_id" = $7 AND "scope_kind" = $8 AND "scope_id" = $9 AND "id" = $10 ' +
        'ORDER BY ("run_id" = $11) DESC',
    );
    expect(c.values).toEqual([
      "org-w7",
      RUN,
      "project",
      "project-77",
      "r1",
      "reserved",
      "org-w7",
      "project",
      "project-77",
      "r1",
      RUN,
    ]);
    expect(c.physicalTable).toBe(SCOPE_BOUND_PHYSICAL);
    // The audit's row keys still name only what the CALLER wrote.
    expect(c.rowKeys).toEqual({ id: "r1", state: "reserved" });
  });

  /**
   * THE SCOPE-WIDE RESERVATION (adopted from the convergence round). A pack
   * whose reservation belongs to the SCOPE declares its unique index across the
   * scope, so a second run's insert collides with the FIRST run's row. The
   * fallback that answers "the row that won" therefore may not be narrowed to
   * the inserting run: it would answer "not inserted, and no row" about a row
   * an ordinary select of the same scope hands straight back.
   */
  it("finds a SIBLING run's row as the row that won, inside the same scope", () => {
    const c = buildScopeBound({
      operation: "insertIfAbsent",
      table: "scope_reservations",
      row: { id: "r1", state: "reserved" },
      conflictKeys: ["state"],
    });
    // The fallback's membership is the organisation and the scope, never the run.
    const fallback = c.text.slice(c.text.indexOf("UNION ALL"));
    const membership = fallback.slice(0, fallback.indexOf("ORDER BY"));
    expect(membership).toContain('WHERE "org_id" = $7 AND "scope_kind" = $8 AND "scope_id" = $9');
    expect(membership).not.toContain('"run_id" = $');
    // The run decides the ORDER instead, so this run's own row still wins when
    // both it and a sibling's satisfy the conflict keys.
    expect(fallback).toContain('ORDER BY ("run_id" = $11) DESC');
    expect(c.values.slice(6)).toEqual(["org-w7", "project", "project-77", "reserved", RUN]);
  });

  it("fills the scope columns on the plain insert the same way", () => {
    const c = buildScopeBound({
      operation: "insert",
      table: "scope_reservations",
      values: { id: "r1", state: "reserved" },
    });
    expect(c.text).toContain(
      '("org_id", "run_id", "scope_kind", "scope_id", "id", "state") ' +
        "VALUES ($1, $2, $3, $4, $5, $6)",
    );
    expect(c.values.slice(0, 4)).toEqual(["org-w7", RUN, "project", "project-77"]);
  });

  it("substitutes the bound scope on a select asking for THIS SCOPE'S rows", () => {
    const c = buildScopeBound({
      operation: "select",
      table: "scope_reservations",
      where: {
        state: "reserved",
        scope_kind: { boundScope: true },
        scope_id: { boundScope: true },
      },
    });
    expect(c.text).toBe(
      'SELECT "id", "org_id", "scope_kind", "scope_id", "state" FROM ' +
        `"cinatra"."${SCOPE_BOUND_PHYSICAL}" ` +
        // The scope stands with the organisation, ahead of the caller's own
        // predicates: it is the floor every statement on this table carries,
        // and naming the marker asks for the predicate the host adds anyway.
        'WHERE "org_id" = $1 AND "scope_kind" = $2 AND "scope_id" = $3 AND "state" = $4 LIMIT 100',
    );
    expect(c.values).toEqual(["org-w7", "project", "project-77", "reserved"]);
    // The marker is the host's own value, never a row key the caller chose.
    expect(c.rowKeys).toEqual({ state: "reserved" });
  });

  it("asks for this SCOPE'S rows across runs, and for this RUN'S rows, with the two markers", () => {
    const c = buildScopeBound({
      operation: "select",
      table: "scope_reservations",
      where: {
        run_id: { boundRun: true },
        scope_kind: { boundScope: true },
        scope_id: { boundScope: true },
      },
    });
    expect(c.text).toContain(
      'WHERE "org_id" = $1 AND "scope_kind" = $2 AND "scope_id" = $3 AND "run_id" = $4',
    );
    expect(c.values).toEqual(["org-w7", "project", "project-77", RUN]);
  });

  it("substitutes the bound scope on a conditional update", () => {
    const c = buildScopeBound({
      operation: "updateWhere",
      table: "scope_reservations",
      set: { state: "drafted" },
      where: { scope_kind: { boundScope: true }, scope_id: { boundScope: true }, id: "r1" },
      expect: { state: "reserved" },
    });
    expect(c.text).toBe(
      `UPDATE "cinatra"."${SCOPE_BOUND_PHYSICAL}" SET "state" = $1 ` +
        'WHERE "org_id" = $2 AND "scope_kind" = $3 AND "scope_id" = $4 AND "id" = $5 ' +
        'AND "state" = $6',
    );
    expect(c.values).toEqual(["drafted", "org-w7", "project", "project-77", "r1", "reserved"]);
  });

  it("refuses a LITERAL scope value in a where clause", () => {
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "select",
          table: "scope_reservations",
          where: { scope_id: "another-project" },
        }),
      ).reason,
    ).toBe("scope-is-the-hosts");
    const e = refusal(() =>
      buildScopeBound({
        operation: "select",
        table: "scope_reservations",
        where: { scope_kind: "organization" },
      }),
    );
    expect(e.reason).toBe("scope-is-the-hosts");
    expect(e.message).toContain("is bound by the host");
  });

  it("refuses a caller that names a scope column in the row it writes, or sets or expects one", () => {
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "insertIfAbsent",
          table: "scope_reservations",
          row: { id: "r1", scope_id: "another-project" },
          conflictKeys: ["id"],
        }),
      ).reason,
    ).toBe("scope-is-the-hosts");
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "updateWhere",
          table: "scope_reservations",
          set: { scope_kind: "team" },
        }),
      ).reason,
    ).toBe("scope-is-the-hosts");
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "updateWhere",
          table: "scope_reservations",
          set: { state: "drafted" },
          expect: { scope_id: "another-project" },
        }),
      ).reason,
    ).toBe("scope-is-the-hosts");
  });

  it("refuses the scope marker on a column that is not a declared scope column", () => {
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "select",
          table: "scope_reservations",
          where: { state: { boundScope: true } },
        }),
      ).reason,
    ).toBe("bound-scope-marker-not-a-scope-column");
    // And the two markers do not stand in for each other.
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "select",
          table: "scope_reservations",
          where: { run_id: { boundScope: true } },
        }),
      ).reason,
    ).toBe("bound-scope-marker-not-a-scope-column");
    expect(
      refusal(() =>
        buildScopeBound({
          operation: "select",
          table: "scope_reservations",
          where: { scope_id: { boundRun: true } },
        }),
      ).reason,
    ).toBe("bound-run-marker-not-the-run-column");
  });

  it("refuses a scope-bound table when the call carries no scope at all", () => {
    const e = refusal(() =>
      buildScopeBound(
        { operation: "insert", table: "scope_reservations", values: { id: "r1", state: "s" } },
        null,
      ),
    );
    expect(e.reason).toBe("no-scope");
  });

  it("carries the WORKSPACE arm, whose id is the storage sentinel the host already uses", () => {
    const c = buildScopeBound(
      {
        operation: "select",
        table: "scope_reservations",
        where: { scope_kind: { boundScope: true }, scope_id: { boundScope: true } },
      },
      { kind: "workspace", id: WORKSPACE_SCOPE_SENTINEL },
    );
    expect(c.values).toEqual(["org-w7", "workspace", WORKSPACE_SCOPE_SENTINEL]);
  });

  it("leaves a run-bound table that declares NO scope columns exactly as it was", () => {
    const c = buildRunBound({
      operation: "insertIfAbsent",
      table: "run_reservations",
      row: { id: "r1", state: "reserved" },
      conflictKeys: ["id"],
    });
    expect(c.text).toContain('("org_id", "run_id", "id", "state") VALUES ($1, $2, $3, $4)');
    expect(c.values).toEqual(["org-w7", RUN, "r1", "reserved", "org-w7", "r1", RUN]);
    // And the scope marker means nothing there: the table binds its rows to no scope.
    expect(
      refusal(() =>
        buildRunBound({
          operation: "select",
          table: "run_reservations",
          where: { state: { boundScope: true } },
        }),
      ).reason,
    ).toBe("bound-scope-marker-not-a-scope-column");
  });
});

describe("what the tool hands the calling extension back", () => {
  const fakeClient = (payload: { rows: unknown[]; rowCount: number }) => {
    const statements: string[] = [];
    return {
      statements,
      query: async (text: string) => {
        statements.push(text);
        if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE)/.test(text)) return { rows: [], rowCount: 0 };
        return payload;
      },
    };
  };

  const run = async (
    request: Parameters<typeof buildExtensionDataStatement>[0]["request"],
    payload: { rows: unknown[]; rowCount: number },
  ) => {
    const client = fakeClient(payload);
    const result = await runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: PACKAGE,
      tables: TABLES,
      orgId: "org-w7",
      runId: "run-3525",
      request,
      audit: async () => {},
    });
    return { result, client };
  };

  const STORED = { id: "r1", org_id: "org-w7", idea_artifact_id: "a1", state: "reserved" };

  it("reports a write that landed as inserted, in one round trip", async () => {
    const { result, client } = await run(
      {
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: ROW,
        conflictKeys: ["idea_artifact_id"],
      },
      { rows: [{ __inserted: true, ...STORED }], rowCount: 1 },
    );
    expect(result).toEqual({ inserted: true, row: STORED });
    expect(client.statements.filter((s) => !/^(BEGIN|COMMIT|SET LOCAL ROLE)/.test(s))).toHaveLength(
      1,
    );
  });

  it("reports the losing write as a conflict, with the row that won", async () => {
    const { result } = await run(
      {
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: ROW,
        conflictKeys: ["idea_artifact_id"],
      },
      { rows: [{ __inserted: false, ...STORED }], rowCount: 1 },
    );
    expect(result).toEqual({ inserted: false, conflict: true, existing: STORED });
  });

  it("reports a conflict with no row under the caller's key as existing null", async () => {
    const { result } = await run(
      {
        operation: "insertIfAbsent",
        table: "idea_reservations",
        row: ROW,
        conflictKeys: ["idea_artifact_id"],
      },
      { rows: [], rowCount: 0 },
    );
    expect(result).toEqual({ inserted: false, conflict: true, existing: null });
  });

  it("counts the rows a conditional update actually moved", async () => {
    const { result } = await run(
      {
        operation: "updateWhere",
        table: "idea_reservations",
        set: { state: "drafted" },
        where: { id: "r1" },
        expect: { state: "reserved" },
      },
      { rows: [], rowCount: 2 },
    );
    expect(result).toEqual({ updated: 2 });
  });

  it("threads the run the operation is bound to into the statement it runs", async () => {
    const client = fakeClient({ rows: [], rowCount: 1 });
    const audited: Record<string, unknown>[] = [];
    await runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: PACKAGE,
      tables: RUN_BOUND_TABLES,
      orgId: "org-w7",
      runId: RUN,
      request: {
        operation: "updateWhere",
        table: "run_reservations",
        set: { state: "drafted" },
        where: { run_id: { boundRun: true } },
      },
      audit: async (e) => {
        audited.push(e);
      },
    });
    const statement = client.statements.find((s) => s.startsWith("UPDATE"));
    expect(statement).toContain('"run_id" = $3');
    // The audit line names the run as it does today.
    expect(audited.map((e) => e.runId)).toEqual([RUN]);
  });

  it("threads the SCOPE the operation's run belongs to into the statement it runs", async () => {
    const client = fakeClient({ rows: [], rowCount: 1 });
    const audited: Record<string, unknown>[] = [];
    await runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: PACKAGE,
      tables: SCOPE_BOUND_TABLES,
      orgId: "org-w7",
      runId: RUN,
      scope: SCOPE,
      request: {
        operation: "updateWhere",
        table: "scope_reservations",
        set: { state: "drafted" },
        where: { scope_kind: { boundScope: true }, scope_id: { boundScope: true } },
      },
      audit: async (e) => {
        audited.push(e);
      },
    });
    const statement = client.statements.find((s) => s.startsWith("UPDATE"));
    expect(statement).toContain('"scope_kind" = $3 AND "scope_id" = $4');
    // The audit line names the RUN as it does today, and nothing more.
    expect(audited.map((e) => e.runId)).toEqual([RUN]);
    expect(audited.every((e) => !("scope" in e))).toBe(true);
  });

  it("leaves the rows the older operations hand back exactly as they were", async () => {
    const { result } = await run(
      { operation: "select", table: "idea_reservations" },
      { rows: [STORED], rowCount: 1 },
    );
    expect(result).toEqual({
      rows: [STORED],
      rowCount: 1,
      table: "ext_cinatra_ai_w7_fixture_idea_reservations",
    });
  });
});

/**
 * WHERE THE SCOPE COMES FROM ON THE REAL CALL (cinatra#3249, decided per scope).
 *
 * A caller on the passthrough hands this port the RUN and nothing else, so a
 * contract that only works when a caller also hands a scope is a contract the
 * host does not honour. These read the scope the way production reaches it: off
 * the bound run's own immutable launch anchor, with no `scope` in the call.
 */
describe("the scope the bound run belongs to, read off the run", () => {
  const anchorClient = (
    anchor: unknown,
    payload: { rows: unknown[]; rowCount: number } = { rows: [], rowCount: 1 },
  ) => {
    const statements: { text: string; values?: unknown[] }[] = [];
    return {
      statements,
      query: async (text: string, values?: unknown[]) => {
        statements.push({ text, values });
        if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE)/.test(text)) return { rows: [], rowCount: 0 };
        if (/launch_scope_anchor/.test(text)) {
          return anchor === undefined
            ? { rows: [], rowCount: 0 }
            : { rows: [{ launch_scope_anchor: anchor }], rowCount: 1 };
        }
        return payload;
      },
    };
  };

  /** The call as the passthrough makes it: a run, and NO scope. */
  const runWithoutScope = async (
    anchor: unknown,
    request: Parameters<typeof buildExtensionDataStatement>[0]["request"],
    tables = SCOPE_BOUND_TABLES,
  ) => {
    const client = anchorClient(anchor);
    await runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: PACKAGE,
      tables,
      orgId: "org-w7",
      runId: RUN,
      request,
      audit: async () => {},
    });
    return client;
  };

  const INSERT: Parameters<typeof buildExtensionDataStatement>[0]["request"] = {
    operation: "insertIfAbsent",
    table: "scope_reservations",
    row: { id: "r1", state: "reserved" },
    conflictKeys: ["id"],
  };

  it("stamps the run's own scope on an insert the caller never named it in", async () => {
    const client = await runWithoutScope({ v: 1, kind: "project", id: "project-77" }, INSERT);
    const read = client.statements.find((s) => /launch_scope_anchor/.test(s.text));
    expect(read?.values).toEqual([RUN, "org-w7"]);
    const insert = client.statements.find((s) => s.text.includes("INSERT INTO"));
    expect(insert?.text).toContain('("org_id", "run_id", "scope_kind", "scope_id", "id", "state")');
    expect(insert?.values).toEqual([
      "org-w7",
      RUN,
      "project",
      "project-77",
      "r1",
      "reserved",
      "org-w7",
      "project",
      "project-77",
      "r1",
      RUN,
    ]);
  });

  it("reads the id-less workspace vantage as the sentinel the per-scope model stores", async () => {
    const client = await runWithoutScope({ v: 1, kind: "workspace" }, INSERT);
    const insert = client.statements.find((s) => s.text.includes("INSERT INTO"));
    expect(insert?.values).toContain(WORKSPACE_SCOPE_SENTINEL);
    expect(insert?.values?.[2]).toBe("workspace");
    expect(insert?.values?.[3]).toBe(WORKSPACE_SCOPE_SENTINEL);
  });

  it("substitutes that scope where the caller asks for this scope's rows", async () => {
    const client = await runWithoutScope({ v: 1, kind: "team", id: "team-9" }, {
      operation: "select",
      table: "scope_reservations",
      where: { scope_kind: { boundScope: true }, scope_id: { boundScope: true } },
    });
    const select = client.statements.find((s) => s.text.startsWith("SELECT ") && !/launch_scope_anchor/.test(s.text));
    expect(select?.text).toContain('"scope_kind" = $2 AND "scope_id" = $3');
    expect(select?.values).toEqual(["org-w7", "team", "team-9"]);
  });

  it("refuses rather than stamping a scope the run never recorded", async () => {
    for (const anchor of [undefined, null, { v: 1, kind: "project" }, { v: 9, kind: "team", id: "t" }]) {
      const error = await runWithoutScope(anchor, INSERT).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ExtensionDataRefusal);
      expect((error as ExtensionDataRefusal).reason).toBe("no-scope");
    }
  });

  it("costs no read at all for a table that binds its rows to no scope", async () => {
    const client = await runWithoutScope(
      { v: 1, kind: "project", id: "project-77" },
      {
        operation: "insertIfAbsent",
        table: "run_reservations",
        row: { id: "r1", state: "reserved" },
        conflictKeys: ["id"],
      },
      RUN_BOUND_TABLES,
    );
    expect(client.statements.some((s) => /launch_scope_anchor/.test(s.text))).toBe(false);
  });
});

/**
 * THE SCOPE FLOOR AND THE TENANT-CONSTRAINED ANCHOR READ (cinatra#3249, adopted
 * from the convergence round).
 *
 * The binding is worth what a request CANNOT do with it. A scope-bound table's
 * every statement must stand inside the bound scope whether or not the caller
 * remembered to say so: before this floor a request that omitted the marker, or
 * named only its kind half, reached every OTHER scope's rows of the same
 * organisation on a select, an update and a delete alike.
 */
describe("the bound scope is a floor, not an option", () => {
  const SCOPE_FLOOR = '"scope_kind" = $2 AND "scope_id" = $3';

  it("stands inside the bound scope on a select that names no scope at all", () => {
    const c = buildScopeBound({
      operation: "select",
      table: "scope_reservations",
      where: { state: "reserved" },
    });
    expect(c.text).toBe(
      `SELECT "id", "org_id", "scope_kind", "scope_id", "state" FROM ` +
        `"cinatra"."${SCOPE_BOUND_PHYSICAL}" WHERE "org_id" = $1 AND ${SCOPE_FLOOR} ` +
        `AND "state" = $4 LIMIT 100`,
    );
    expect(c.values).toEqual(["org-w7", "project", "project-77", "reserved"]);
    // The caller never named a scope, so no scope value entered the audit's row keys.
    expect(c.rowKeys).toEqual({ state: "reserved" });
  });

  it("cannot read every other scope's rows with the KIND half of the marker alone", () => {
    const c = buildScopeBound({
      operation: "select",
      table: "scope_reservations",
      where: { scope_kind: { boundScope: true } },
    });
    // The id half is present even though the caller named only the kind, and
    // neither half is written twice.
    expect(c.text).toContain(SCOPE_FLOOR);
    expect(c.text.match(/"scope_kind" =/g)).toHaveLength(1);
    expect(c.text.match(/"scope_id" =/g)).toHaveLength(1);
    expect(c.values).toEqual(["org-w7", "project", "project-77"]);
  });

  it("narrows to this run on top of the floor, never instead of it", () => {
    const c = buildScopeBound({
      operation: "select",
      table: "scope_reservations",
      where: { run_id: { boundRun: true } },
    });
    expect(c.text).toContain(`"org_id" = $1 AND ${SCOPE_FLOOR} AND "run_id" = $4`);
    expect(c.values).toEqual(["org-w7", "project", "project-77", RUN]);
  });

  it("stands inside the bound scope on an updateWhere that carries no where", () => {
    const c = buildScopeBound({
      operation: "updateWhere",
      table: "scope_reservations",
      set: { state: "taken" },
      expect: { state: "reserved" },
    });
    expect(c.text).toBe(
      `UPDATE "cinatra"."${SCOPE_BOUND_PHYSICAL}" SET "state" = $1 WHERE "org_id" = $2 ` +
        `AND "scope_kind" = $3 AND "scope_id" = $4 AND "state" = $5`,
    );
    expect(c.values).toEqual(["taken", "org-w7", "project", "project-77", "reserved"]);
  });

  it("stands inside the bound scope on an update and on a delete", () => {
    const upd = buildScopeBound({
      operation: "update",
      table: "scope_reservations",
      values: { state: "taken" },
    });
    expect(upd.text).toContain(`WHERE "org_id" = $2 AND "scope_kind" = $3 AND "scope_id" = $4`);
    const del = buildScopeBound({ operation: "delete", table: "scope_reservations" });
    expect(del.text).toContain(`WHERE "org_id" = $1 AND ${SCOPE_FLOOR}`);
    expect(del.values).toEqual(["org-w7", "project", "project-77"]);
  });

  it("refuses a scope-bound select when the call carries no scope — not only a write", () => {
    const error = (() => {
      try {
        buildScopeBound(
          { operation: "select", table: "scope_reservations", where: { run_id: { boundRun: true } } },
          null,
        );
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(ExtensionDataRefusal);
    expect((error as ExtensionDataRefusal).reason).toBe("no-scope");
  });

  it("leaves a table that binds its rows to no scope compiling exactly as before", () => {
    const c = buildRunBound({
      operation: "select",
      table: "run_reservations",
      where: { state: "reserved" },
    });
    expect(c.text).toBe(
      `SELECT "id", "org_id", "state" FROM "cinatra"."${RUN_BOUND_PHYSICAL}" ` +
        `WHERE "org_id" = $1 AND "state" = $2 LIMIT 100`,
    );
    expect(c.text).not.toContain("scope_");
  });
});

/**
 * The anchor read is the one privileged read this port makes under the HOST'S
 * role, so it carries its own tenant predicate: a run id that did not belong to
 * the bound organisation would otherwise hand back another tenant's scope, and
 * that scope would be stamped into this tenant's rows.
 */
describe("the anchor read is tenant-constrained", () => {
  const tenantClient = (rows: (values: unknown[]) => unknown[]) => {
    const statements: { text: string; values?: unknown[] }[] = [];
    return {
      statements,
      query: async (text: string, values?: unknown[]) => {
        statements.push({ text, values });
        if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE)/.test(text)) return { rows: [], rowCount: 0 };
        if (/launch_scope_anchor/.test(text)) {
          const r = rows(values ?? []);
          return { rows: r, rowCount: r.length };
        }
        return { rows: [], rowCount: 1 };
      },
    };
  };
  const SELECT_THIS_RUN: Parameters<typeof buildExtensionDataStatement>[0]["request"] = {
    operation: "select",
    table: "scope_reservations",
    where: { run_id: { boundRun: true } },
  };
  const run = async (client: { query: unknown }) =>
    runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: PACKAGE,
      tables: SCOPE_BOUND_TABLES,
      orgId: "org-w7",
      runId: RUN,
      request: SELECT_THIS_RUN,
      audit: async () => {},
    });

  it("names the organisation beside the run in the read's own predicate", async () => {
    const client = tenantClient(() => [{ launch_scope_anchor: { v: 1, kind: "team", id: "team-9" } }]);
    await run(client);
    const read = client.statements.find((s) => /launch_scope_anchor/.test(s.text));
    expect(read?.text).toContain('WHERE id = $1 AND org_id = $2');
    expect(read?.values).toEqual([RUN, "org-w7"]);
  });

  it("refuses the call when the run does not belong to the bound organisation", async () => {
    // The stub answers the way the database would: a run of ANOTHER tenant is
    // simply not there under this organisation's predicate.
    const client = tenantClient((values) => (values[1] === "org-w7" ? [] : [{ launch_scope_anchor: {} }]));
    const error = await run(client).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ExtensionDataRefusal);
    expect((error as ExtensionDataRefusal).reason).toBe("no-scope");
    // And nothing was executed under the extension's role.
    expect(client.statements.some((s) => /^BEGIN/.test(s.text))).toBe(false);
  });
});

// red-first-pin: leaves an ordinary object value on a jsonb column untouched
describe("the host's clock, through the two marker shapes (cinatra#5107)", () => {
  const TIME_PACKAGE = "@example/time-fixture";
  const TIME_TABLES = parseDeclaredTables(
    [
      {
        name: "holds",
        organizationColumn: "org_id",
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "org_id", type: "text", notNull: true },
          { name: "item_id", type: "text", notNull: true },
          { name: "state", type: "text", notNull: true },
          { name: "expires_at", type: "timestamptz" },
          { name: "note", type: "jsonb" },
        ],
      },
    ],
    TIME_PACKAGE,
  );
  const TARGET = '"cinatra"."ext_example_time_fixture_holds"';
  const NOW = new Date("2026-11-30T12:00:00.000Z");
  const NOW_ISO = NOW.toISOString();
  const IN_48H = new Date(NOW.getTime() + 48 * 60 * 60 * 1000).toISOString();

  const buildTimed = (request: Parameters<typeof buildExtensionDataStatement>[0]["request"]) =>
    buildExtensionDataStatement({
      packageName: TIME_PACKAGE,
      schemaName: SCHEMA,
      tables: TIME_TABLES,
      orgId: "org-t",
      now: NOW,
      request,
    });

  const refusedWith = (fn: () => unknown) => {
    let caught: unknown;
    try {
      fn();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExtensionDataRefusal);
    return (caught as ExtensionDataRefusal).reason;
  };

  it("writes now plus plusMs on insertIfAbsent, from the host's clock", () => {
    const c = buildTimed({
      operation: "insertIfAbsent",
      table: "holds",
      row: {
        id: "h1",
        item_id: "i1",
        state: "reserved",
        expires_at: { boundNow: { plusMs: 48 * 60 * 60 * 1000 } },
      },
      conflictKeys: ["item_id", "state"],
    });
    expect(c.values).toEqual(["org-t", "h1", "i1", "reserved", IN_48H, "org-t", "i1", "reserved"]);
    expect(c.rowKeys.expires_at).toBe(IN_48H);
    expect(JSON.stringify(c.values)).not.toContain("boundNow");
  });

  it("writes now itself on an insert, an update and an updateWhere set", () => {
    const i = buildTimed({
      operation: "insert",
      table: "holds",
      values: { id: "h1", item_id: "i1", state: "reserved", expires_at: { boundNow: true } },
    });
    expect(i.values).toEqual(["org-t", "h1", "i1", "reserved", NOW_ISO]);
    const u = buildTimed({
      operation: "update",
      table: "holds",
      values: { expires_at: { boundNow: { plusMs: 0 } } },
      where: { id: "h1" },
    });
    expect(u.values).toEqual([NOW_ISO, "org-t", "h1"]);
    const w = buildTimed({
      operation: "updateWhere",
      table: "holds",
      set: { expires_at: { boundNow: true } },
      where: { id: "h1" },
    });
    expect(w.values).toEqual([NOW_ISO, "org-t", "h1"]);
  });

  it("reads the system clock when the caller hands none, within a small window", () => {
    const before = Date.now();
    const c = buildExtensionDataStatement({
      packageName: TIME_PACKAGE,
      schemaName: SCHEMA,
      tables: TIME_TABLES,
      orgId: "org-t",
      request: {
        operation: "insert",
        table: "holds",
        values: { id: "h1", item_id: "i1", state: "reserved", expires_at: { boundNow: { plusMs: 1000 } } },
      },
    });
    const after = Date.now();
    const written = Date.parse(String(c.values[4]));
    expect(written).toBeGreaterThanOrEqual(before + 1000);
    expect(written).toBeLessThanOrEqual(after + 1000);
  });

  it("refuses the value marker on a column not declared as timestamptz", () => {
    expect(
      refusedWith(() =>
        buildTimed({ operation: "insert", table: "holds", values: { state: { boundNow: true } } }),
      ),
    ).toBe("time-marker-not-a-timestamp-column");
    expect(
      refusedWith(() =>
        buildTimed({ operation: "insert", table: "holds", values: { note: { boundNow: true } } }),
      ),
    ).toBe("time-marker-not-a-timestamp-column");
  });

  it("refuses a negative, fractional, too large or malformed plusMs", () => {
    for (const spec of [
      { plusMs: -1 },
      { plusMs: 1.5 },
      { plusMs: 366 * 24 * 60 * 60 * 1000 + 1 },
      { plusMs: "1000" },
      { plusMs: 1000, extra: 1 },
      false,
      {},
    ]) {
      expect(
        refusedWith(() =>
          buildTimed({
            operation: "insert",
            table: "holds",
            values: { expires_at: { boundNow: spec } },
          }),
        ),
      ).toBe("time-marker-invalid");
    }
  });

  it("refuses the value marker in a filter and a comparison in a value", () => {
    expect(
      refusedWith(() =>
        buildTimed({ operation: "select", table: "holds", where: { expires_at: { boundNow: true } } }),
      ),
    ).toBe("bound-now-not-a-filter");
    expect(
      refusedWith(() =>
        buildTimed({
          operation: "updateWhere",
          table: "holds",
          set: { state: "released" },
          expect: { expires_at: { boundNow: true } },
        }),
      ),
    ).toBe("bound-now-not-a-filter");
    expect(
      refusedWith(() =>
        buildTimed({
          operation: "updateWhere",
          table: "holds",
          set: { expires_at: { beforeOrAtNow: true } },
        }),
      ),
    ).toBe("time-comparison-not-a-value");
  });

  it("refuses a comparison on a non-timestamp column, or one not exactly true", () => {
    expect(
      refusedWith(() =>
        buildTimed({ operation: "select", table: "holds", where: { state: { afterNow: true } } }),
      ),
    ).toBe("time-marker-not-a-timestamp-column");
    expect(
      refusedWith(() =>
        buildTimed({ operation: "select", table: "holds", where: { expires_at: { afterNow: 1 } } }),
      ),
    ).toBe("time-marker-invalid");
  });

  it("releases only an EXPIRED row: at or before now, in the update's own predicate", () => {
    const c = buildTimed({
      operation: "updateWhere",
      table: "holds",
      set: { state: "released", expires_at: null },
      where: { state: "reserved" },
      expect: { expires_at: { beforeOrAtNow: true } },
    });
    expect(c.text).toBe(
      `UPDATE ${TARGET} SET "state" = $1, "expires_at" = $2 ` +
        'WHERE "org_id" = $3 AND "state" = $4 AND "expires_at" <= $5',
    );
    expect(c.values).toEqual(["released", null, "org-t", "reserved", NOW_ISO]);
    expect(c.resultShape).toBe("updated");
  });

  it("completes only a LIVE row: after now, in the where of the same statement", () => {
    const c = buildTimed({
      operation: "updateWhere",
      table: "holds",
      set: { state: "drafted", expires_at: null },
      where: { item_id: "i1", expires_at: { afterNow: true } },
      expect: { state: "reserved" },
    });
    expect(c.text).toBe(
      `UPDATE ${TARGET} SET "state" = $1, "expires_at" = $2 ` +
        'WHERE "org_id" = $3 AND "item_id" = $4 AND "expires_at" > $5 AND "state" = $6',
    );
    expect(c.values).toEqual(["drafted", null, "org-t", "i1", NOW_ISO, "reserved"]);
    expect(c.rowKeys).toEqual({ state: "drafted", expires_at: null, item_id: "i1" });
  });

  it("filters a select with the comparison", () => {
    const c = buildTimed({
      operation: "select",
      table: "holds",
      columns: ["item_id"],
      where: { expires_at: { beforeOrAtNow: true } },
    });
    expect(c.text).toBe(
      `SELECT "item_id" FROM ${TARGET} WHERE "org_id" = $1 AND "expires_at" <= $2 LIMIT 100`,
    );
    expect(c.values).toEqual(["org-t", NOW_ISO]);
  });

  it("answers 0 moved rows when the compare-and-set does not match", async () => {
    const statements: { text: string; values?: unknown[] }[] = [];
    const client = {
      query: async (text: string, values?: unknown[]) => {
        statements.push({ text, values });
        return { rows: [], rowCount: 0 };
      },
    };
    const result = await runExtensionDataOperation({
      client: client as never,
      schemaName: SCHEMA,
      packageName: TIME_PACKAGE,
      tables: TIME_TABLES,
      orgId: "org-t",
      runId: "run-t",
      clock: { now: () => NOW },
      request: {
        operation: "updateWhere",
        table: "holds",
        set: { state: "released" },
        expect: { expires_at: { beforeOrAtNow: true } },
      },
      audit: async () => {},
    });
    expect(result).toEqual({ updated: 0 });
    const update = statements.find((s) => s.text.startsWith("UPDATE"));
    expect(update?.text).toContain('"expires_at" <= $3');
    expect(update?.values).toEqual(["released", "org-t", NOW_ISO]);
  });

  it("leaves an ordinary object value on a jsonb column untouched", () => {
    const c = buildTimed({
      operation: "insert",
      table: "holds",
      values: { id: "h1", item_id: "i1", state: "reserved", note: { boundNow: true, other: 1 } },
    });
    expect(c.values[4]).toEqual({ boundNow: true, other: 1 });
  });
});

describe("one of these values, through the set filter (cinatra#5107)", () => {
  const SET_PACKAGE = "@example/set-fixture";
  const SET_TABLES = parseDeclaredTables(
    [
      {
        name: "claims",
        organizationColumn: "org_id",
        runColumn: "run_id",
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "org_id", type: "text", notNull: true },
          { name: "run_id", type: "text", notNull: true },
          { name: "item_id", type: "text", notNull: true },
          { name: "state", type: "text", notNull: true },
          { name: "rank", type: "integer" },
          { name: "note", type: "jsonb" },
        ],
      },
    ],
    SET_PACKAGE,
  );
  const TARGET = '"cinatra"."ext_example_set_fixture_claims"';

  const buildSet = (request: Parameters<typeof buildExtensionDataStatement>[0]["request"]) =>
    buildExtensionDataStatement({
      packageName: SET_PACKAGE,
      schemaName: SCHEMA,
      tables: SET_TABLES,
      orgId: "org-s",
      runId: "run-s",
      request,
    });

  const refusedWith = (fn: () => unknown) => {
    let caught: unknown;
    try {
      fn();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExtensionDataRefusal);
    return (caught as ExtensionDataRefusal).reason;
  };

  it("selects the rows whose column is one of the listed values, as ONE bound list", () => {
    const c = buildSet({
      operation: "select",
      table: "claims",
      columns: ["item_id", "state"],
      where: { item_id: { in: ["i1", "i2", "i'3"] } },
    });
    expect(c.text).toBe(
      `SELECT "item_id", "state" FROM ${TARGET} WHERE "org_id" = $1 AND "item_id" = ANY($2) LIMIT 100`,
    );
    expect(c.values).toEqual(["org-s", ["i1", "i2", "i'3"]]);
    expect(c.text).not.toContain("i1");
    expect(c.rowKeys).toEqual({ item_id: { in: ["i1", "i2", "i'3"] } });
  });

  it("combines with an equality and with the bound-run marker, still capped by the limit", () => {
    const c = buildSet({
      operation: "select",
      table: "claims",
      columns: ["item_id"],
      where: { state: "active", item_id: { in: ["i1", "i2"] }, run_id: { boundRun: true } },
      limit: 5000,
    });
    expect(c.text).toBe(
      `SELECT "item_id" FROM ${TARGET} WHERE "org_id" = $1 AND "state" = $2 AND ` +
        `"item_id" = ANY($3) AND "run_id" = $4 LIMIT ${EXTENSION_DATA_MAX_LIMIT}`,
    );
    expect(c.values).toEqual(["org-s", "active", ["i1", "i2"], "run-s"]);
  });

  it("narrows an update, a delete and an updateWhere's where and expect the same way", () => {
    const u = buildSet({
      operation: "update",
      table: "claims",
      values: { state: "released" },
      where: { item_id: { in: ["i1"] } },
    });
    expect(u.text).toBe(
      `UPDATE ${TARGET} SET "state" = $1 WHERE "org_id" = $2 AND "item_id" = ANY($3) ` +
        'RETURNING "id", "org_id", "item_id", "state", "rank", "note"',
    );
    expect(u.values).toEqual(["released", "org-s", ["i1"]]);
    const d = buildSet({ operation: "delete", table: "claims", where: { rank: { in: [1, 2] } } });
    expect(d.text).toContain('WHERE "org_id" = $1 AND "rank" = ANY($2)');
    expect(d.values).toEqual(["org-s", [1, 2]]);
    const w = buildSet({
      operation: "updateWhere",
      table: "claims",
      set: { state: "done" },
      where: { item_id: { in: ["i1", "i2"] } },
      expect: { state: { in: ["active", "held"] } },
    });
    expect(w.text).toBe(
      `UPDATE ${TARGET} SET "state" = $1 WHERE "org_id" = $2 AND "item_id" = ANY($3) AND ` +
        '"state" = ANY($4)',
    );
    expect(w.values).toEqual(["done", "org-s", ["i1", "i2"], ["active", "held"]]);
  });

  it("refuses an empty list, a list over the ceiling, or no list at all", () => {
    const tooMany = Array.from({ length: 1001 }, (_, i) => `i${i}`);
    for (const list of [[], tooMany, "i1", null, { a: 1 }]) {
      expect(
        refusedWith(() =>
          buildSet({ operation: "select", table: "claims", where: { item_id: { in: list } } }),
        ),
      ).toBe("in-filter-invalid");
    }
    const atCeiling = Array.from({ length: 1000 }, (_, i) => `i${i}`);
    const c = buildSet({ operation: "select", table: "claims", where: { item_id: { in: atCeiling } } });
    expect(c.values[1]).toHaveLength(1000);
  });

  it("refuses a null, an object, a list, a marker or a non-finite number as an entry", () => {
    for (const entry of [null, { a: 1 }, ["i1"], { boundRun: true }, { in: ["i1"] }, Number.NaN]) {
      expect(
        refusedWith(() =>
          buildSet({ operation: "select", table: "claims", where: { item_id: { in: ["i1", entry] } } }),
        ),
      ).toBe("in-filter-invalid");
    }
  });

  it("refuses an undeclared column, the organisation, the run column and a jsonb column", () => {
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { ghost: { in: ["x"] } } }),
      ),
    ).toBe("column-not-declared");
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { org_id: { in: ["org-other"] } } }),
      ),
    ).toBe("organisation-is-the-hosts");
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { run_id: { in: ["run-other"] } } }),
      ),
    ).toBe("run-is-the-hosts");
    expect(
      refusedWith(() =>
        buildSet({
          operation: "updateWhere",
          table: "claims",
          set: { state: "x" },
          expect: { org_id: { in: ["org-other"] } },
        }),
      ),
    ).toBe("organisation-is-the-hosts");
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { note: { in: ["x"] } } }),
      ),
    ).toBe("in-filter-not-on-jsonb");
  });

  it("refuses the set filter in a value position, a jsonb value included", () => {
    expect(
      refusedWith(() =>
        buildSet({ operation: "insert", table: "claims", values: { note: { in: ["a", "b"] } } }),
      ),
    ).toBe("in-filter-not-a-value");
    expect(
      refusedWith(() =>
        buildSet({
          operation: "updateWhere",
          table: "claims",
          set: { state: { in: ["a"] } },
        }),
      ),
    ).toBe("in-filter-not-a-value");
    expect(
      refusedWith(() =>
        buildSet({
          operation: "insertIfAbsent",
          table: "claims",
          row: { id: "c1", item_id: { in: ["i1"] } },
          conflictKeys: ["id"],
        }),
      ),
    ).toBe("in-filter-not-a-value");
  });

  // red-first-expect: needs a list of 1 to 1000 values
  it("compiles the list handed as JSON TEXT exactly as the array form, auditing the parsed list", () => {
    const select = (ids: unknown, ranks: unknown) =>
      buildSet({
        operation: "select",
        table: "claims",
        columns: ["item_id"],
        where: { state: "active", item_id: { in: ids }, rank: { in: ranks } },
      });
    const fromText = select(JSON.stringify(["i1", "i2", 'i"3']), "[1, 2]");
    const fromArray = select(["i1", "i2", 'i"3'], [1, 2]);
    expect(fromText.text).toBe(fromArray.text);
    expect(fromText.values).toEqual(["org-s", "active", ["i1", "i2", 'i"3'], [1, 2]]);
    expect(fromText.values).toEqual(fromArray.values);
    expect(fromText.rowKeys).toEqual({
      state: "active",
      item_id: { in: ["i1", "i2", 'i"3'] },
      rank: { in: [1, 2] },
    });
    const w = buildSet({
      operation: "updateWhere",
      table: "claims",
      set: { state: "done" },
      expect: { state: { in: '["active","held"]' } },
    });
    expect(w.text).toContain('"state" = ANY($3)');
    expect(w.values).toEqual(["done", "org-s", ["active", "held"]]);
  });

  // red-first-pin: refuses text that is not JSON, not an array, breaks an array rule or is over-long
  it("refuses text that is not JSON, not an array, breaks an array rule or is over-long", () => {
    const tooMany = JSON.stringify(Array.from({ length: 1001 }, (_, i) => `i${i}`));
    const overLong = JSON.stringify(["x".repeat(EXTENSION_DATA_MAX_IN_TEXT_LENGTH)]);
    for (const text of [
      "not json",
      "[\"i1\",",
      '{"a":1}',
      "42",
      '"i1"',
      "[]",
      tooMany,
      '["i1", null]',
      '["i1", {"in": ["i2"]}]',
      overLong,
    ]) {
      expect(
        refusedWith(() =>
          buildSet({ operation: "select", table: "claims", where: { item_id: { in: text } } }),
        ),
      ).toBe("in-filter-invalid");
    }
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { note: { in: '["x"]' } } }),
      ),
    ).toBe("in-filter-not-on-jsonb");
    expect(
      refusedWith(() =>
        buildSet({ operation: "select", table: "claims", where: { org_id: { in: '["o"]' } } }),
      ),
    ).toBe("organisation-is-the-hosts");
  });

  // red-first-pin: refuses the text form in a value position too
  it("refuses the text form in a value position too", () => {
    expect(
      refusedWith(() =>
        buildSet({ operation: "insert", table: "claims", values: { item_id: { in: '["i1"]' } } }),
      ),
    ).toBe("in-filter-not-a-value");
  });
});

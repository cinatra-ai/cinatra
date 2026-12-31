import { expect, it, vi } from "vitest";
import * as core0004 from "../../../migrations/core/core__0004_demote-optional-extension-anchors.mjs";
import * as core0014 from "../../../migrations/core/core__0014_nango-connection-identity-backfill.mjs";
import * as core0015 from "../../../migrations/core/core__0015_connection-grant-seed.mjs";
import * as core0017 from "../../../migrations/core/core__0017_org-anchor-backfill.mjs";
import * as core0082 from "../../../migrations/core/core__0082_dashboard-twin-scope-tuple-backfill.mjs";

for (const [name, migration] of Object.entries({ core0004, core0014, core0015, core0017, core0082 })) {
  it(`${name} exports only empty up and down functions`, async () => {
    expect(Object.keys(migration).sort()).toEqual(["down", "up"]);

    // Record calls at any depth, including pgm.sql() and pgm.db.query().
    const record = vi.fn();
    const pgm = new Proxy(record, {
      get: (): unknown => pgm,
    });
    for (const run of [migration.up, migration.down]) {
      await Reflect.apply(run, undefined, [pgm]);
    }
    expect(record).not.toHaveBeenCalled();
  });
}

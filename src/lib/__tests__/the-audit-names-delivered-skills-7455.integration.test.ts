import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildAuditorInjectionPorts } from "@/app/api/auditor/run-skills/route";
import {
  incrementSkillInvocation,
  recordSkillExposure,
  recordSkillInjectionDrops,
  snapshotSkillsAtRunStart,
} from "@/lib/agent-run-skills-used";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { writeRunSelectedSkillRevisions } from "@/lib/run-selected-skill-revisions";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !DB_URL.includes("unused");
if (!HAS_DB && process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1") {
  throw new Error("The audit delivery test needs a live Postgres. Set SUPABASE_DB_URL.");
}

describe.skipIf(!HAS_DB)("the audit names only delivered skills", () => {
  const schema = "cinatra_x2928";
  const admin = new Client({ connectionString: DB_URL });

  beforeAll(async () => {
    expect(process.env.SUPABASE_SCHEMA).toBe(schema);
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema), {
      additionalHeads: ["DO $$ "],
    });
    await admin.query(`INSERT INTO "${schema}".agent_templates
      (id, name, description, source_nl, compiled_plan, input_schema, approval_policy, status, package_name, org_id)
      VALUES ('tpl-7455', 'Audit', '', '', '[]', '{}', '{"steps":[]}', 'published', '@example/parent', 'org-7455')`);
  });

  afterAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });

  it.each([true, false])("stored selections = %s", async (selected) => {
    const runId = `run-7455-${selected}`;
    await admin.query(`INSERT INTO "${schema}".agent_runs (id, template_id, input_params, status, org_id)
      VALUES ($1, 'tpl-7455', '{}', 'running', 'org-7455')`, [runId]);
    const ports = buildAuditorInjectionPorts({ run: { id: runId } });
    const audit = () => ports.resolveRecordedRunSkills!({ runId });
    const skills = ["@example/snapshot", "@example/drop", "@example/later", "@example/used"]
      .map((skillId) => ({ skillId, skillKind: "installed" as const }));
    if (selected) {
      writeRunSelectedSkillRevisions({
        runId,
        selections: skills.map(({ skillId }) => ({
          skillId, skillRevisionId: `${skillId}@2`, selectionSource: "user_forced",
        })),
      });
    }
    expect(await audit()).toEqual([]);
    snapshotSkillsAtRunStart({ runId, skills });
    expect(await audit()).toEqual([]);
    recordSkillInjectionDrops({
      runId,
      drops: skills.slice(1, 3).map((skill) => ({ ...skill, reason: "cap" })),
    });
    expect(await audit()).toEqual([]);

    incrementSkillInvocation({ runId, skillId: "@example/used", skillKind: "installed" });
    recordSkillExposure({
      runId,
      exposures: [{
        skillId: "@example/later", skillKind: "installed",
        deliveryMode: "system_prompt_inline", invocationAttributable: false,
      }],
    });
    if (selected) {
      incrementSkillInvocation({ runId, skillId: "@example/other", skillKind: "installed" });
      expect(await audit()).toEqual([
        { skillId: "@example/later", revisionId: "@example/later@2" },
        { skillId: "@example/used", revisionId: "@example/used@2" },
      ]);
    } else {
      expect(await audit()).toEqual([{ skillId: "@example/used" }, { skillId: "@example/later" }]);
    }
  });
});

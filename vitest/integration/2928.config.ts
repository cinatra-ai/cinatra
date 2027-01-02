import { defineConfig } from "vitest/config";
import * as path from "node:path";

// cinatra#2928 (epic #2926 W2a) — DEDICATED config for the LIFECYCLE MOMENT
// TRIPLE against a real database.
//
// WHY A SEPARATE CONFIG. The root config deliberately EXCLUDES
// `**/*.integration.test.ts`: those suites need a real Postgres and must never
// "pass" as skipped inside the unit tier. This one needs the opposite. What is
// under test is what the BOOTSTRAP really produces — three new columns and a
// partial index on a table that already exists — and whether the guarded writer
// really writes and clears them. A stubbed database cannot answer either
// question: it would agree with whatever the code said. Mirrors the #2911 tier's
// isolation reasoning, and reuses its shape.
//
// This config REFUSES to run without a real `SUPABASE_DB_URL` — point it at a
// scratch Postgres:
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:lifecycle-moment
// The suite itself still self-skips without one, so any OTHER config that picks
// it up keeps the ordinary skip.
// The REPOSITORY ROOT. This config lives in `vitest/integration/`, so `__dirname`
// is that directory and every path below has to climb back out of it — the paths
// themselves are unchanged, and still name the same files they always did.
const root = path.resolve(__dirname, "..", "..");

// The throwaway schema this tier builds, drops and rebuilds. It is ALSO what
// `packages/agents/src/schema.ts` binds its tables to (it reads SUPABASE_SCHEMA
// at module import), so the writer half of the suite writes through the real
// store primitive into the same throwaway schema the bootstrap ran against. A
// fixed name, not a computed one: the schema module reads the variable at import
// time, before any test body could compute one.
const TEST_SCHEMA = "cinatra_x2928";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      {
        find: "server-only",
        replacement: path.join(root, "tests/__stubs__/server-only.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    // beforeAll builds a whole throwaway schema from the bootstrap list.
    testTimeout: 240_000,
    hookTimeout: 300_000,
    // Serial: the suite owns ONE shared schema.
    fileParallelism: false,
    include: [
      "src/lib/__tests__/agent-run-lifecycle-moment.integration.test.ts",
      // cinatra#7751: a save of a chat keeps its project.
      "src/lib/__tests__/a-save-keeps-the-project-of-a-chat-7751.integration.test.ts",
      // cinatra#7070: a new chat opened in a project records it.
      "src/lib/__tests__/a-new-chat-records-its-project-7070.integration.test.ts",
      // cinatra#7751: a file that is uploaded in a chat belongs to the project of the chat.
      "src/lib/artifacts/__tests__/a-file-of-a-chat-in-its-project-7751.integration.test.ts",
      // cinatra#7569: the skills of a chat's project follow the right to read it.
      "src/lib/__tests__/project-skills-follow-the-right-to-read-7569.integration.test.ts",
      // cinatra#8240 — a project by its id, in the organization of the call.
      "src/lib/__tests__/project-by-id-real-database-8240.integration.test.ts",
      // cinatra#8250 — the project tool and the project page show the same projects.
      "src/lib/__tests__/project-tool-reads-like-the-page-8250.integration.test.ts",
      // cinatra#3044 — the same tier, one leg further along: the moment the
      // coordinator states now carries its card reference, and the host writer
      // this config already boots puts the card in the run’s own turn.
      "src/lib/__tests__/schedule-card-reaches-the-conversation.integration.test.ts",
      // cinatra#9008: a new process on an up-to-date database runs no ALTER TABLE.
      "src/lib/__tests__/a-new-process-alters-no-table-9008.integration.test.ts",
      // cinatra#8241 — the project skills of a call.
      "src/lib/__tests__/project-skills-of-the-organization-8241.integration.test.ts",
      // cinatra#7455 — a call that names its skill file keeps the assigned skills of the run's package.
      "src/lib/__tests__/bridge-explicit-skill-path-7455.integration.test.ts",
      // cinatra#7455 — the same tier: which skills reach the model step for the
      // answer a person gave at the Skills step, also in a repeated schedule's run.
      "src/lib/__tests__/the-skill-choice-reaches-the-step-7455.integration.test.ts",
      // cinatra#7455 — the auditor names only skills delivered to the run.
      "src/lib/__tests__/the-audit-names-delivered-skills-7455.integration.test.ts",
      // cinatra#7807 — a personal chat is read by its owner alone.
      "src/lib/__tests__/personal-chat-reads-7807.integration.test.ts",
      // cinatra#7807 — and is renamed and deleted by its owner alone.
      "src/lib/__tests__/personal-chat-delete-7807.integration.test.ts",
      "src/lib/dashboards/__tests__/integration/dashboard-run-access.integration.test.ts",
      // cinatra#7447: the organizations data of dashboards follows the current memberships.
      "src/lib/dashboards/__tests__/integration/organizations-membership.integration.test.ts",
      // cinatra#8305 — the skills shared with the organization of a limited run.
      "src/lib/__tests__/organization-skills-of-a-limited-run-8305.integration.test.ts",
      // cinatra#8363: only its owner starts a turn in a personal chat.
      "src/lib/__tests__/start-of-a-turn-8363.integration.test.ts",
      // cinatra#7009: a tool reads the caller's rights for the organization of the call.
      "src/lib/__tests__/caller-rights-one-organization-7009.integration.test.ts",
      // cinatra#7660 — a run that another run starts keeps the start place of that run.
      "src/lib/__tests__/a-run-starts-a-run-over-the-tool-route-7660.integration.test.ts",
      // cinatra#8051: the assistant's thread tools ask the chat's own table.
      "src/lib/__tests__/assistant-thread-tools-8051.integration.test.ts",
      // cinatra#7281 — each installation keeps its own skill entries. It builds
      // and drops a schema of its own.
      "src/lib/__tests__/integration/skill-installations.integration.test.ts",
    ],
    exclude: ["**/node_modules/**"],
    env: {
      // Set ONLY here. The suite SELF-SKIPS without a live database, and a suite
      // whose only failure mode is "skipped" reports success by doing nothing.
      // This flag says "you are in the lane that exists to run these", turning a
      // missing SUPABASE_DB_URL from a quiet skip into a hard, self-describing
      // throw. Escape hatch, for a deliberate no-DB smoke of the config itself:
      //   X2928_ALLOW_SKIP=1 pnpm test:lifecycle-moment
      CINATRA_LIFECYCLE_MOMENT_REALDB: "1",
      // The two dashboard tests skip themselves without this flag.
      CINATRA_DB_INTEGRATION_TESTS: "1",
      SUPABASE_SCHEMA: TEST_SCHEMA,
      // The writer half imports the real store primitive, whose module graph
      // reaches the app's auth config and refuses to load unbound. Nothing in
      // this tier signs or verifies anything — no session is created, no token
      // is minted — so a fixed placeholder is what belongs here. It is not a
      // credential and must never be treated as one.
      BETTER_AUTH_SECRET:
        process.env.BETTER_AUTH_SECRET ?? "x2928-placeholder-not-a-credential",
    },
  },
});

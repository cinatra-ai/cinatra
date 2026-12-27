import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { mintRunToken } from "@/lib/agent-run-token";
import {
  madeUpLlmProviderCatalog,
  recordLlmProviderDeclarations,
} from "../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";
import { injectedCatalogSkillIds, type ResolvedInjectedSkillSet } from "@cinatra-ai/skills/injection";

const { textStep, mediaStep } = vi.hoisted(() => ({
  textStep: vi.fn(async (_input: { injectedSkills: ResolvedInjectedSkillSet }) => ({ text: "ok", artifacts: [] })),
  mediaStep: vi.fn(async (_input: { set: ResolvedInjectedSkillSet }) => ({ exposure: [], dropped: [] })),
}));
vi.mock("@cinatra-ai/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@cinatra-ai/llm")>(),
  resolveConfiguredLlmRuntime: async () => ({ provider: "openai" }),
  resolveProviderAdapter: async () => ({}),
  runResolvedSkillAwareDeterministicLlmTask: textStep,
  deliverInjectedSkillsInline: mediaStep,
}));
vi.mock("@/app/api/llm-bridge/_safe-fetch", () => ({
  safeFetch: async () => new Response(null, { status: 404 }),
}));
vi.mock("@/lib/background-jobs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-jobs")>(),
  enqueueBackgroundJob: vi.fn(),
  getRedisConnection: async () => ({ set: async () => "OK" }),
}));

// The bridge imports registries that list optional extensions absent in this tier.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {},
  STATIC_EXTENSION_RECORDS: [],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_ENTRY_MODULES: {},
  GENERATED_CONNECTOR_MCP_MODULES: {},
  GENERATED_CONNECTOR_PRIMITIVE_HANDLERS: {},
  GENERATED_EXTERNAL_MCP_TOOLBOXES: {},
  GENERATED_WIDGET_STREAM_AGENTS: {},
  GENERATED_CHAT_WIDGET_MODULES: {},
  GENERATED_CHAT_WIDGET_MANIFEST_MODULES: {},
  GENERATED_DEV_SETUP_MODULES: {},
}));
vi.mock("@/lib/generated/field-renderer-components", () => ({
  GENERATED_FIELD_RENDERER_COMPONENTS: {},
}));

const schema = "cinatra_test_bridge_path_7455";
const url = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = url !== "" && !isPlaceholderDbUrl(url);
const suffix = randomUUID();
const orgId = `org-${suffix}`;
const userId = `user-${suffix}`;
const templateId = `template-${suffix}`;
const shortId = "made-up-agent-7455";
const agentId = `@test/${shortId}`;
const alpha = "@test/notes-skill:alpha";
const beta = "@test/notes-skill:beta";
const gamma = "@test/notes-skill:gamma";
const bridgeToken = randomUUID();
let admin: Client;
let clearProviders: () => void = () => {};
let db: typeof import("../../../packages/agents/src/db");
let store: typeof import("../../../packages/agents/src/store");
let bridge: typeof import("@/app/api/llm-bridge/route");

describe.skipIf(!HAS_DB)("Assignments with an explicit skill path", () => {
  beforeAll(async () => {
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", bridgeToken);
    vi.stubEnv("SUPABASE_SCHEMA", schema);
    admin = new Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    const { replayStoreSchema } = await import("@/lib/test-support/store-schema-replay");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(schema), { additionalHeads: ["DO $$ "] });
    vi.stubGlobal("__cinatraPostgresSchemaInitialized", true);
    db = await import("../../../packages/agents/src/db");
    store = await import("../../../packages/agents/src/store");
    bridge = await import("@/app/api/llm-bridge/route");
    // No provider connector is active in this tier; the media road needs one that reads media.
    clearProviders = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());

    await admin.query(`INSERT INTO public."organization" (id, name, slug, "createdAt")
      VALUES ($1, $1, $1, now())`, [orgId]);
    await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ($1, $1, $2, false, now(), now())`, [userId, `${userId}@example.test`]);
    await admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ($1, $2, $3, 'member', now())`, [`member-${suffix}`, orgId, userId]);

    const other = `@example/${shortId}`;
    for (const packageName of [agentId, other]) {
      await store.createAgentTemplate({
        id: packageName === agentId ? templateId : randomUUID(), orgId, name: packageName,
        sourceNl: "Write notes", packageName, status: "active", compiledPlan: [],
        inputSchema: {}, approvalPolicy: { steps: [] },
      });
    }
    for (const [agent, id] of [[agentId, alpha], [other, beta], [shortId, gamma]]) {
      const slug = id.split(":")[1];
      const skill = {
        id, slug, name: slug, description: slug, content: slug, prefillText: slug, isCustom: true,
        level: "organization", packageId: "@test/notes-skill", packageName: "Notes", packageSlug: "notes",
      };
      await admin.query(`INSERT INTO "${schema}".skills (id, payload, lifecycle_state)
        VALUES ($1, $2, 'active')`, [id, skill]);
      await admin.query(`INSERT INTO "${schema}".custom_skill_assignments
        (skill_id, agent_id, owner_type, owner_id, created_by)
        VALUES ($1, $2, 'organization', $3, $4)`, [id, agent, orgId, userId]);
    }
  }, 90_000);

  afterAll(async () => {
    try {
      await db?.agentBuilderPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DELETE FROM public."member" WHERE "userId" = $1`, [userId]);
      await admin.query(`DELETE FROM public."user" WHERE id = $1`, [userId]);
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [orgId]);
    } finally {
      clearProviders();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await admin.end();
    }
  });

  it.each(["text", "media"])("gives the %s step only its own package's assignments", async (road) => {
    const run = await store.createAgentRunPendingInput(
      { templateId, orgId, runBy: userId, inputParams: {} },
      { orgId, can: () => true },
    );
    await admin.query(`UPDATE "${schema}".agent_runs SET status = 'running', started_at = now() WHERE id = $1`, [run.id]);
    const { token, tokenHash } = mintRunToken();
    await store.setAgentRunTokenHash(run.id, tokenHash);
    const media = {
      cinatra_llm: { preferredProvider: "gemini", capabilityRequired: "media_input" },
      media: { url: "https://media.example.com/clip" },
    };
    await bridge.POST(new Request("http://localhost/api/llm-bridge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cinatra-bridge-token": bridgeToken,
        "x-cinatra-run-token": token,
      },
      body: JSON.stringify({
        user: "Write notes", agent_id: shortId, skill_source_path: "notes/SKILL.md",
        ...(road === "media" ? media : {}),
      }),
    }));
    expect(road === "media" ? mediaStep : textStep).toHaveBeenCalledTimes(1);
    const set = road === "media" ? mediaStep.mock.calls[0][0].set : textStep.mock.calls[0][0].injectedSkills;
    expect(injectedCatalogSkillIds(set)).toEqual([alpha]);
  });
});

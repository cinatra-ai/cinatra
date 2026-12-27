import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { mcpRequestContextStorage as frames } from "@cinatra-ai/mcp-server/request-context";
import { requireObjectsProvider } from "@cinatra-ai/sdk-extensions";
import { CRM_POINTER_WRITER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { BACKGROUND_JOB_REGISTRY, dispatchRegisteredJob } from "@/lib/background-jobs-registry";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";
import "@/lib/register-objects-provider";

const classify = vi.hoisted(() => vi.fn(async (normalizedData: unknown, type: string) => ({
  type, normalizedData, confidence: 1, isNewType: false,
})));
vi.mock("../../../packages/objects/src/classifier", () => ({ classifyObject: classify }));
vi.mock("@cinatra-ai/objects/graphiti-client", async (original) => ({
  ...(await original<typeof import("@cinatra-ai/objects/graphiti-client")>()),
  searchNodes: async () => ({ nodes: [] }),
  addEpisode: vi.fn(),
}));

type Job = Parameters<typeof dispatchRegisteredJob>[0];
const queue = vi.hoisted(() => [] as Job[]);
vi.mock("bullmq", async (original) => ({
  ...(await original<object>()),
  Queue: class {
    async waitUntilReady() {}
    async removeJobScheduler() {}
    async upsertJobScheduler() {}
    async add(name: string, data: unknown) {
      const job = { name, data: JSON.parse(JSON.stringify(data)), id: randomUUID() };
      queue.push(job as Job);
      return job;
    }
  },
  Worker: class {
    on() { return this; }
    async waitUntilReady() {}
  },
}));
vi.mock("ioredis", () => ({ default: class { on() { return this; } } }));

const db = new Client({ connectionString: process.env.SUPABASE_DB_URL });
const packageName = "@example/records";
const typeHint = "@example/records:contact";
const orgId = "org";
const userId = "owner";
const actor = { actorType: "model", source: "agent", roles: ["member"], userId, orgId, organizationId: orgId };
const jobName = Object.entries(BACKGROUND_JOB_REGISTRY)
  .find(([, handler]) => handler.queueableByPackage?.providerOfCapability === CRM_POINTER_WRITER_CAPABILITY)![0];

type Entry = { externalId: string; name: string; external_source?: string };
async function save({ externalId, name, external_source }: Entry) {
  await requireObjectsProvider().saveObject({
    actor, typeHint, mode: "agentic",
    rawData: { external_id: externalId, name, ...(external_source ? { external_source } : {}) },
  });
}
const writePointer = vi.fn(save);

beforeAll(async () => {
  await db.connect();
  const { rows } = await db.query("SELECT current_database() AS name");
  expect(rows[0].name).toMatch(/^run_area_[0-9a-f]{32}$/);
  ensurePostgresSchema();
  await db.query("SET search_path TO cinatra_x7167, public");
  await db.query(`INSERT INTO public."organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [orgId]);
  await db.query(`INSERT INTO projects (id, name, slug, owner_level, owner_id, organization_id, archived_at)
    VALUES ('active', 'Active', 'active', 'organization', $1, $1, NULL),
           ('archived', 'Archived', 'archived', 'organization', $1, $1, now()),
           ('target', 'Target', 'target', 'organization', $1, $1, NULL)`, [orgId]);
  requireObjectsProvider().registerObjectType({
    type: typeHint, category: "profile", schema: z.object({ external_id: z.string() }).passthrough(),
    lifecycle: { sources: ["agent"], mutableBy: ["agent"] },
    renderers: { listRow: null, card: null, detail: null },
  });
  registerCapabilityProvider(CRM_POINTER_WRITER_CAPABILITY, { packageName, impl: { writePointer } });
});

afterAll(async () => {
  __resetCapabilityRegistry();
  await db.end();
});

const personal = { owner_level: "user", owner_id: userId, visibility: "private", project_id: null };
const inProject = { ...personal, project_id: "active" };
const shared = { owner_level: "organization", owner_id: orgId, visibility: "organization", project_id: null };
const target = { ...shared, visibility: "private", project_id: "target" };

// A project ceiling puts the write inside its project, so it cannot re-save from outside.
const cases = [
  ["first", "none",     "none",    personal],
  ["first", "none",     "org",     shared],
  ["first", "none",     "project", target],
  ["first", "active",   "none",    inProject],
  ["first", "active",   "org",     { ...shared, project_id: "active" }],
  ["first", "active",   "project", target],
  ["first", "archived", "none",    "refused"],
  ["first", "archived", "org",     "refused"],
  ["first", "archived", "project", target],
  ["again", "none",     "none",    personal],
  ["again", "none",     "org",     personal],
  ["again", "active",   "none",    inProject],
  ["again", "active",   "org",     inProject],
  ["again", "archived", "none",    "refused"],
  ["again", "archived", "org",     "refused"],
] as const;

const org: OboCeilingChain = [{ tier: "organization", id: orgId }];
const ceilings: Record<string, OboCeilingChain | undefined> = {
  none: undefined, org, project: [...org, { tier: "project", id: "target" }],
};
const matrix = cases.flatMap(([stage, project, ceiling, expected]) =>
  ["stated", "absent"].flatMap(source =>
    ["direct", "repair"].map(way => ({ stage, project, ceiling, expected, source, way }))));

async function stored(externalId: string) {
  const { rows } = await db.query(
    "SELECT * FROM objects WHERE data->>'external_id' = $1", [externalId],
  );
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0] ?? null;
}

const paired = new Map<string, unknown>();
it.each(matrix)("$stage save, source $source, project $project, ceiling $ceiling, $way", async ({
  stage, source, project, ceiling, expected, way,
}) => {
  const entry = {
    type: "contact", orgId, userId, externalId: randomUUID(), name: "Revised",
    ...(source === "stated" ? { external_source: packageName } : {}),
  };
  const surrounding = project === "none" ? {} : { projectContext: { projectId: project } };
  if (stage === "again") {
    if (project === "archived") await db.query("UPDATE projects SET archived_at = NULL WHERE id = 'archived'");
    try {
      await frames.run(surrounding, () => save({ ...entry, name: "Original" }));
    } finally {
      if (project === "archived") await db.query("UPDATE projects SET archived_at = now() WHERE id = 'archived'");
    }
  }
  const before = await stored(entry.externalId);
  if (stage === "again") {
    expect(before).toMatchObject({ ...personal, project_id: project === "none" ? null : project, version: 1 });
  } else {
    expect(before).toBeNull();
  }

  const frame = { oboCeiling: ceilings[ceiling], ...(stage === "first" ? surrounding : {}) };
  let attempt: Promise<void>;
  if (way === "direct") {
    attempt = frames.run(frame, () => save(entry));
  } else {
    queue.length = 0;
    writePointer.mockClear();
    classify.mockRejectedValueOnce(new Error("classifier unavailable"));
    await frames.run(frame, async () => {
      await expect(save(entry)).rejects.toThrow(/no installed artifact extension defines/);
      expect(await stored(entry.externalId)).toEqual(before);
      const { jobs } = createExtensionHostContext(packageName, ["jobs"]);
      await withActorContext({
        principalType: "HumanUser", principalId: userId, organizationId: orgId,
        platformRole: "member", orgRole: "member", authSource: "ui", policyVersion: "v2",
      }, () => jobs.enqueue(jobName, entry));
    });
    expect(queue).toHaveLength(1);
    const job = queue[0]!;
    expect(job.name).toBe(jobName);
    await expect(dispatchRegisteredJob(job, job.id!)).resolves.toBeUndefined();
    expect(writePointer).toHaveBeenCalledOnce();
    expect(queue).toHaveLength(1);
    attempt = writePointer.mock.results[0]!.value;
  }
  if (expected === "refused") {
    await expect(attempt).rejects.toMatchObject({
      name: "AuthzError", statusCode: 403, reason: "forbidden",
      message: "Project is archived; new writes rejected (archived)",
    });
  } else {
    await expect(attempt).resolves.toBeUndefined();
  }

  const after = await stored(entry.externalId);
  if (expected === "refused") {
    expect(after).toEqual(before);
  } else {
    expect(after).toMatchObject({ ...expected, data: { name: entry.name }, version: stage === "first" ? 1 : 2 });
  }
  const result = after && {
    level: after.owner_level, owner: after.owner_id, visibility: after.visibility,
    project: after.project_id, version: after.version, name: after.data.name,
  };
  const key = [stage, source, project, ceiling].join("/");
  if (paired.has(key)) expect(result).toEqual(paired.get(key));
  else paired.set(key, result);
});

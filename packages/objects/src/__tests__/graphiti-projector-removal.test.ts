// Removing a row from the knowledge graph (cinatra#5114): after a delete, and
// after a change of its scope. The job worker is the real one. The graph and the
// tables it works on are small stand-ins. The table gives only the columns that
// were asked for, and `minutes` says how long ago the last hand-over was. The graph gives each entry an id of its
// own when it writes it, and refuses an id it does not know, as the server does.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Entry = { uuid: string; name: string; content: string; group_id: string };
type Job = { id: string; object_id: string; object_version: number; org_id: string; operation: "upsert" | "delete"; status: string; attempts: number; order: number };

const world = vi.hoisted(() => ({
  entries: [] as Entry[],
  queued: [] as Entry[],
  given: 0,
  reachable: true,
  answers: true,
  row: {} as Record<string, unknown>,
  jobs: [] as Job[],
  order: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra" }));
vi.mock("../graphiti-client", () => {
  const reach = () => {
    if (!world.reachable) throw new Error("the graph is not reachable");
  };
  return {
    identityHashToUuid: (id: string, lane: string) => `${id}@${lane}`,
    addTriplet: async (input: { source_node_name: string; source_node_uuid: string }) => ({
      nodes: [{ uuid: input.source_node_uuid, name: input.source_node_name }],
    }),
    addEpisode: async (input: { name: string; episode_body: string; group_id: string }) => {
      reach();
      world.queued.push({ uuid: `graph-${++world.given}`, name: input.name, content: input.episode_body, group_id: input.group_id });
      if (!world.answers) throw new Error("no answer");
    },
    getEpisodes: async (input: { group_ids: string[]; max_episodes?: number }) => {
      reach();
      return { episodes: world.entries.filter((e) => input.group_ids.includes(e.group_id)).slice(0, input.max_episodes ?? 10) };
    },
    deleteEpisode: async ({ uuid }: { uuid: string }) => {
      reach();
      const at = world.entries.findIndex((e) => e.uuid === uuid);
      if (at < 0) throw new Error("not found");
      world.entries.splice(at, 1);
    },
  };
});
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: { text: string; values: unknown[] }[] }) =>
    queries.map(({ text, values }) => {
      const { row, jobs } = world;
      if (text.includes("graphiti_projection_outbox")) {
        if (text.includes("recovered from stuck")) return { rows: [] };
        if (text.includes("SKIP LOCKED")) {
          const claimed = jobs.filter((j) => ["pending", "failed"].includes(j.status) && j.attempts < Number(values[0])).sort((a, b) => a.order - b.order).slice(0, Number(values[1]));
          for (const job of claimed) Object.assign(job, { status: "processing", attempts: job.attempts + 1 });
          return { rows: claimed.map((job) => ({ ...job, projection_epoch: null, payload_hash: null })) };
        }
        const job = jobs.find((j) => j.id === values.at(-1))!;
        job.status = /SET status = '(\w+)'/.exec(text)![1]!;
        if (text.includes("attempts = attempts - 1")) job.attempts -= 1;
        if (text.includes("created_at = now()")) job.order = ++world.order;
        return { rows: [] };
      }
      if (text.startsWith("SELECT id, type")) {
        if (values[0] !== row.id || (text.includes("AND deleted_at IS NULL") && row.deleted_at)) return { rows: [] };
        const asked = text.slice(text.indexOf("SELECT") + 6, text.indexOf("FROM"));
        const limit = /graphiti_projected_at > now\(\) - interval '(\d+) minutes' AS recently_projected/.exec(asked);
        const columns = asked.split(",").map((column) => column.trim()).filter((column) => column in row);
        return { rows: [{ ...Object.fromEntries(columns.map((c) => [c, row[c]])), ...(limit && row.minutes !== null ? { recently_projected: Number(row.minutes) < Number(limit[1]) } : {}) }] };
      }
      if (text.startsWith("UPDATE")) {
        row.graphiti_sync_status = /graphiti_sync_status = '(\w+)'/.exec(text)![1];
        for (const [, column, value] of text.matchAll(/(graphiti_episode_uuid|projected_group_id|graphiti_projected_version) = (NULL|\$\d)/g)) {
          row[column!] = value === "NULL" ? null : values[Number(value!.slice(1)) - 1];
        }
        if (text.includes("graphiti_projected_at = now()")) row.minutes = 0;
      }
      return { rows: [], rowCount: 1 };
    }),
}));

import { processProjectionOutbox } from "../graphiti-projector";

const TYPE = "@cinatra-ai/memory:concept";
const ID = "row-1";
/** The graph writes what is in its queue. */
const graphWrites = () => world.entries.push(...world.queued.splice(0));
const ours = () => [...world.entries, ...world.queued].filter((e) => e.content.includes(ID));
const lanes = () => ours().map((e) => e.group_id);
const job = (operation: Job["operation"]) =>
  world.jobs.push({ id: `job-${world.jobs.length + 1}`, object_id: ID, object_version: Number(world.row.version), org_id: "org-1", operation, status: "pending", attempts: 0, order: ++world.order });
const last = () => world.jobs.at(-1)!;
const change = (fields: object) => Object.assign(world.row, fields, { version: Number(world.row.version) + 1 });
/** What the soft delete of the application writes. */
const userDeletes = () => {
  change({ deleted_at: "2026-01-01", graphiti_sync_status: "pending" });
  job("delete");
};
const makePublic = () => {
  change({ visibility: "public" });
  job("upsert");
};
const moveToOrganization = () => {
  change({ owner_level: "organization", owner_id: "org-1", visibility: "organization" });
  job("upsert");
};
const userLane = "cinatra-org-org-1-user-user-1";
const organizationLane = "cinatra-org-org-1";
const other = { uuid: "graph-other", name: `Mentions [oid:${ID}]`, content: JSON.stringify({ text: ID, _cinatra: { objectId: "row-2", version: 1 } }), group_id: userLane };


beforeEach(async () => {
  Object.assign(world, { entries: [], queued: [], reachable: true, answers: true, jobs: [], order: 0 });
  world.row = {
    id: ID, type: TYPE, data: {}, org_id: "org-1", version: 1, run_id: null, agent_id: null, source: "agent",
    graphiti_projected_version: null, graphiti_episode_uuid: null, projected_group_id: null, deleted_at: null, minutes: null, created_at: "2026-01-01",
    owner_level: "user", owner_id: "user-1", visibility: "private", project_id: null,
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  job("upsert");
  await processProjectionOutbox();
  graphWrites();
  expect(lanes()).toEqual([userLane]);
});

describe.each([
  ["a delete", userDeletes, "deleted", []],
  ["a change to public", makePublic, "skipped", []],
  ["a move to the organization", moveToOrganization, "synced", [organizationLane]],
] as const)("%s", (_name, act, status, left) => {
  const settled = () => {
    expect(last().status).toBe("done");
    expect(world.row.graphiti_sync_status).toBe(status);
    expect(lanes()).toEqual(left);
  };

  it("removes every entry of the row from its lane, and no entry that only mentions it", async () => {
    change({});
    job("upsert");
    await processProjectionOutbox();
    graphWrites();
    expect(lanes()).toEqual([userLane, userLane]);
    const others = Array.from({ length: 30 }, (_, n) => ({ ...other, uuid: `graph-other-${n}` }));
    world.entries.unshift(...others);
    act();
    await processProjectionOutbox();
    expect(world.entries.splice(0, others.length)).toEqual(others);
    settled();
  });

  it("is tried again while the graph is not reachable, and the row is not marked before", async () => {
    act();
    world.reachable = false;
    expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 1, waiting: 0 });
    expect(last()).toMatchObject({ status: "failed", attempts: 1 });
    expect(world.row).toMatchObject({ graphiti_sync_status: "failed", projected_group_id: userLane });
    world.reachable = true;
    await processProjectionOutbox();
    settled();
  });

  it("is done when the entry is already gone", async () => {
    world.entries.length = 0;
    world.row.minutes = 11;
    act();
    await processProjectionOutbox();
    settled();
  });

  it("waits for an entry that the graph has not written yet, without using up its attempts", async () => {
    world.queued.push(...world.entries.splice(0));
    act();
    for (let round = 0; round < 8; round++) expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(last()).toMatchObject({ status: "pending", attempts: 0 });
    expect(world.row.projected_group_id).toBe(userLane);
    graphWrites();
    await processProjectionOutbox();
    settled();
  });

  it("removes an entry that the graph took over without an answer", async () => {
    // The first hand-over of the row: the graph takes it, its answer is lost.
    Object.assign(world, { entries: [], queued: [], jobs: [], answers: false });
    Object.assign(world.row, { projected_group_id: null, graphiti_projected_version: null, graphiti_episode_uuid: null, minutes: null });
    job("upsert");
    await processProjectionOutbox();
    expect(last().status).toBe("failed");
    world.jobs.length = 0;
    world.answers = true;
    act();
    await processProjectionOutbox();
    expect(last().status).toBe("pending");
    graphWrites();
    world.row.minutes = 10;
    await processProjectionOutbox();
    settled();
  });

  it("stops waiting ten minutes after the hand-over when the entry never comes", async () => {
    world.entries.length = 0;
    act();
    world.row.minutes = 9;
    await processProjectionOutbox();
    expect(last().status).toBe("pending");
    world.row.minutes = 10;
    await processProjectionOutbox();
    settled();
  });
});

it("a row that never went to the graph is deleted without asking the graph", async () => {
  Object.assign(world.row, { projected_group_id: null, graphiti_projected_version: null });
  world.reachable = false;
  userDeletes();
  await processProjectionOutbox();
  expect(last().status).toBe("done");
  expect(world.row.graphiti_sync_status).toBe("deleted");
});

it("a delete that comes after the row was restored leaves the entries alone", async () => {
  userDeletes();
  change({ deleted_at: null });
  await processProjectionOutbox();
  expect(last().status).toBe("done");
  expect(lanes()).toEqual([userLane]);
});

it("a delete waits for a later version that the graph took over without an answer", async () => {
  change({});
  job("upsert");
  world.answers = false;
  await processProjectionOutbox();
  world.jobs.length = 0;
  userDeletes();
  await processProjectionOutbox();
  expect(last().status).toBe("pending");
  graphWrites();
  world.row.minutes = 10;
  await processProjectionOutbox();
  expect(last().status).toBe("done");
  expect(ours()).toEqual([]);
});

it("a job that waits goes behind the others", async () => {
  world.queued.push(...world.entries.splice(0));
  userDeletes();
  const waiting = last();
  world.jobs.push({ ...waiting, id: "job-of-another-row", object_id: "row-2", order: ++world.order });
  await processProjectionOutbox({ batchSize: 1 });
  expect(waiting.status).toBe("pending");
  await processProjectionOutbox({ batchSize: 1 });
  expect(last().status).toBe("done");
});

it("an entry is written once to the new lane when the first hand-over there failed", async () => {
  moveToOrganization();
  const push = vi.spyOn(world.queued, "push").mockImplementationOnce(() => {
    throw new Error("the hand-over failed");
  });
  expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 1, waiting: 0 });
  push.mockRestore();
  expect(lanes()).toEqual([]);
  await processProjectionOutbox();
  expect(last().status).toBe("done");
  expect(lanes()).toEqual([organizationLane]);
});

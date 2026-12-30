// Removing a row from the knowledge graph (cinatra#5114): after a delete, and
// after a change of its scope. The job worker and the rebuild driver are the real ones. The graph and
// the tables they work on are small stand-ins, and `world.now` is the clock of the tables in minutes.
// The graph gives each entry an id of its own when it writes it, and refuses an id it does not know,
// as the server does. The table honours the conditions of a statement that these cases rest on.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Entry = { uuid: string; name: string; content: string; group_id: string };
type Job = { id: string; object_id: string; object_version: number; org_id: string; operation: "upsert" | "delete"; status: string; attempts: number; order: number; projection_epoch: number | null };

const world = vi.hoisted(() => ({
  entries: [] as Entry[],
  queued: [] as Entry[],
  given: 0,
  reachable: true,
  /** What the next hand-over meets: "ok", the graph takes it and its answer is lost, or the graph does not get it. */
  handOver: "ok" as "ok" | "no answer" | "not taken",
  /** Runs once, while the worker asks the graph for the named thing. */
  meanwhile: null as null | { on: "list" | "add"; run: () => unknown },
  now: 0,
  row: {} as Record<string, unknown>,
  jobs: [] as Job[],
  order: 0,
  journal: null as null | { id: string; group_id: string; org_id: string; from_epoch: number; to_epoch: number; phase: string; checkpoint: null; reason: object },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra" }));
vi.mock("../graphiti-client", () => {
  const reach = () => {
    if (!world.reachable) throw new Error("the graph is not reachable");
  };
  const pause = async (on: "list" | "add") => {
    const run = world.meanwhile?.on === on ? world.meanwhile.run : null;
    if (!run) return;
    world.meanwhile = null;
    await run();
  };
  return {
    identityHashToUuid: (id: string, lane: string) => `${id}@${lane}`,
    addTriplet: async (input: { source_node_name: string; source_node_uuid: string }) => ({
      nodes: [{ uuid: input.source_node_uuid, name: input.source_node_name }],
    }),
    addEpisode: async (input: { name: string; episode_body: string; group_id: string }) => {
      reach();
      const how = world.handOver;
      if (how === "not taken") throw new Error("not taken");
      await pause("add");
      world.queued.push({ uuid: `graph-${++world.given}`, name: input.name, content: input.episode_body, group_id: input.group_id });
      if (how === "no answer") throw new Error("no answer");
    },
    getEpisodes: async (input: { group_ids: string[]; max_episodes?: number }) => {
      reach();
      await pause("list");
      return { episodes: world.entries.filter((e) => input.group_ids.includes(e.group_id)).slice(0, input.max_episodes ?? 10) };
    },
    deleteEpisode: async ({ uuid }: { uuid: string }) => {
      reach();
      const at = world.entries.findIndex((e) => e.uuid === uuid);
      if (at < 0) throw new Error("not found");
      world.entries.splice(at, 1);
    },
    clearGraph: async ({ group_ids }: { group_ids: string[] }) => {
      reach();
      world.entries = world.entries.filter((e) => !group_ids.includes(e.group_id));
    },
  };
});
vi.mock("@/lib/postgres-sync", () => {
  const done = (rowCount: number) => ({ rows: [], rowCount });
  /** The rows that a rebuild leaves out: a private memory row that stands in a lane of its own. */
  const leftOut = (text: string) => {
    const { row } = world;
    const nested = row.owner_level === "user" && row.projected_group_id !== null && row.projected_group_id !== `cinatra-org-${row.org_id}`;
    const known = row.graphiti_projected_version !== null || row.graphiti_projected_at === null;
    return nested && (known || !/graphiti_projected_version IS NOT NULL OR \w+\.graphiti_projected_at IS NULL/.test(text));
  };
  const outbox = (text: string, values: unknown[]) => {
    const { jobs } = world;
    if (text.includes("recovered from stuck") || text.includes("row deleted during rebuild")) return done(0);
    if (text.includes("SKIP LOCKED")) {
      const claimed = jobs.filter((j) => ["pending", "failed"].includes(j.status) && j.attempts < Number(values[0])).sort((a, b) => a.order - b.order).slice(0, Number(values[1]));
      for (const job of claimed) Object.assign(job, { status: "processing", attempts: job.attempts + 1 });
      return { rows: claimed.map((job) => ({ ...job, payload_hash: null })) };
    }
    if (text.includes("AS in_flight")) return { rows: [{ in_flight: jobs.filter((j) => j.projection_epoch === values[1] && ["pending", "processing"].includes(j.status)).length, failed: 0 }] };
    if (text.includes("count(*)")) return { rows: [{ n: jobs.filter((j) => j.status === "processing").length }] };
    if (text.includes("superseded by")) {
      if (!text.includes("o.operation <> 'delete'")) throw new Error("a rebuild must leave a delete open");
      if (!leftOut(text)) for (const j of jobs) if (["pending", "failed"].includes(j.status) && j.operation !== "delete") j.status = "done";
      return done(0);
    }
    const job = jobs.find((j) => j.id === values.at(-1))!;
    job.status = /SET status = '(\w+)'/.exec(text)![1]!;
    if (text.includes("attempts = attempts - 1")) job.attempts -= 1;
    if (text.includes("created_at = now()")) job.order = ++world.order;
    return done(1);
  };
  const rebuild = (text: string, values: unknown[]) => {
    const { journal, row } = world;
    if (text.startsWith("WITH j AS")) {
      if (journal!.checkpoint !== null || row.deleted_at || leftOut(text)) return done(0);
      Object.assign(journal!, { checkpoint: { lastObjectId: row.id } });
      world.jobs.push({ id: `job-${world.jobs.length + 1}`, object_id: String(row.id), object_version: Number(row.version), org_id: "org-1", operation: "upsert", status: "pending", attempts: 0, order: ++world.order, projection_epoch: Number(values[1]) });
      return done(1);
    }
    if (text.startsWith("UPDATE")) {
      const phase = /SET phase = '(\w+)'/.exec(text)?.[1];
      if (phase) Object.assign(journal!, { phase });
      else throw new Error(`the rebuild failed: ${String(values[0])}`);
      return done(1);
    }
    return text.includes("count(*)") ? { rows: [{ open: 1 }] } : { rows: [{ ...journal }] };
  };
  const objects = (text: string, values: unknown[]) => {
    const { row } = world;
    if (text.startsWith("SELECT id, type")) {
      if (values[0] !== row.id || (text.includes("AND deleted_at IS NULL") && row.deleted_at)) return { rows: [] };
      const asked = text.slice(text.indexOf("SELECT") + 6, text.indexOf("FROM"));
      const wait = /graphiti_projected_at > now\(\) - interval '(\d+) minutes' AS recently_projected/.exec(asked);
      const columns = asked.split(",").map((column) => column.trim()).filter((column) => column in row);
      const at = row.graphiti_projected_at;
      return { rows: [{ ...Object.fromEntries(columns.map((c) => [c, row[c]])), ...(wait ? { recently_projected: at === null ? null : Number(at) > world.now - Number(wait[1]) } : {}) }] };
    }
    if (!text.startsWith("UPDATE")) return { rows: [] };
    if (text.includes("AND o.deleted_at IS NULL")) {
      if (row.deleted_at || leftOut(text)) return done(0);
    }
    const version = / AND version = \$(\d)/.exec(text);
    const projected = Number(row.graphiti_projected_version ?? 0);
    if (version && values[Number(version[1]) - 1] !== row.version) return done(0);
    const lane = /projected_group_id IS NOT DISTINCT FROM \$(\d)/.exec(text);
    if (lane && (values[Number(lane[1]) - 1] ?? null) !== row.projected_group_id) return done(0);
    if (text.includes("graphiti_projected_version < version") && projected >= Number(row.version)) return done(0);
    if (text.includes("graphiti_projected_version < $2") && projected >= Number(values[1])) return done(0);
    row.graphiti_sync_status = /graphiti_sync_status = '(\w+)'/.exec(text)![1];
    for (const [, column, value] of text.matchAll(/(graphiti_episode_uuid|projected_group_id|graphiti_projected_version) = (NULL|\$\d)/g)) {
      row[column!] = value === "NULL" ? null : values[Number(value!.slice(1)) - 1];
    }
    const end = /graphiti_projected_at = GREATEST\(graphiti_projected_at, now\(\) \+ interval '(\d+) minutes?'\)/.exec(text);
    if (end) row.graphiti_projected_at = Math.max(Number(row.graphiti_projected_at ?? 0), world.now + Number(end[1]));
    else if (/graphiti_projected_at = now\(\)/.test(text)) row.graphiti_projected_at = world.now;
    return done(1);
  };
  return {
    runPostgresQueriesSync: ({ queries }: { queries: { text: string; values?: unknown[] }[] }) =>
      queries.map(({ text, values = [] }) => {
        if (text.includes("graphiti_rebuild_journal")) return rebuild(text, values);
        if (text.includes("graphiti_projection_outbox")) return outbox(text, values);
        if (text.includes("graphiti_projection_policy")) return { rows: world.journal ? [{ group_id: world.journal.group_id, epoch: world.journal.to_epoch }] : [] };
        return objects(text, values);
      }),
  };
});

import { addEpisode } from "../graphiti-client";
import { processProjectionOutbox } from "../graphiti-projector";
import { driveGraphitiRebuild } from "../graphiti-rebuild";
import { objectSyncAdapterRegistry } from "../sync-adapters/registry";

const TYPE = "@cinatra-ai/memory:concept";
const ID = "row-1";
const userLane = "cinatra-org-org-1-user-user-1";
const otherUserLane = "cinatra-org-org-1-user-user-2";
const organizationLane = "cinatra-org-org-1";
/** Longer than the time that a removal waits. */
const LATER = 60;

/** The graph writes what is in its queue, or the first entry of it. */
const graphWrites = (count = world.queued.length) => world.entries.push(...world.queued.splice(0, count));
/** The row's entries in the graph, as "lane version". The graph has written its queue first. */
const standing = () => {
  graphWrites();
  return world.entries
    .filter((e) => e.name.endsWith(`[oid:${ID}]`))
    .map((e) => `${e.group_id} ${/\[v:(\d+)\]/.exec(e.name)?.[1]}`);
};
const job = (operation: Job["operation"]) =>
  world.jobs.push({ id: `job-${world.jobs.length + 1}`, object_id: ID, object_version: Number(world.row.version), org_id: "org-1", operation, status: "pending", attempts: 0, order: ++world.order, projection_epoch: null });
const last = () => world.jobs.at(-1)!;
const work = () => processProjectionOutbox();
const pass = (minutes: number) => {
  world.now += minutes;
};
const change = (fields: object, operation: Job["operation"] = "upsert") => {
  Object.assign(world.row, fields, { version: Number(world.row.version) + 1, graphiti_sync_status: "pending" });
  job(operation);
};
/** What the application writes when a person deletes or restores the row. */
const userDeletes = () => change({ deleted_at: "2026-01-01" }, "delete");
const userRestores = () => change({ deleted_at: null });
const makePublic = () => change({ visibility: "public" });
const moveToAnotherUser = () => change({ owner_level: "user", owner_id: "user-2", visibility: "private" });
const moveToOrganization = () => change({ owner_level: "organization", owner_id: "org-1", visibility: "organization" });
/** A rebuild of the organization's lane, up to its replay jobs. */
const rebuild = async () => {
  const epoch = (world.journal?.to_epoch ?? 1) + 1;
  world.journal = { id: "journal-1", group_id: organizationLane, org_id: "org-1", from_epoch: epoch - 1, to_epoch: epoch, phase: "clearing", checkpoint: null, reason: {} };
  expect(await driveGraphitiRebuild()).toMatchObject({ advanced: 1, errored: 0 });
};

beforeEach(async () => {
  Object.assign(world, { entries: [], queued: [], reachable: true, handOver: "ok", meanwhile: null, now: 1000, jobs: [], order: 0, journal: null });
  world.row = {
    id: ID, type: TYPE, data: {}, org_id: "org-1", version: 1, run_id: null, agent_id: null, source: "agent",
    graphiti_projected_version: null, graphiti_episode_uuid: null, projected_group_id: null, deleted_at: null, graphiti_projected_at: null, created_at: "2026-01-01",
    owner_level: "user", owner_id: "user-1", visibility: "private", project_id: null,
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  job("upsert");
});

describe("what stands in the graph after", () => {
  it("a projection", async () => {
    await work();
    expect(standing()).toEqual([`${userLane} 1`]);
  });

  it("a second projection", async () => {
    await work();
    change({});
    await work();
    expect(standing()).toEqual([`${userLane} 1`, `${userLane} 2`]);
  });

  it("a delete", async () => {
    await work();
    change({});
    await work();
    graphWrites();
    userDeletes();
    pass(LATER);
    await work();
    expect(standing()).toEqual([]);
  });

  it("a delete that is still at work while the row is restored and projected again", async () => {
    await work();
    graphWrites();
    pass(LATER);
    userDeletes();
    world.meanwhile = { on: "list", run: async () => {
      userRestores();
      await work();
      graphWrites();
    } };
    await work();
    pass(LATER);
    await work();
    expect(standing()).toEqual([`${userLane} 3`]);
  });

  it.each([
    ["in a lane of its own, which the rebuild does not clear", userLane, () => {}],
    ["in the lane that the rebuild clears", organizationLane, moveToOrganization],
  ])("a rebuild, for a row %s", async (_name, lane, act) => {
    act();
    await work();
    graphWrites();
    pass(LATER);
    await rebuild();
    await work();
    expect(standing()).toEqual([`${lane} ${String(world.row.version)}`]);
  });

  it.each([["not taken", 1], ["no answer", 2]] as const)("a rebuild that follows a rebuild whose hand-over was %s", async (handOver, copies) => {
    // The row stands in the organization's lane, and its type has come to use the lane of its scope.
    moveToOrganization();
    await work();
    graphWrites();
    pass(LATER);
    Object.assign(world.row, { owner_level: "user", owner_id: "user-1", visibility: "private" });
    await rebuild();
    world.handOver = handOver;
    await work();
    expect(last().status).toBe("failed");
    world.handOver = "ok";
    await rebuild();
    await work();
    expect(standing()).toEqual(Array(copies).fill(`${userLane} 2`));
    userDeletes();
    pass(LATER);
    await work();
    expect(standing()).toEqual([]);
  });

  it("a rebuild, for a row whose type has given up the lane of its scope, at the same version", async () => {
    await work();
    graphWrites();
    pass(LATER);
    Object.assign(world.row, { owner_level: "organization", owner_id: "org-1", visibility: "organization" });
    await rebuild();
    await work();
    expect(standing()).toEqual([`${organizationLane} 1`]);
  });

  it("a rebuild that follows a move whose attempts are used up", async () => {
    await work();
    graphWrites();
    pass(LATER);
    moveToAnotherUser();
    world.handOver = "not taken";
    for (let attempt = 0; attempt < 6; attempt++) await work();
    expect(last()).toMatchObject({ status: "failed", attempts: 5 });
    world.handOver = "ok";
    await rebuild();
    await work();
    expect(standing()).toEqual([`${otherUserLane} 2`]);
  });

  it("a delete that follows a lost answer, with both copies of the version still to come", async () => {
    world.handOver = "no answer";
    await work();
    world.handOver = "ok";
    await work();
    userDeletes();
    graphWrites(1);
    await work();
    expect(world.entries).toEqual([]);
    graphWrites(1);
    pass(LATER);
    await work();
    expect(last().status).toBe("done");
    expect(standing()).toEqual([]);
  });

  it("a delete when the graph writes an entry just before the end of the wait", async () => {
    // The call takes its whole time and its answer is lost, and the entry then waits almost ten minutes.
    world.handOver = "no answer";
    world.meanwhile = { on: "add", run: () => pass(1) };
    await work();
    world.jobs.length = 0;
    userDeletes();
    pass(9.5);
    await work();
    graphWrites();
    pass(0.5);
    await work();
    expect(last().status).toBe("done");
    expect(standing()).toEqual([]);
  });
});

describe.each([
  ["a delete", userDeletes, "deleted", []],
  ["a change to public", makePublic, "skipped", []],
  ["a move to the organization", moveToOrganization, "synced", [`${organizationLane} 2`]],
] as const)("%s", (_name, act, status, left) => {
  beforeEach(async () => {
    await work();
    graphWrites();
  });
  const settled = () => {
    expect(last().status).toBe("done");
    expect(world.row.graphiti_sync_status).toBe(status);
    expect(standing()).toEqual(left);
  };

  it("removes no entry that only mentions the row", async () => {
    const others = Array.from({ length: 30 }, (_, n) => ({ uuid: `graph-other-${n}`, name: `Mentions [v:1] [oid:${ID}] [v:1] [oid:row-2]`, content: ID, group_id: userLane }));
    world.entries.unshift(...others);
    act();
    pass(LATER);
    await work();
    expect(world.entries.splice(0, others.length)).toEqual(others);
    settled();
  });

  it("is tried again while the graph is not reachable, and the row is not marked before", async () => {
    pass(LATER);
    act();
    world.reachable = false;
    expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
    expect(last()).toMatchObject({ status: "failed", attempts: 1 });
    expect(world.row).toMatchObject({ graphiti_sync_status: "failed", projected_group_id: userLane });
    world.reachable = true;
    await work();
    settled();
  });

  it("is done when the entry is already gone", async () => {
    world.entries.length = 0;
    pass(LATER);
    act();
    await work();
    settled();
  });

  it("waits until eleven minutes after the hand-over began, without using up its attempts", async () => {
    world.entries.length = 0;
    act();
    pass(10.9);
    for (let round = 0; round < 8; round++) expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(last()).toMatchObject({ status: "pending", attempts: 0 });
    expect(world.row.projected_group_id).toBe(userLane);
    pass(0.1);
    await work();
    settled();
  });
});

it("a row that never went to the graph is deleted without asking the graph", async () => {
  world.jobs.length = 0;
  world.reachable = false;
  userDeletes();
  await work();
  expect(last().status).toBe("done");
  expect(world.row.graphiti_sync_status).toBe("deleted");
});

it("a rebuild leaves a waiting delete open, and the row does not come back", async () => {
  await work();
  graphWrites();
  userDeletes();
  await work();
  await rebuild();
  pass(LATER);
  await work();
  expect(world.jobs.map((j) => j.status)).toEqual(["done", "done"]);
  expect(standing()).toEqual([]);
});

it("a delete is not done while the lane holds more entries than are read", async () => {
  await work();
  graphWrites();
  pass(LATER);
  const other = { uuid: "graph-other", name: "Another [v:1] [oid:row-2]", content: "{}", group_id: userLane };
  world.entries.unshift(...Array.from({ length: 100_000 }, () => other));
  userDeletes();
  expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
  expect(world.row).toMatchObject({ graphiti_sync_status: "failed", projected_group_id: userLane });
  world.entries.splice(0, 2);
  await work();
  expect(last().status).toBe("done");
  expect(standing()).toEqual([]);
});

it("a delete that comes after the row was restored leaves the entries alone", async () => {
  await work();
  graphWrites();
  userDeletes();
  world.row.deleted_at = null;
  await work();
  expect(last().status).toBe("done");
  expect(standing()).toEqual([`${userLane} 1`]);
});

it("a job that waits goes behind the others", async () => {
  await work();
  userDeletes();
  const waiting = last();
  world.jobs.push({ ...waiting, id: "job-of-another-row", object_id: "row-2", order: ++world.order });
  await processProjectionOutbox({ batchSize: 1 });
  expect(waiting.status).toBe("pending");
  await processProjectionOutbox({ batchSize: 1 });
  expect(last().status).toBe("done");
});

it("an entry is written once to the new lane when the first hand-over there failed", async () => {
  await work();
  graphWrites();
  pass(LATER);
  moveToOrganization();
  world.handOver = "not taken";
  expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
  expect(standing()).toEqual([]);
  world.handOver = "ok";
  await work();
  expect(standing()).toEqual([`${organizationLane} 2`]);
});

describe("an adapter's entry, whatever it holds", () => {
  const ADAPTED = "test:adapted";
  /** The minutes that the adapter works before it hands over. */
  let works = 0;
  beforeEach(() => {
    works = 0;
    objectSyncAdapterRegistry.register({
      id: "adapted", targetSystem: "graphiti", displayName: "Adapted", supportedTypes: [ADAPTED], configSchema: {} as never,
      export: async () => {
        pass(works);
        await addEpisode({ name: `Any name [v:1] [oid:${ID}]`, episode_body: "[1]", source: "json", group_id: organizationLane });
        return { ok: true, externalId: "from-the-adapter" };
      },
    });
    world.row.type = ADAPTED;
  });

  it.each(["ok", "no answer"] as const)("is removed after a delete (hand-over: %s)", async (handOver) => {
    world.handOver = handOver;
    await work();
    world.jobs.length = 0;
    graphWrites();
    expect(world.entries).toHaveLength(1);
    userDeletes();
    pass(LATER);
    await work();
    expect(standing()).toEqual([]);
  });

  it("is waited for from the end of a long call", async () => {
    works = 10;
    world.handOver = "no answer";
    await work();
    world.jobs.length = 0;
    userDeletes();
    pass(9.5);
    await work();
    expect(last().status).toBe("pending");
    graphWrites();
    pass(LATER);
    await work();
    expect(standing()).toEqual([]);
  });
});

describe("a worker that is overtaken", () => {
  beforeEach(async () => {
    await work();
    graphWrites();
    pass(LATER);
  });

  it("while it removes for a move leaves the lane and the pointer of the newer projection", async () => {
    moveToOrganization();
    world.meanwhile = { on: "list", run: async () => {
      moveToAnotherUser();
      await work();
    } };
    await work();
    expect(world.row).toMatchObject({ projected_group_id: otherUserLane, graphiti_episode_uuid: `${ID}@${otherUserLane}`, graphiti_projected_version: 3, graphiti_sync_status: "synced" });
    expect(standing()).toEqual([`${otherUserLane} 3`]);
  });

  it("while it removes for a move does not hand over the older version, also when the newer one is not projected yet", async () => {
    moveToOrganization();
    world.meanwhile = { on: "list", run: moveToAnotherUser };
    await work();
    expect(world.row.projected_group_id).toBe(userLane);
    expect(standing()).toEqual([]);
    await work();
    expect(standing()).toEqual([`${otherUserLane} 3`]);
  });

  it("by a second worker for the same version leaves the lane that this one has noted", async () => {
    moveToOrganization();
    // The second worker sees another scope of the same version, notes its lane, and its hand-over fails.
    world.meanwhile = { on: "list", run: async () => {
      Object.assign(world.row, { owner_level: "user", owner_id: "user-2", visibility: "private" });
      job("upsert");
      world.handOver = "no answer";
      await work();
      world.handOver = "ok";
    } };
    await work();
    expect(world.row.projected_group_id).toBe(otherUserLane);
    await work();
    graphWrites();
    pass(LATER);
    userDeletes();
    await work();
    expect(standing()).toEqual([]);
  });

  it("by a second worker for the same version hands nothing over again", async () => {
    moveToOrganization();
    world.meanwhile = { on: "list", run: async () => {
      job("upsert");
      await work();
    } };
    await work();
    expect(world.row).toMatchObject({ projected_group_id: organizationLane, graphiti_episode_uuid: `${ID}@${organizationLane}`, graphiti_sync_status: "synced" });
    expect(standing()).toEqual([`${organizationLane} 2`]);
  });

  it("while it removes for a delete does not mark a restored row as deleted", async () => {
    userDeletes();
    world.meanwhile = { on: "list", run: userRestores };
    await work();
    expect(world.row).toMatchObject({ projected_group_id: userLane, graphiti_sync_status: "pending" });
  });

  it.each([["ok", "done"], ["no answer", "failed"]] as const)("while its hand-over is %s does not set the status of the newer version", async (handOver, status) => {
    change({});
    const overtaken = last();
    world.handOver = handOver;
    world.meanwhile = { on: "add", run: () => change({}) };
    await work();
    expect(overtaken.status).toBe(status);
    expect(world.row).toMatchObject({ graphiti_sync_status: "pending", graphiti_projected_version: 1 });
  });
});

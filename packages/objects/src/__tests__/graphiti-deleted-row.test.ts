// A deleted row leaves the knowledge graph (cinatra#5114). The job worker, the rebuild driver and the
// adapter registry are the real ones. The graph and the tables are small stand-ins, and `world.now` is
// the clock of the database in minutes. The graph writes an entry later than it takes it over, gives it
// an id of its own then, and refuses an id it does not know, as the server does.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Entry = { uuid: string; name: string; source_description?: string; content: string; group_id: string };
type Job = { id: string; object_id: string; object_version: number; org_id: string; operation: "upsert" | "delete"; status: string; attempts: number; order: number; projection_epoch: number | null };

const world = vi.hoisted(() => ({
  entries: [] as Entry[],
  queued: [] as Entry[],
  given: 0,
  reachable: true,
  answers: true,
  /** Runs once: before or after the graph makes its list, before it removes an entry, or before it takes one over. */
  meanwhile: null as null | { at: "before list" | "after list" | "remove" | "add"; run: () => unknown },
  now: 0,
  row: {} as Record<string, unknown>,
  jobs: [] as Job[],
  order: 0,
  journal: null as null | Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra" }));
vi.mock("../graphiti-client", () => {
  const reach = () => {
    if (!world.reachable) throw new Error("the graph is not reachable");
  };
  const pause = async (at: string) => {
    const run = world.meanwhile?.at === at ? world.meanwhile.run : null;
    if (!run) return;
    world.meanwhile = null;
    await run();
  };
  return {
    identityHashToUuid: (id: string, lane: string) => `${id}@${lane}`,
    addTriplet: async () => ({ nodes: [] }),
    addEpisode: async (input: { name: string; source_description?: string; episode_body: string; group_id: string }) => {
      reach();
      const { answers } = world;
      await pause("add");
      world.queued.push({ uuid: `graph-${++world.given}`, name: input.name, source_description: input.source_description, content: input.episode_body, group_id: input.group_id });
      if (!answers) throw new Error("no answer");
    },
    getEpisodes: async (input: { group_ids: string[]; max_episodes?: number }) => {
      reach();
      await pause("before list");
      const episodes = world.entries.filter((e) => input.group_ids.includes(e.group_id)).slice(0, input.max_episodes ?? 10);
      await pause("after list");
      return { episodes };
    },
    deleteEpisode: async ({ uuid }: { uuid: string }) => {
      await pause("remove");
      reach();
      const at = world.entries.findIndex((e) => e.uuid === uuid);
      if (at < 0) throw new Error("not found");
      world.entries.splice(at, 1);
    },
    clearGraph: async ({ group_ids }: { group_ids: string[] }) => {
      world.entries = world.entries.filter((e) => !group_ids.includes(e.group_id));
    },
  };
});
vi.mock("@cinatra-ai/objects/mcp-handlers", () => ({ createObjectsPrimitiveHandlers: () => ({}) }));
vi.mock("@/lib/postgres-sync", () => {
  const done = (rowCount: number) => ({ rows: [], rowCount });
  const outbox = (text: string, values: unknown[]) => {
    const { jobs } = world;
    if (text.includes("recovered from stuck") || text.includes("row deleted during rebuild")) return done(0);
    if (text.includes("SKIP LOCKED")) {
      // Without an order in the statement the database promises none: the newest job comes first then.
      const oldestFirst = /ORDER BY created_at\s+LIMIT/.test(text) ? 1 : -1;
      const claimed = jobs.filter((j) => ["pending", "failed"].includes(j.status) && j.attempts < Number(values[0])).sort((a, b) => oldestFirst * (a.order - b.order)).slice(0, Number(values[1]));
      for (const job of claimed) Object.assign(job, { status: "processing", attempts: job.attempts + 1 });
      return { rows: claimed.map((job) => ({ ...job, payload_hash: null })) };
    }
    if (text.includes("AS in_flight")) return { rows: [{ in_flight: 1, failed: 0 }] }; // The rebuild stops before it verifies.
    if (text.includes("count(*)")) return { rows: [{ n: jobs.filter((j) => j.status === "processing").length }] };
    if (text.includes("superseded by")) {
      const spared = text.includes("o.operation <> 'delete'") ? "delete" : "";
      // The jobs of a row in a lane of a person, a team or a project are left alone with every operation.
      const { projected_group_id: lane, org_id: org } = world.row;
      if (text.includes("AND NOT EXISTS") && lane !== null && lane !== `cinatra-org-${org}`) return done(0);
      for (const j of jobs) if (["pending", "failed"].includes(j.status) && j.operation !== spared) j.status = "done";
      return done(0);
    }
    const job = jobs.find((j) => j.id === values.at(-1))!;
    job.status = /SET status = '(\w+)'/.exec(text)![1]!;
    if (text.includes("attempts = attempts - 1")) job.attempts -= 1;
    if (text.includes("created_at = now()")) job.order = ++world.order;
    return done(1);
  };
  const rebuild = (text: string) => {
    if (text.startsWith("WITH j AS")) return done(0); // The only row is deleted: there is nothing to replay.
    if (text.startsWith("UPDATE")) {
      world.journal!.phase = /SET phase = '(\w+)'/.exec(text)![1];
      return done(1);
    }
    return text.includes("count(*)") ? { rows: [{ open: 1 }] } : { rows: [{ ...world.journal }] };
  };
  const objects = (text: string, values: unknown[]) => {
    const { row } = world;
    if (text.startsWith("SELECT id, type")) {
      if (values[0] !== row.id || (values[1] !== null && values[1] !== row.org_id) || (text.includes("AND deleted_at IS NULL") && row.deleted_at !== null)) return { rows: [] };
      const wait = /deleted_at > now\(\) - interval '(\d+) minutes' AS recently_deleted/.exec(text);
      return { rows: [{ ...row, recently_deleted: wait && row.deleted_at !== null ? Number(row.deleted_at) > world.now - Number(wait[1]) : null }] };
    }
    if (!text.startsWith("UPDATE") || text.includes("o.deleted_at IS NULL")) return done(0);
    const version = / AND version = \$(\d)/.exec(text);
    if (version && values[Number(version[1]) - 1] !== row.version) return done(0);
    if (text.includes("graphiti_projected_version < $2") && Number(row.graphiti_projected_version ?? 0) >= Number(values[1])) return done(0);
    row.graphiti_sync_status = /graphiti_sync_status = '(\w+)'/.exec(text)![1];
    for (const [, column, value] of text.matchAll(/(projected_group_id|graphiti_projected_version|graphiti_episode_uuid) = (NULL|\$\d)/g)) {
      row[column!] = value === "NULL" ? null : values[Number(value!.slice(1)) - 1];
    }
    return done(1);
  };
  return {
    runPostgresQueriesSync: ({ queries }: { queries: { text: string; values?: unknown[] }[] }) =>
      queries.map(({ text, values = [] }) =>
        text.includes("graphiti_rebuild_journal") ? rebuild(text)
        : text.includes("graphiti_projection_outbox") ? outbox(text, values)
        : objects(text, values)),
  };
});

import { processProjectionOutbox } from "../graphiti-projector";
import { driveGraphitiRebuild } from "../graphiti-rebuild";
import { requireObjectsProvider } from "@cinatra-ai/sdk-extensions";
import "../../../../src/lib/register-objects-provider";

const ID = "row-1";
const userLane = "cinatra-org-org-1-user-user-1";
const organizationLane = "cinatra-org-org-1";

/** The graph writes what is in its queue. */
const graphWrites = () => world.entries.push(...world.queued.splice(0));
/** The lanes of the row's entries once the graph has written its queue. */
const standing = () => {
  graphWrites();
  return world.entries.filter((e) => e.source_description?.startsWith(`[row "${ID}"] `)).map((e) => e.group_id);
};
const job = (operation: Job["operation"]) =>
  world.jobs.push({ id: `job-${world.jobs.length + 1}`, object_id: ID, object_version: Number(world.row.version), org_id: "org-1", operation, status: "pending", attempts: 0, order: ++world.order, projection_epoch: null });
const last = () => world.jobs.at(-1)!;
const change = (fields: object, operation: Job["operation"] = "upsert") => {
  Object.assign(world.row, fields, { version: Number(world.row.version) + 1, graphiti_sync_status: "pending" });
  job(operation);
};
const personDeletes = () => change({ deleted_at: world.now }, "delete");
const personRestores = () => change({ deleted_at: null });
const work = () => processProjectionOutbox();
const pass = (minutes: number) => {
  world.now += minutes;
};

beforeEach(() => {
  Object.assign(world, { entries: [], queued: [], given: 0, reachable: true, answers: true, meanwhile: null, now: 1000, jobs: [], order: 0, journal: null });
  world.row = {
    id: ID, type: "@cinatra-ai/memory:concept", data: {}, org_id: "org-1", version: 1, run_id: null, agent_id: null, source: "agent",
    graphiti_projected_version: null, graphiti_episode_uuid: null, projected_group_id: null, deleted_at: null, created_at: "2026-01-01", graphiti_sync_status: "pending",
    owner_level: "user", owner_id: "user-1", visibility: "private", project_id: null,
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  job("upsert");
});

describe("after a delete, the graph holds", () => {
  const removed = () => {
    expect(standing()).toEqual([]);
    expect(last().status).toBe("done");
    expect(world.row).toMatchObject({ graphiti_sync_status: "deleted", graphiti_episode_uuid: null, projected_group_id: null });
  };

  it("no version of the row, and every entry of another row", async () => {
    await work();
    change({});
    await work();
    graphWrites();
    expect(standing()).toEqual([userLane, userLane]);
    const others = Array.from({ length: 30 }, (_, n) => ({ uuid: `other-${n}`, name: `About [oid:${ID}]`, source_description: `[row "${ID} 2"] about [row "${ID}"] `, content: ID, group_id: userLane }));
    world.entries.unshift(...others);
    personDeletes();
    await work();
    expect(world.entries).toEqual(others);
    pass(15);
    await work();
    expect(world.entries).toEqual(others);
    removed();
  });

  it("no entry that was still in the graph's queue", async () => {
    await work();
    personDeletes();
    await work();
    graphWrites();
    pass(15);
    await work();
    removed();
  });

  it("neither of two copies of a version whose first answer was lost, when they come one after the other", async () => {
    world.answers = false;
    await work();
    world.answers = true;
    await work();
    expect(world.queued).toHaveLength(2);
    personDeletes();
    world.entries.push(world.queued.shift()!);
    await work();
    expect(world.entries).toEqual([]);
    expect(last().status).toBe("pending");
    graphWrites();
    pass(15);
    await work();
    removed();
  });

  it("no entry whose lane is not noted, because every answer was lost", async () => {
    world.answers = false;
    await work();
    world.jobs.length = 0;
    expect(world.row.projected_group_id).toBeNull();
    expect(standing()).toEqual([userLane]);
    pass(60);
    personDeletes();
    pass(15);
    await work();
    removed();
  });

  it("no entry in the noted lane when the scope of the row has changed without a job", async () => {
    await work();
    graphWrites();
    world.row.project_id = "project-1";
    personDeletes();
    pass(15);
    await work();
    removed();
  });

  it("no entry of a projection that was at work during the delete", async () => {
    world.meanwhile = { at: "add", run: async () => {
      personDeletes();
      await work();
      expect(last().status).toBe("pending");
      pass(4);
    } };
    await work();
    pass(10);
    await work();
    expect(last().status).toBe("pending");
    graphWrites();
    pass(1);
    await work();
    removed();
  });

  it("no entry in the noted lane, when the row was made public and is deleted while it leaves that lane", async () => {
    await work();
    graphWrites();
    change({ visibility: "public" });
    world.meanwhile = { at: "remove", run: personDeletes };
    await work();
    expect(world.row).toMatchObject({ graphiti_sync_status: "pending", projected_group_id: userLane });
    pass(15);
    await work();
    removed();
  });

  it("nothing when the entry was gone before", async () => {
    await work();
    world.queued.length = 0;
    personDeletes();
    pass(15);
    await work();
    removed();
  });

  describe("of a row that an adapter exports", () => {
    let exporting: () => unknown;
    let handedOver: () => unknown;
    const composed = { name: `About [oid:${ID}]`, episodeBody: '{"text":"of the adapter"}', sourceDescription: '[row "row-2"] any' };
    beforeEach(() => {
      exporting = () => {};
      handedOver = () => {};
      requireObjectsProvider().registerSyncAdapter({
        id: "adapted", targetSystem: "graphiti", displayName: "Adapted", supportedTypes: ["test:adapted"], configSchema: {} as never,
        export: async (object) => {
          await exporting();
          const { episodeUuid } = await requireObjectsProvider().addGraphitiEpisodeForObject({ objectId: object.id, orgId: object.orgId, ...composed });
          await handedOver();
          return { ok: true, externalId: episodeUuid };
        },
      });
      world.row.type = "test:adapted";
    });

    it.each([["answered", true], ["not answered", false]])("no entry that the adapter composed (hand-over %s)", async (_name, answers) => {
      world.answers = answers;
      await work();
      world.jobs.length = 0;
      expect(standing()).toEqual([organizationLane]);
      expect(world.entries).toMatchObject([{ name: composed.name, content: composed.episodeBody }]);
      personDeletes();
      pass(15);
      await work();
      expect(world.entries).toEqual([]);
      removed();
    });

    it.each([["is done", 15], ["waits", 1]])("no entry that was handed over before the delete, when the export ends while the removal %s", async (_name, minutes) => {
      let after: unknown;
      handedOver = async () => {
        graphWrites();
        personDeletes();
        pass(minutes);
        await work();
        expect(world.entries).toEqual([]);
        after = { ...world.row };
      };
      await work();
      expect(world.jobs[0]!.status).toBe("done");
      expect(after).toMatchObject({ graphiti_sync_status: minutes === 15 ? "deleted" : "pending", graphiti_episode_uuid: null });
      expect(world.row).toEqual(after);
      pass(15);
      await work();
      removed();
    });

    it("only the entry of the restored row, when the export of an older version ends after the restore", async () => {
      let after: unknown;
      handedOver = async () => {
        handedOver = () => {};
        graphWrites();
        personDeletes();
        pass(15);
        await work();
        removed();
        personRestores();
        after = { ...world.row };
      };
      await work();
      expect(world.jobs[0]!.status).toBe("done");
      expect(after).toMatchObject({ version: 3, graphiti_sync_status: "pending", graphiti_episode_uuid: null, graphiti_projected_version: null });
      expect(world.row).toEqual(after);
      await work();
      expect(standing()).toEqual([organizationLane]);
      expect(world.row).toMatchObject({ graphiti_sync_status: "synced", graphiti_projected_version: 3 });
    });

    it("no entry of an export that hands over after the delete is done", async () => {
      let done = false;
      exporting = async () => {
        personDeletes();
        pass(15);
        await work();
        removed();
        done = true;
      };
      const exported = world.jobs[0]!;
      await work();
      expect(done).toBe(true);
      expect(exported.status).toBe("failed");
      expect(world.given).toBe(0);
      removed();
    });

    it("but the entry of a living row without an organization is handed over", async () => {
      world.row.org_id = null;
      await requireObjectsProvider().addGraphitiEpisodeForObject({ objectId: ID, orgId: null, ...composed });
      expect(world.queued).toMatchObject([{ name: composed.name, group_id: "cinatra-default" }]);
    });

    it("nothing in the lane of another organization, or of none", async () => {
      for (const orgId of [null, "org-2"]) {
        await expect(requireObjectsProvider().addGraphitiEpisodeForObject({ objectId: ID, orgId, ...composed })).rejects.toThrow("no living row");
      }
      expect(world.given).toBe(0);
    });
  });

  it("nothing when a rebuild came in between: the delete stays open and still removes a late entry", async () => {
    world.row.type = "test:in-the-lane-of-the-organization";
    await work();
    expect(world.row.projected_group_id).toBe(organizationLane);
    personDeletes();
    await work();
    world.journal = { id: "journal-1", group_id: organizationLane, org_id: "org-1", from_epoch: 1, to_epoch: 2, phase: "clearing", checkpoint: null, reason: {} };
    expect(await driveGraphitiRebuild()).toMatchObject({ advanced: 1, errored: 0 });
    expect(last()).toMatchObject({ operation: "delete", status: "pending" });
    graphWrites();
    expect(world.entries).toHaveLength(1);
    pass(15);
    await work();
    removed();
  });
});

describe("when the row is restored, the graph holds the entry of the restored row", () => {
  const restoredAndProjected = async () => {
    personRestores();
    await work();
    graphWrites();
  };
  const restored = async () => {
    pass(60);
    await work();
    expect(world.jobs.every((j) => j.status === "done")).toBe(true);
    expect(standing().length).toBeGreaterThan(0);
    expect(world.entries.at(-1)!.uuid).toBe(`graph-${world.given}`);
    expect(world.row).toMatchObject({ graphiti_sync_status: "synced", graphiti_projected_version: 3, projected_group_id: userLane });
  };
  beforeEach(async () => {
    await work();
    graphWrites();
  });

  it("before the delete job ran", async () => {
    personDeletes();
    await restoredAndProjected();
    await restored();
  });

  it.each(["before list", "after list", "remove"] as const)("while the delete job is at work, %s", async (at) => {
    personDeletes();
    pass(15);
    const deletion = last();
    world.meanwhile = { at, run: restoredAndProjected };
    await work();
    expect(deletion.status).toBe(at === "remove" ? "done" : "pending");
    // Only a removal that had begun before the restore is carried out.
    expect(world.entries.map((e) => e.uuid)).toEqual(at === "remove" ? ["graph-2"] : ["graph-1", "graph-2"]);
    await restored();
  });

  it("and its status stays when the graph fails during the removal", async () => {
    personDeletes();
    pass(15);
    const deletion = last();
    world.meanwhile = { at: "remove", run: async () => {
      await restoredAndProjected();
      world.reachable = false;
    } };
    await work();
    expect(deletion.status).toBe("failed");
    expect(world.row.graphiti_sync_status).toBe("synced");
    world.reachable = true;
    await restored();
  });

  it("and after a second delete nothing", async () => {
    personDeletes();
    pass(15);
    world.meanwhile = { at: "before list", run: async () => {
      await restoredAndProjected();
      personDeletes();
    } };
    await work();
    pass(15);
    await work();
    expect(world.jobs.every((j) => j.status === "done")).toBe(true);
    expect(standing()).toEqual([]);
  });
});

describe("the delete job", () => {
  beforeEach(async () => {
    await work();
    graphWrites();
  });

  it("is tried again while the graph is not reachable, and the row is not marked before", async () => {
    personDeletes();
    pass(15);
    world.reachable = false;
    expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
    expect(last()).toMatchObject({ status: "failed", attempts: 1 });
    expect(world.row).toMatchObject({ graphiti_sync_status: "failed", projected_group_id: userLane });
    world.reachable = true;
    await work();
    expect(standing()).toEqual([]);
    expect(world.row.graphiti_sync_status).toBe("deleted");
  });

  it("removes at once, and waits for 15 minutes after the delete without using up its attempts", async () => {
    personDeletes();
    pass(14.9);
    for (let round = 0; round < 8; round++) expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(world.entries).toEqual([]);
    expect(last()).toMatchObject({ status: "pending", attempts: 0 });
    expect(world.row.graphiti_sync_status).toBe("pending");
    pass(0.1);
    expect(await work()).toEqual({ processed: 1, failed: 0, waiting: 0 });
  });

  it("does not take a removal for the last one that began before the time was over", async () => {
    personDeletes();
    pass(14.9);
    world.meanwhile = { at: "after list", run: () => pass(1) };
    expect(await work()).toMatchObject({ waiting: 1 });
  });

  it.each([["after list", 1], ["remove", 0]] as const)("stays open when the deleted row gets another version during the removal, %s", async (at, left) => {
    personDeletes();
    pass(15);
    world.meanwhile = { at, run: () => {
      world.row.version = 3;
    } };
    expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(world.entries).toHaveLength(left);
    expect(last()).toMatchObject({ status: "pending", attempts: 0 });
    expect(world.row.graphiti_sync_status).toBe("pending");
    expect(await work()).toEqual({ processed: 1, failed: 0, waiting: 0 });
    expect(world.entries).toEqual([]);
    expect(world.row.graphiti_sync_status).toBe("deleted");
  });

  const everyJobIsDone = () => {
    expect(world.jobs.map((j) => j.status)).toEqual(world.jobs.map(() => "done"));
    expect(standing()).toEqual([]);
    expect(world.row).toMatchObject({ deleted_at: 1000, graphiti_sync_status: "deleted", graphiti_episode_uuid: null, projected_group_id: null });
  };

  it.each(["after list", "remove"] as const)("and the job of a change to the deleted row both end, when the change comes %s", async (at) => {
    personDeletes();
    pass(15);
    world.meanwhile = { at, run: () => change({}) };
    expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(await work()).toEqual({ processed: 2, failed: 0, waiting: 0 });
    expect(world.given).toBe(1);
    everyJobIsDone();
  });

  it("is over, and a later change to the deleted row leaves it marked as removed", async () => {
    personDeletes();
    pass(15);
    await work();
    change({});
    expect(world.row.graphiti_sync_status).toBe("pending");
    expect(await work()).toEqual({ processed: 1, failed: 0, waiting: 0 });
    expect(world.given).toBe(1);
    everyJobIsDone();
  });

  it("alone owns the row when an older change was not projected before the delete", async () => {
    change({});
    personDeletes();
    expect(await work()).toEqual({ processed: 1, failed: 0, waiting: 1 });
    expect(world.jobs.map((j) => j.status)).toEqual(["done", "done", "pending"]);
    pass(15);
    await work();
    everyJobIsDone();
  });

  it("does not hide a projection whose row does not exist", async () => {
    change({});
    world.row.id = "row-2";
    expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
  });

  it("goes behind the others while it waits", async () => {
    personDeletes();
    const waiting = last();
    world.jobs.push({ ...waiting, id: "job-of-another-row", object_id: "row-2", order: ++world.order });
    expect(await processProjectionOutbox({ batchSize: 1 })).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect([waiting.status, last().status]).toEqual(["pending", "pending"]);
    expect(await processProjectionOutbox({ batchSize: 1 })).toEqual({ processed: 1, failed: 0, waiting: 0 });
    expect([waiting.status, last().status]).toEqual(["pending", "done"]);
  });

  it("fails after the waiting time while the lanes hold more entries than are read", async () => {
    const other = { uuid: "other", name: "Another", source_description: '[row "row-2"] any', content: "{}", group_id: userLane };
    world.entries.unshift(...Array.from({ length: 100_000 }, () => other));
    personDeletes();
    expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    pass(15);
    expect(await work()).toEqual({ processed: 0, failed: 1, waiting: 0 });
    world.entries.splice(0, 2);
    await work();
    expect(standing()).toEqual([]);
    expect(last().status).toBe("done");
  });

  it.each([
    undefined, "", "any", `[oid:${ID}]`, `[row ${ID}] any`, `[row "${ID}`, `[row "${ID}"]`, `[row "${ID}"]any`, `[row "${ID}] any`, ` [row "${ID}"] any`, `any [row "${ID}"] any`, `[row "\\q"] any`, `[row "${ID.replace("r", "\\u0072")}"] any`,
  ].flatMap((description) => [userLane, organizationLane].map((lane) => [description, lane] as const)))("passes over an entry without a complete mark, and still removes a late entry of the row: %j in %s", async (source_description, group_id) => {
    const unmarked = { uuid: "unmarked", name: `Any name [oid:${ID}]`, source_description, content: ID, group_id };
    world.entries.unshift(unmarked);
    change({});
    await work();
    expect(world.queued).toHaveLength(1);
    personDeletes();
    for (let round = 0; round < 8; round++) expect(await work()).toEqual({ processed: 0, failed: 0, waiting: 1 });
    expect(world.entries).toEqual([unmarked]);
    pass(10);
    graphWrites();
    expect(world.entries).toHaveLength(2);
    pass(5);
    expect(await work()).toEqual({ processed: 1, failed: 0, waiting: 0 });
    expect(world.entries).toEqual([unmarked]);
    expect(world.row.graphiti_sync_status).toBe("deleted");
  });
});

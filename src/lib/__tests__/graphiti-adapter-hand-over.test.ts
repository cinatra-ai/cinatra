// An adapter's entry on its whole way (cinatra#5114): the projector calls the adapter, the adapter
// hands over through the host's provider, and the provider calls the graph's client. Only the client
// and the database are stand-ins.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { addEpisode, writes } = vi.hoisted(() => ({ addEpisode: vi.fn(), writes: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/objects/graphiti-client", () => ({
  addEpisode, identityHashToUuid: (id: string, lane: string) => `${id}@${lane}`,
  addTriplet: vi.fn(), deleteEpisode: vi.fn(), getEpisodes: vi.fn(),
}));
vi.mock("@cinatra-ai/objects/mcp-handlers", () => ({ createObjectsPrimitiveHandlers: () => ({}) }));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: { text: string }[] }) =>
    queries.map(({ text }) => {
      if (text.startsWith("UPDATE")) writes.push(text);
      return text.startsWith("SELECT id, type")
        ? { rowCount: 1, rows: [{ id: "row-1", type: "test:adapted", data: {}, org_id: "org-1", version: 4, source: "agent", projected_group_id: null, graphiti_projected_version: null }] }
        : { rowCount: 1, rows: [] };
    }),
}));

import { requireObjectsProvider } from "@cinatra-ai/sdk-extensions";
import { projectObjectToGraphiti } from "@cinatra-ai/objects/graphiti-projector";
import "../register-objects-provider";

const MINUTE = 60_000;
let works = 0;

beforeEach(() => {
  vi.useFakeTimers();
  addEpisode.mockReset();
  writes.length = 0;
  requireObjectsProvider().registerSyncAdapter({
    id: "adapted", targetSystem: "graphiti", displayName: "Adapted", supportedTypes: ["test:adapted"], configSchema: {} as never,
    export: async (object) => {
      vi.setSystemTime(Date.now() + works);
      const { episodeUuid } = await requireObjectsProvider().addGraphitiEpisodeForObject({
        objectId: object.id, orgId: object.orgId, name: "Any name", episodeBody: "[1]", sourceDescription: "s",
      });
      return { ok: true, externalId: episodeUuid };
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const project = () => projectObjectToGraphiti({ objectId: "row-1", objectVersion: 4, orgId: "org-1" });

it("the entry is named by the version that is projected", async () => {
  works = 9 * MINUTE;
  await project();
  expect(addEpisode.mock.calls.map(([entry]) => entry.name)).toEqual(["Any name [v:4] [oid:row-1]"]);
});

it("an adapter that works too long hands nothing over, and the row is not marked as projected", async () => {
  works = 11 * MINUTE;
  const outcome = await project().then(() => "done", (error: Error) => error.message);
  expect(outcome).toBe("the time for this hand-over is over");
  expect(addEpisode).not.toHaveBeenCalled();
  expect(writes.some((text) => text.includes("'synced'"))).toBe(false);
});

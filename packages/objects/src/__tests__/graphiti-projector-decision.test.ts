// What of a row reaches the graph is decided once per projection, before the
// first await. One test per case: registered or not, the declared projection,
// artifact fields, revision, and a registration that changes during the wait.
//
// The wait is the lane-move purge: every row carries a prior lane, and the
// change runs inside deleteEpisode.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: vi.fn() }));
vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));
vi.mock("../graphiti-client", () => ({
  addTriplet: vi.fn(async (input: { source_node_name: string; source_node_uuid?: string }) => ({
    message: "ok",
    nodes: [{ uuid: input.source_node_uuid, name: input.source_node_name }],
    edges: [],
  })),
  addEpisode: vi.fn(),
  deleteEpisode: vi.fn(),
  // The graph's list of entries: one per row, under an id that the graph gave it.
  getEpisodes: vi.fn(async ({ group_ids }: { group_ids: string[] }) => ({
    episodes: ["obj-1"].map((objectId) => ({
      uuid: `graph-id-of-${objectId}`,
      name: "",
      group_id: group_ids[0],
      content: JSON.stringify({ _cinatra: { objectId, version: 1 } }),
    })),
  })),
  identityHashToUuid: (h: string) => h,
}));
vi.mock("@/lib/objects/effective-identity", () => ({
  resolveArtifactEffectiveIdentity: vi.fn(() => ({
    identity: { kind: "no-primary" },
    eligibleExtensions: [],
  })),
}));

import { projectObjectToGraphiti } from "../graphiti-projector";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { addEpisode, deleteEpisode } from "../graphiti-client";
import { objectTypeRegistry } from "../registry";
import type { TypeProjectionDisposition } from "../types";

const runPg = vi.mocked(runPostgresQueriesSync);
const addEp = vi.mocked(addEpisode);
const delEp = vi.mocked(deleteEpisode);

const TYPE = "@cinatra-ai/made-up:thing";
const MEMORY = "@cinatra-ai/memory:concept";

/** `null`: registered without a declared projection. */
function register(projection: TypeProjectionDisposition | null, type = TYPE) {
  objectTypeRegistry.register({
    type,
    category: "report",
    schema: z.record(z.string(), z.unknown()),
    lifecycle: { sources: ["agent"], mutableBy: ["agent"] },
    renderers: { listRow: null, card: null, detail: null },
    ...(projection ? { dispositions: { projection } } : {}),
  });
}

type Sent = "none" | "selected-fields" | "artifact-safe" | "faceted" | "capped-memory" | "full";

type Case = {
  name: string;
  type?: string;
  registered?: TypeProjectionDisposition | null;
  artifact: boolean;
  revision: boolean;
  duringWait?: () => void;
  sent: Sent;
};

const neither = { artifact: false, revision: false };
const both = { artifact: true, revision: true };
const remove = () => objectTypeRegistry._clearForTests();

const CASES: Case[] = [
  { name: "nobody registers it", ...neither, sent: "selected-fields" },
  { name: "nobody registers it, artifact fields", artifact: true, revision: false, sent: "selected-fields" },
  { name: "nobody registers it, revision only", artifact: false, revision: true, sent: "selected-fields" },
  { name: "nobody registers it, artifact fields and revision", ...both, sent: "selected-fields" },
  { name: "the retired generic artifact type", type: "@cinatra-ai/artifact:object", ...both, sent: "selected-fields" },
  { name: "a memory type nobody registers", type: MEMORY, ...both, sent: "selected-fields" },
  { name: "no declared projection, artifact fields and revision", registered: null, ...both, sent: "artifact-safe" },
  { name: "no declared projection, artifact fields only", registered: null, artifact: true, revision: false, sent: "full" },
  { name: "no declared projection, revision only", registered: null, artifact: false, revision: true, sent: "full" },
  { name: "no declared projection, neither", registered: null, ...neither, sent: "full" },
  { name: "a registered memory type", type: MEMORY, registered: null, ...neither, sent: "capped-memory" },
  { name: "projection none", registered: "none", ...both, sent: "none" },
  { name: "projection artifact-safe", registered: "artifact-safe", ...neither, sent: "faceted" },
  { name: "projection artifact-safe, artifact fields and revision", registered: "artifact-safe", ...both, sent: "faceted" },
  { name: "projection raw", registered: "raw", ...both, sent: "full" },
  { name: "registered with none during the wait", ...both, duringWait: () => register("none"), sent: "selected-fields" },
  { name: "registered without a projection during the wait", ...both, duringWait: () => register(null), sent: "selected-fields" },
  { name: "removed during the wait", registered: null, ...neither, duringWait: remove, sent: "full" },
  { name: "raw, removed during the wait", registered: "raw", ...neither, duringWait: remove, sent: "full" },
  { name: "artifact-safe, changed to none during the wait", registered: "artifact-safe", ...neither, duringWait: () => register("none"), sent: "faceted" },
];

beforeEach(() => {
  objectTypeRegistry._clearForTests();
  runPg.mockReset();
  addEp.mockReset();
  delEp.mockReset();
});

describe("projection - one decision for what reaches the graph", () => {
  it.each(CASES)("$name: $sent", async ({ type = TYPE, registered, artifact, revision, duringWait, sent }) => {
    if (registered !== undefined) register(registered, type);
    const data = {
      title: "A page",
      originKind: "external_link",
      mime: "text/html",
      name: "row-name",
      secret: "secret-value",
      excerpt: "excerpt-value",
      bodyMarkdown: "body-value",
      ...(artifact ? { artifactType: "connector-ref" } : {}),
      ...(revision ? { latestRepresentationRevisionId: "rev-1" } : {}),
    };
    runPg.mockReturnValueOnce([{
      rows: [{
        id: "obj-1",
        type,
        data,
        version: 1,
        org_id: "org-1",
        run_id: null,
        agent_id: null,
        graphiti_episode_uuid: null,
        graphiti_projected_version: null,
        source: "agent",
        created_at: "2026-01-01T00:00:00Z",
        owner_level: "organization",
        owner_id: "org-1",
        visibility: "organization",
        project_id: null,
        projected_group_id: "a-prior-lane",
      }],
    }] as never);
    runPg.mockReturnValue([{ rows: [], rowCount: 1 }] as never);
    addEp.mockResolvedValue({ uuid: "ep", name: "x", content: "{}", group_id: "g" } as never);
    delEp.mockImplementationOnce(async () => {
      duringWait?.();
      return undefined as never;
    });

    await projectObjectToGraphiti({ objectId: "obj-1", objectVersion: 1, orgId: "org-1" });

    expect(delEp).toHaveBeenCalledOnce();
    if (sent === "none") {
      expect(addEp).not.toHaveBeenCalled();
      return;
    }
    expect(addEp).toHaveBeenCalledOnce();
    const episode = addEp.mock.calls[0][0];
    const { _cinatra, cinatra_object_id, ...body } = JSON.parse(episode.episode_body);
    expect(cinatra_object_id).toBe("obj-1");
    if (sent === "selected-fields") {
      expect(body).toEqual({
        title: "A page",
        originKind: "external_link",
        mime: "text/html",
        ...(artifact ? { artifactType: "connector-ref" } : {}),
      });
      expect(episode.name).toBe("A page [oid:obj-1]");
      return;
    }
    expect(episode.name).toBe("row-name [oid:obj-1]");
    if (sent === "full") expect(body).toEqual(data);
    if (sent === "artifact-safe") {
      expect(body).toMatchObject({ latestRepresentationRevisionId: "rev-1", excerpt: "excerpt-value" });
      expect(body).not.toHaveProperty("secret");
    }
    if (sent === "faceted") {
      expect(body.baseType).toBe(type);
      expect(body).not.toHaveProperty("secret");
    }
    if (sent === "capped-memory") expect(body).toEqual({ excerpt: "body-value" });
  });
});

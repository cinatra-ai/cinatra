import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { MissingRequiredRowError, resultsOrThrow, runPostgresQueriesSync } from "@/lib/postgres-sync";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";

const capture = vi.hoisted(() => ({ source: "" }));
vi.mock("node:worker_threads", () => ({
  Worker: class {
    constructor(source: string) {
      capture.source = source;
      throw new Error("captured");
    }
  },
}));

const team = { teamId: "team", ownerUserId: null, orgId: null };
const input = { schemaName: "app", thread: { id: "chat", ...team }, explicitMirrorOrgId: null };

it("requires membership in the checked organization before team creation", () => {
  const [member, create] = buildAssistantThreadMirrorQueries({
    ...input, checked: null, memberOf: { teamId: "team", userId: "user", orgId: "org" },
  });
  expect(member).toMatchObject({ requireRow: true, values: ["team", "user", "org"] });
  expect(member.text).toContain('t."organizationId" = $3');
  expect(member.text).toContain("FOR SHARE OF t, m");
  expect(create).toMatchObject({ requireRow: true });
  for (const column of ["owner_user_id", "team_id", "org_id"]) {
    expect(create.text).toContain(`assistant_threads.${column} IS NOT DISTINCT FROM EXCLUDED.${column}`);
  }
});

it("only updates an existing chat with the checked ownership", () => {
  const [write] = buildAssistantThreadMirrorQueries({ ...input, checked: team });
  expect(write.text).toMatch(/^UPDATE "app"."assistant_threads"/);
  expect(write).toMatchObject({ requireRow: true });
  expect(write.values.slice(-3)).toEqual([null, "team", null]);
});

it("keeps database errors distinct from missing rows", () => {
  const message = 'invalid input syntax for type integer: "cinatra-thread-guard:0"';
  expect(() => resultsOrThrow({ error: { code: "22P02", message } })).toThrow(message);
});

it.each([0, 1])("ends the transaction after a required write affects %i rows", async (count) => {
  const queries = [{ text: "guard", requireRow: true }, { text: "turn" }];
  expect(() => runPostgresQueriesSync({ connectionString: "", transaction: true, queries })).toThrow("captured");
  const sent: string[] = [];
  class Client {
    async connect() {}
    async end() {}
    async query(text: string) {
      sent.push(text);
      return { rows: [], rowCount: count };
    }
  }
  const response = await new Promise<string>((resolve) => {
    const modules: Record<string, unknown> = {
      pg: { Client },
      "node:worker_threads": { workerData: { queries, transaction: true, signalBuffer: new SharedArrayBuffer(4) } },
      "node:fs": { writeFileSync: (_path: string, value: string) => resolve(value) },
    };
    runInNewContext(capture.source, { require: (id: string) => modules[id] });
  });
  expect(sent).toEqual(count ? ["BEGIN", "guard", "turn", "COMMIT"] : ["BEGIN", "guard", "ROLLBACK"]);
  const read = () => resultsOrThrow(JSON.parse(response));
  if (count) expect(read()).toHaveLength(2);
  else expect(read).toThrow(MissingRequiredRowError);
});

it("writes the exact team id used for membership", () => {
  const teamId = " team ";
  const [member, create] = buildAssistantThreadMirrorQueries({
    ...input, thread: { id: "chat", teamId }, checked: null, memberOf: { teamId, userId: "user" },
  });
  expect(member.values).toEqual([teamId, "user"]);
  expect(create.values[4]).toBe(teamId);
});

it("requires a transaction for a required row", () => {
  const queries = [{ text: "guard", requireRow: true }];
  expect(() => runPostgresQueriesSync({ connectionString: "", queries })).toThrow("Required rows need a transaction");
});

it("locks the pending mention before reconciling turns", () => {
  const [, mention, reconcile] = buildAssistantThreadMirrorQueries({
    ...input, checked: team, pendingMention: { messageId: "m1", assistantUserId: "a1" },
  });
  expect(mention).toMatchObject({ requireRow: true, values: ["chat", "legacy:4:chat:m1", "a1"] });
  expect(mention.text).toContain("content->'mentionState'->>($3::text) = 'pending'");
  expect(mention.text).toContain("FOR UPDATE");
  expect(reconcile.text).toContain("DELETE FROM");
});

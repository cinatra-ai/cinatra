// Two processes that each keep their own copy of the settings save one MCP log each, against a real Postgres
// (cinatra#8054). A process is played by its own settings cache, the only thing the two do not share.
// Run it with pnpm test:mcp-logs-two-processes and SUPABASE_DB_URL. It fails without a database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

// The schema is made below: only the table of the settings is needed.
vi.mock("@/lib/postgres-schema-init", async (original) => ({
  ...(await original<typeof import("@/lib/postgres-schema-init")>()),
  ensurePostgresSchema: () => {},
}));

import { readConnectorConfigFromDatabase, updateConnectorConfigInDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import { saveDevelopmentLogs } from "@/lib/development-logs";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { getMcpLoggingSettings } from "@/lib/mcp-logging";
import { postgresSchema } from "@/lib/postgres-config";

type Cache = typeof globalThis.__cinatraConnectorConfigCache;

/** One process: what it does runs with its own cache. */
function newProcess() {
  let cache: Cache = undefined;
  return async <T>(work: () => T | Promise<T>): Promise<T> => {
    globalThis.__cinatraConnectorConfigCache = cache;
    try {
      return await work();
    } finally {
      cache = globalThis.__cinatraConnectorConfigCache;
    }
  };
}

const logs = () => {
  const { serverEnabled, clientEnabled } = getMcpLoggingSettings();
  return { mcpServer: serverEnabled, mcpClient: clientEnabled };
};
const stored = () => newProcess()(() => readConnectorConfigFromDatabase<unknown>("mcp_logging", null));

let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await client.connect();
  await client.query(`CREATE SCHEMA "${postgresSchema}"`);
  const table = buildCreateStoreSchemaQueries(postgresSchema).find(({ text }) => text.includes(`."metadata" (key`));
  await client.query(table!.text);
});
beforeEach(() => client.query(`DELETE FROM "${postgresSchema}"."metadata"`));
afterAll(async () => {
  await client.query(`DROP SCHEMA "${postgresSchema}" CASCADE`);
  await client.end();
});

describe("two processes that save one MCP log each", () => {
  it.each([
    { first: "mcpServer", second: "mcpClient", to: true },
    { first: "mcpClient", second: "mcpServer", to: true },
    { first: "mcpServer", second: "mcpClient", to: false },
    { first: "mcpClient", second: "mcpServer", to: false },
  ])("keep both changes: $first, then $second, to $to", async ({ first, second, to }) => {
    const before = { mcpServer: !to, mcpClient: !to };
    await newProcess()(() => saveDevelopmentLogs(new Map(Object.entries(before))));
    const [a, b] = [newProcess(), newProcess()];
    expect(await a(logs)).toEqual(before);
    expect(await b(logs)).toEqual(before);

    await a(() => saveDevelopmentLogs(new Map([[first, to]])));
    // The second process still has its old copy, so this case is the one that lost a change.
    expect(await b(logs)).toEqual(before);
    await b(() => saveDevelopmentLogs(new Map([[second, to]])));

    expect(await stored()).toEqual({ serverLoggingEnabled: to, clientLoggingEnabled: to });
    expect(await b(logs)).toEqual({ mcpServer: to, mcpClient: to });
  });

  it("write the one log that was changed when nothing is stored, and both in one save", async () => {
    await newProcess()(() => saveDevelopmentLogs(new Map([["mcpClient", true]])));
    expect(await stored()).toEqual({ clientLoggingEnabled: true });
    await newProcess()(() => saveDevelopmentLogs(new Map([["mcpClient", false], ["mcpServer", true]])));
    expect(await stored()).toEqual({ clientLoggingEnabled: false, serverLoggingEnabled: true });
  });

  it("keep a change that another process stores in the middle of a save", async () => {
    let runs = 0;
    updateConnectorConfigInDatabase("mcp_logging", (before) => {
      runs += 1;
      if (runs === 1) writeConnectorConfigToDatabase("mcp_logging", { clientLoggingEnabled: true });
      return { ...before, serverLoggingEnabled: true };
    });
    expect(runs).toBe(2);
    expect(await stored()).toEqual({ clientLoggingEnabled: true, serverLoggingEnabled: true });
  });

  it("report a save that never finds the settings at rest, and write nothing over the others", async () => {
    let runs = 0;
    expect(() =>
      updateConnectorConfigInDatabase("mcp_logging", () => {
        runs += 1;
        writeConnectorConfigToDatabase("mcp_logging", { others: runs });
        return { mine: true };
      }),
    ).toThrow('The settings "mcp_logging" were not saved, because they kept changing. Try again.');
    expect(await stored()).toEqual({ others: runs });
    // The copy of this process is not older than the stored value.
    expect(readConnectorConfigFromDatabase("mcp_logging", null)).toEqual({ others: runs });
  });

  it("refuse settings with a secret field, which another save has to seal", () => {
    expect(() => updateConnectorConfigInDatabase("nango", (before) => before)).toThrow('The settings "nango" have secret fields');
  });

  it.each([null, "text", [1]])("replace a stored value that is no settings object: %j", async (broken) => {
    await newProcess()(() => writeConnectorConfigToDatabase("mcp_logging", broken));
    await newProcess()(() => saveDevelopmentLogs(new Map([["mcpServer", true]])));
    expect(await stored()).toEqual({ serverLoggingEnabled: true });
  });
});

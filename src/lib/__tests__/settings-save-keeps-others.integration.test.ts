// Saving one setting of a stored row keeps the others, against a real Postgres (cinatra#8054).
// A process is played by its own settings cache.
// Run it with pnpm test:settings-save-keeps-others and SUPABASE_DB_URL. It fails without a database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

/** The schema of this run. It is named before the first import reads the name. */
const scratch = vi.hoisted(() => {
  const before = process.env.SUPABASE_SCHEMA;
  const schema = `cinatra_x8054_${process.pid}_${Date.now()}`;
  process.env.SUPABASE_SCHEMA = schema;
  return { schema, before };
});

// The schema is made below: only the table of the settings is needed.
vi.mock("@/lib/postgres-schema-init", async (original) => ({
  ...(await original<typeof import("@/lib/postgres-schema-init")>()),
  ensurePostgresSchema: () => {},
}));

import { isRegistrationClosed, isSingleOrgMode, setRegistrationClosed, setSingleOrgMode } from "@/lib/authz/instance-mode";
import { updateConnectorConfigInDatabase } from "@/lib/connector-config-update";
import { deleteConnectorConfig, readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } from "@/lib/database";
import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";
import { postgresSchema } from "@/lib/postgres-config";
import { readSkillAutosaveConfig, writeSkillAutosaveConfig } from "@/lib/skill-autosave";

const ROW = "instance_identity";

/** One process: what it does runs with its own cache, and the cache that was there before comes back after it. */
function newProcess() {
  let own: typeof globalThis.__cinatraConnectorConfigCache = undefined;
  return async <T>(work: () => T | Promise<T>): Promise<T> => {
    const before = globalThis.__cinatraConnectorConfigCache;
    globalThis.__cinatraConnectorConfigCache = own;
    try {
      return await work();
    } finally {
      own = globalThis.__cinatraConnectorConfigCache;
      globalThis.__cinatraConnectorConfigCache = before;
    }
  };
}

const read = () => readConnectorConfigFromDatabase<unknown>(ROW, null);

let client: Client | undefined;
let made = false;

/** The stored value, read past every cache. */
async function stored(row = ROW): Promise<unknown> {
  const { rows } = await client!.query(`SELECT value FROM "${scratch.schema}"."metadata" WHERE key = $1`, [`connector_config:${row}`]);
  return rows.length === 0 ? null : JSON.parse(rows[0].value);
}

beforeAll(async () => {
  if (postgresSchema !== scratch.schema) throw new Error(`This test runs only on its own schema, not on "${postgresSchema}".`);
  client = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await client.connect();
  await client.query(`CREATE SCHEMA "${scratch.schema}"`);
  made = true;
  const table = buildCreateStoreSchemaQueries(scratch.schema).find(({ text }) => text.includes(`."metadata" (key`));
  await client.query(table!.text);
});
beforeEach(async () => {
  globalThis.__cinatraConnectorConfigCache = undefined;
  await client!.query(`DELETE FROM "${scratch.schema}"."metadata"`);
});
afterAll(async () => {
  if (made) await client!.query(`DROP SCHEMA "${scratch.schema}" CASCADE`);
  await client?.end();
  if (scratch.before === undefined) delete process.env.SUPABASE_SCHEMA;
  else process.env.SUPABASE_SCHEMA = scratch.before;
});

describe("settings that share one stored row", () => {
  const switches = async () => ({ closed: await isRegistrationClosed(), single: await isSingleOrgMode() });

  it.each([
    { first: "closed", to: true },
    { first: "closed", to: false },
    { first: "single", to: true },
    { first: "single", to: false },
  ])("saving one of these settings keeps the other ($first, $to)", async ({ first, to }) => {
    const before = { closed: !to, single: !to };
    await newProcess()(async () => {
      await setRegistrationClosed(!to);
      await setSingleOrgMode(!to);
    });
    const [a, b] = [newProcess(), newProcess()];
    expect(await a(switches)).toEqual(before);
    expect(await b(switches)).toEqual(before);
    const saves = [() => setRegistrationClosed(to), () => setSingleOrgMode(to)];
    if (first === "single") saves.reverse();

    await a(saves[0]);
    expect(await b(switches)).toEqual(before);
    await b(saves[1]);

    expect(await b(switches)).toEqual({ closed: to, single: to });
    expect(await stored()).toEqual({ closedRegistration: to, singleOrg: to });
  });
});

describe("the autosave settings", () => {
  it("saving one of them keeps the others, and answers with what is stored", async () => {
    writeSkillAutosaveConfig({ enabled: false, userCanConfigure: false, userCanSeeIndicator: false });
    const [a, b] = [newProcess(), newProcess()];
    for (const one of [a, b]) await one(readSkillAutosaveConfig);
    await a(() => writeSkillAutosaveConfig({ userCanConfigure: true, userCanSeeIndicator: true }));
    const answer = await b(() => writeSkillAutosaveConfig({ enabled: true }));
    expect(answer).toEqual({ enabled: true, userCanConfigure: true, userCanSeeIndicator: true });
    expect(await stored("skill_autosave")).toEqual(answer);
  });
});

describe("a change of stored settings", () => {
  /** A `change` during which another process stores the row `times` times. */
  function disturbed(times: number, other: (run: number) => void = (run) => writeConnectorConfigToDatabase(ROW, { others: run })) {
    const calls = { runs: 0 };
    const change = (before: Record<string, unknown>) => {
      calls.runs += 1;
      // The other process has a cache of its own.
      const own = globalThis.__cinatraConnectorConfigCache;
      globalThis.__cinatraConnectorConfigCache = undefined;
      if (calls.runs <= times) other(calls.runs);
      globalThis.__cinatraConnectorConfigCache = own;
      return { ...before, mine: true };
    };
    return { calls, change };
  }

  it.each([{ row: "a missing row" }, { row: "a stored row" }])("goes through at the fifth attempt, on $row", async ({ row }) => {
    if (row === "a stored row") writeConnectorConfigToDatabase(ROW, { others: 0 });
    const { calls, change } = disturbed(4);
    updateConnectorConfigInDatabase(ROW, change);
    expect(calls.runs).toBe(5);
    expect(await stored()).toEqual({ others: 4, mine: true });
  });

  it("is refused when the fifth attempt is disturbed too, and writes nothing over the others", async () => {
    const { calls, change } = disturbed(5);
    expect(() => updateConnectorConfigInDatabase(ROW, change)).toThrow(
      `The settings "${ROW}" were not saved, because they kept changing. Try again.`,
    );
    expect(calls.runs).toBe(5);
    expect(await stored()).toEqual({ others: 5 });
  });

  it.each([{ times: 1, now: { others: 1, mine: true } }, { times: 5, now: { others: 5 } }])(
    "leaves no old copy in the process that saves, disturbed $times times",
    async ({ times, now }) => {
      writeConnectorConfigToDatabase(ROW, { others: 0 });
      expect(read()).toEqual({ others: 0 });
      try {
        const { change } = disturbed(times);
        // A change that reads fills the cache of this process while the row is still old.
        updateConnectorConfigInDatabase(ROW, (before) => (read(), change(before)));
      } catch {
        // Five disturbed attempts are refused; the copy is what counts here.
      }
      expect(read()).toEqual(now);
      expect(await stored()).toEqual(now);
    },
  );

  it("goes through when another process removes the row in between", async () => {
    writeConnectorConfigToDatabase(ROW, { others: 0 });
    const { calls, change } = disturbed(4, () => deleteConnectorConfig(ROW));
    updateConnectorConfigInDatabase(ROW, change);
    expect(calls.runs).toBe(5);
    expect(await stored()).toEqual({ mine: true });
  });

  it("stores nothing when it fails itself, and passes its error on", async () => {
    writeConnectorConfigToDatabase(ROW, { others: 0 });
    const fails = () => {
      throw new Error("no such setting");
    };
    expect(() => updateConnectorConfigInDatabase(ROW, fails)).toThrow("no such setting");
    expect(await stored()).toEqual({ others: 0 });
  });

  it("is refused for settings with a secret field, which another save has to seal", () => {
    expect(() => updateConnectorConfigInDatabase("nango", (before) => before)).toThrow('The settings "nango" have secret fields');
  });

  it.each([null, "text", [1]])("replaces a stored value that is no settings object: %j", async (broken) => {
    writeConnectorConfigToDatabase(ROW, broken);
    updateConnectorConfigInDatabase(ROW, (before) => ({ ...before, mine: true }));
    expect(await stored()).toEqual({ mine: true });
  });
});

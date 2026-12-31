// cinatra#6427 — a save whose answer is lost is not reported as "not saved":
// the statement may have been kept (a timeout here is not a rollback).
import { beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: run }));
vi.mock("@/lib/postgres-config", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra_test" }));
vi.mock("@/lib/database", () => ({ forgetCachedConnectorConfig: vi.fn() }));
vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: vi.fn(() => "{}"),
  writeMetadataValueIfAbsentInternal: vi.fn(),
}));

import { forgetCachedConnectorConfig } from "@/lib/database";

// Loaded for each test: before the change there is no such module.
// red-first-expect: Cannot find module
let setting: typeof import("../connector-config-change");
const change = () =>
  setting.changeConnectorConfigWithRecord("agent_creation", () => ({
    value: { a: 1 },
    record: (when) => ({ text: `INSERT INTO t SELECT $1 WHERE EXISTS (SELECT 1 FROM ${when})`, values: ["x"] }),
  }));
const failWith = (message: string, code?: string) =>
  run.mockImplementation(() => {
    throw Object.assign(new Error(message), code ? { postgresErrorCode: code } : {});
  });

beforeEach(async () => {
  setting = await import("../connector-config-change");
  run.mockReset();
  vi.mocked(forgetCachedConnectorConfig).mockClear();
});

describe("changeConnectorConfigWithRecord — a kept write", () => {
  it("drops this process's cached setting, so the next check reads the new one", () => {
    run.mockReturnValue([{ rows: [{ written: 1 }] }]);
    change();
    expect(run).toHaveBeenCalledTimes(1);
    expect(forgetCachedConnectorConfig).toHaveBeenCalledWith("agent_creation");
  });
});

describe("changeConnectorConfigWithRecord — an error of the write", () => {
  it.each([
    ["Timed out while executing Postgres query.", undefined],
    ["Postgres query worker did not return a response.", undefined],
    ["Connection terminated unexpectedly", undefined],
    ["write EPIPE", "EPIPE"],
    ["terminating connection due to administrator command", "57P01"],
    ["connection failure", "08006"],
  ])("%s: it is not known what was kept, and the setting is read afresh", (message, code) => {
    failWith(message, code);
    expect(change).toThrow(setting.ConnectorConfigChangeUnknownError);
    expect(run).toHaveBeenCalledTimes(1);
    expect(forgetCachedConnectorConfig).toHaveBeenCalledWith("agent_creation");
  });

  it.each([
    ["violates check constraint", "23514"],
    ["raised by a trigger", "P0001"],
    ["deadlock detected", "40P01"],
    ["canceling statement due to statement timeout", "57014"],
  ])("%s: the database refused the statement, so its own error is given on", (message, code) => {
    failWith(message, code);
    expect(change).toThrow(message);
    expect(change).not.toThrow(setting.ConnectorConfigChangeUnknownError);
  });

  // PostgreSQL, appendix A: every class of error codes, by one code of it, and
  // each code whose outcome is not the one of its class.
  const NOT_KEPT =
    "09000 0A000 0B000 0F000 0L000 0P000 0Z000 10608 20000 21000 22000 23000 24000 25000 26000 27000 28000 2B000 2D000 " +
    "2F000 34000 38000 39000 3B000 3D000 3F000 40000 40001 40002 40P01 42000 44000 53300 54000 55000 57014 72000 P0000";
  const NOT_KNOWN =
    "00000 01000 02000 03000 08000 08003 08006 08007 08P01 25P03 25P04 40003 53000 53100 53200 53400 57000 57P01 57P02 " +
    "57P03 57P04 57P05 58000 58030 58P01 F0000 HV000 XX000 XX001 XX002 ZZ999";
  it.each(NOT_KEPT.split(" "))("%s says that nothing was kept", (code) => {
    failWith("the database's own words", code);
    expect(change).toThrow("the database's own words");
  });
  it.each(NOT_KNOWN.split(" "))("%s leaves open what was kept", (code) => {
    failWith("the database's own words", code);
    expect(change).toThrow(setting.ConnectorConfigChangeUnknownError);
  });
});

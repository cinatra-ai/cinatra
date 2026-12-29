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
    ["internal error", "XX000"],
  ])("%s: the database refused the statement, so its own error is given on", (message, code) => {
    failWith(message, code);
    expect(change).toThrow(message);
    expect(change).not.toThrow(setting.ConnectorConfigChangeUnknownError);
  });
});

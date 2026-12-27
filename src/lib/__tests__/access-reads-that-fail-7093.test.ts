/**
 * cinatra#7093: a start of an agent has to tell a failed read from an empty answer. The readers of
 * the memberships, of the platform role and of the project bindings pass a failure on when asked to,
 * and answer as before for everybody else.
 *
 * Real: the readers. Double: the database driver.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ fails: (text: string): boolean => text === "" }));

vi.mock("server-only", () => ({}));
vi.mock("pg", () => {
  class Pool {
    on() {}
    listenerCount() { return 0; }
    async query(asked: { text?: string } | string) {
      const text = typeof asked === "string" ? asked : (asked.text ?? "");
      if (database.fails(text)) throw new Error("connection lost");
      return { rows: [], rowCount: 0 };
    }
    async end() {}
  }
  return { Pool, default: { Pool } };
});

import { resolveActorGrantsForUserInOrg } from "@/lib/auth-session";
import { resolveAgentProjectAccess } from "@/lib/authz/agent-project-access";
import { readUserIsPlatformAdmin } from "@/lib/better-auth-db";

const STRICT = { throwOnReadError: true };
const projectGrants = [{ projectId: "p", effectiveRole: "write" as const }];

beforeEach(() => {
  database.fails = () => false;
});

describe.each([
  {
    read: "whether team roles exist",
    asks: /information_schema/i,
    call: (opts?: typeof STRICT) => resolveActorGrantsForUserInOrg("person", "org", opts),
    empty: { projectGrants: [], teamIds: [] },
  },
  {
    read: "the platform role",
    asks: /"user"/,
    call: (opts?: typeof STRICT) => readUserIsPlatformAdmin("person", opts),
    empty: false,
  },
  {
    read: "the project bindings",
    asks: /project_agent_template_bindings/,
    call: (opts?: typeof STRICT) => resolveAgentProjectAccess("agent", { projectGrants }, opts),
    empty: { granted: false },
  },
])("$read", ({ asks, call, empty }) => {
  it("fails for a start and answers empty for everybody else", async () => {
    expect(await call(STRICT)).toEqual(empty);
    database.fails = (text) => asks.test(text);
    expect(await (call(STRICT) as Promise<unknown>).catch(() => "the read failed")).toBe("the read failed");
    expect(await call()).toEqual(empty);
  });
});

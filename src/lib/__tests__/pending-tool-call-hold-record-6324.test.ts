import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

// The host's primitive door, as the caller passes it in, observed at its two
// seams: the request frame each call runs under and what it calls.
const seams = {
  frames: [] as unknown[],
  plan: null as null | { dispatchTarget: Record<string, string>; declaredOutward: unknown },
  calls: [] as Array<{ name: string; input: unknown; frame: unknown }>,
};
const hostPrimitives = {
  readCallerBoundToolPlan: async () => {
    seams.frames.push(mcpRequestContextStorage.getStore());
    return seams.plan;
  },
  callHostPrimitive: async (name: string, input: unknown) => {
    const frame = mcpRequestContextStorage.getStore();
    seams.frames.push(frame);
    seams.calls.push({ name, input, frame });
    return { sent: true };
  },
} as never;

import { connectorInstancePendingCallSchemaQueries } from "@/lib/connector-instance-pending-call-schema";
import {
  registrationMarkOf,
  ARGS_MAX_BYTES,
  computeArgsDigest,
  computeOutwardTargetFingerprint,
  markOutwardHoldReleaseStarted,
  computeOutwardToolFingerprint,
  parkPendingToolCall,
  parkRunToolCall,
  pendingToolCallOwner,
  readPendingCall,
  redactArgsPreview,
  runWithOutwardHoldRelease,
  takeBoundOutwardRelease,
  takeOutwardHoldRelease,
  wasOutwardHoldReleaseRefused,
  type ConnectorInstancePendingCallRecord,
  type PendingCallStoreQuery,
  type PendingCallTransaction,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";

// cinatra#6324 step 2 — the chat's pending-call record holds a plain tool call
// (a tool whose registration declares an outward effect), not only a
// destructive connector call; the executor runs the parked arguments once,
// under a single-use release.

const SESSION = { userId: "u1", orgId: "org1", sessionId: "s1" };
const ACTOR = { principalType: "HumanUser", principalId: "u1" } as never;
const OWNER = { kind: "extension", packageName: "@acme/mail-agent", version: "1.2.0", name: "mail_send" };
const OUTWARD = { subject: null };
const ARGS = { to: "a@example.com", body: "hi" };

/** The row one INSERT of the store writes: each column it names with the value its VALUES list gives it. */
function insertedRow(text: string, values: readonly unknown[]): Record<string, unknown> {
  const columns = text.slice(text.indexOf("(") + 1, text.indexOf(")")).split(",").map((column) => column.trim());
  const list = text.slice(text.indexOf("VALUES"), text.indexOf("ON CONFLICT"));
  const items = list.slice(list.indexOf("(") + 1, list.lastIndexOf(")")).split(",").map((item) => item.trim());
  expect(items).toHaveLength(columns.length);
  return Object.fromEntries(columns.map((column, i) => {
    const param = /^\$(\d+)(::\w+)?$/.exec(items[i]!)?.[1];
    return [column, param ? values[Number(param) - 1] : items[i]!.replace(/^'(.*)'$/, "$1")];
  }));
}

describe("the hold record schema", () => {
  it("adds the call kind as a nullable column with no database check (additive, no migration)", () => {
    const ddl = connectorInstancePendingCallSchemaQueries("cinatra").map((q) => q.text);
    const alter = ddl.find((q) => q.includes("ADD COLUMN IF NOT EXISTS call_kind"));
    expect(alter).toBeDefined();
    expect(alter!.replace(/\s+/g, " ").trim()).toBe(
      `ALTER TABLE "cinatra"."connector_instance_pending_call" ADD COLUMN IF NOT EXISTS call_kind text`,
    );
    expect(ddl.join("\n")).not.toMatch(/call_kind[^,)]*(NOT NULL|CHECK|DEFAULT)/);
  });

  it("adds the mark of a held call's registry entry as a nullable column", () => {
    const ddl = connectorInstancePendingCallSchemaQueries("cinatra").map((q) => q.text.replace(/\s+/g, " ").trim());
    expect(ddl).toContain(
      `ALTER TABLE "cinatra"."connector_instance_pending_call" ADD COLUMN IF NOT EXISTS registration_mark text`,
    );
  });

  it("adds the five run columns as nullable columns with no database check (cinatra#6468)", () => {
    const ddl = connectorInstancePendingCallSchemaQueries("cinatra").map((q) => q.text.replace(/\s+/g, " ").trim());
    expect(ddl).toContain(
      `ALTER TABLE "cinatra"."connector_instance_pending_call" ADD COLUMN IF NOT EXISTS run_id text, ` +
        `ADD COLUMN IF NOT EXISTS run_step_id text, ADD COLUMN IF NOT EXISTS run_step_call_id text, ` +
        `ADD COLUMN IF NOT EXISTS run_attempt_id text, ADD COLUMN IF NOT EXISTS run_generation integer`,
    );
  });
});

describe("parkPendingToolCall", () => {
  function recordingQuery() {
    const calls: Array<{ text: string; values: readonly unknown[] }> = [];
    const query = vi.fn(async (text: string, values?: readonly unknown[]) => {
      calls.push({ text, values: values ?? [] });
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.trimStart().startsWith("INSERT")) {
        return [{ id: values?.[0], expires_at: "2026-12-18T12:15:00.000Z" }];
      }
      return [];
    }) as unknown as PendingCallStoreQuery;
    return { calls, query };
  }

  it("parks the call as a tool call with the outward class and the owner's fingerprints", async () => {
    const { calls, query } = recordingQuery();
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: ARGS, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked).toMatchObject({ outcome: "parked", reused: false });
    const insert = calls.find((c) => c.text.trimStart().startsWith("INSERT"))!;
    const row = insertedRow(insert.text, insert.values);
    expect(row).toMatchObject({
      connector_key: "@acme/mail-agent",
      instance_id: "tool:1.2.0",
      server_id: "tool:extension",
      tool_name: "mail_send",
      args_hash: computeArgsDigest(ARGS).hash,
      tool_fingerprint: computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
      target_fingerprint: computeOutwardTargetFingerprint(OWNER),
      derived_class: "outward",
      surface: "chat",
      user_id: "u1",
      org_id: "org1",
      status: "pending",
      call_kind: "tool",
    });
    expect(JSON.parse(row.args as string)).toEqual(ARGS);
  });

  // The release of a run's call compares these four fields of the registration (cinatra#6470).
  it("binds a run's call to kind, package, version and name, also for an owner that names an install", async () => {
    let written: readonly unknown[] = [];
    const query = (async (text: string, values: readonly unknown[] = []) => {
      if (text.includes("FOR SHARE")) return [{ id: "run-1" }];
      if (text.trimStart().startsWith("INSERT")) written = values;
      return text.includes("count(*)") ? [{ n: 0, bytes: 0 }] : [];
    }) as unknown as PendingCallStoreQuery;
    const visit = { orgId: "org1", runId: "run-1", generation: 0, attemptId: "a1", stepId: "s1", stepCallId: "c1" };
    const parked = await parkRunToolCall(
      { visit, toolName: "mail_send", args: ARGS, owner: { ...OWNER, installId: "i1", digest: "d1" }, userId: "u1" },
      { query, transaction: async (fn) => fn(query), audit: vi.fn() },
    );
    expect(parked.outcome).toBe("parked");
    expect(written).toContain(computeOutwardTargetFingerprint(OWNER));
  });

  it("refuses arguments over the cap before any write", async () => {
    const { calls, query } = recordingQuery();
    const big = { body: "x".repeat(ARGS_MAX_BYTES) };
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: big, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked.outcome).toBe("args_too_large");
    expect(calls).toHaveLength(0);
  });

  it("binds the fingerprints to the owner's version and to the outward declaration", () => {
    expect(computeOutwardTargetFingerprint({ ...OWNER, version: "1.3.0" })).not.toBe(
      computeOutwardTargetFingerprint(OWNER),
    );
    expect(computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: null })).not.toBe(
      computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
    );
  });

  it("reads the call kind back, and an absent kind as a connector call", async () => {
    const base = { id: "cipc_1", connector_key: "k", instance_id: "i", server_id: "s", tool_name: "t", args: null,
      args_hash: "h", args_bytes: 2, args_preview: "{}", tool_fingerprint: "a", target_fingerprint: "b",
      derived_class: "outward", surface: "chat", user_id: "u1", org_id: "org1", primitive_name: null, intent: null,
      causation: null, context: null, status: "denied", failure_code: null, result_summary: null, decided_by: null,
      decided_at: null, consumed_at: null, executing_deadline: null, executed_at: null,
      expires_at: "2026-12-18T12:15:00.000Z", created_at: "2026-12-18T12:00:00.000Z", updated_at: "2026-12-18T12:00:00.000Z" };
    // Answers with the columns the statement names, as the database does.
    const reader = (row: Record<string, unknown>) =>
      (async (text: string) => {
        if (!text.trimStart().startsWith("SELECT")) return [];
        const columns = text.slice(text.indexOf("SELECT") + 6, text.indexOf("FROM")).split(",").map((c) => c.trim());
        return [Object.fromEntries(columns.map((column) => [column, row[column]]))];
      }) as unknown as PendingCallStoreQuery;
    expect((await readPendingCall("cipc_1", { query: reader({ ...base, registration_mark: "m1" }), audit: vi.fn() }))
      ?.registrationMark).toBe("m1");
    expect((await readPendingCall("cipc_1", { query: reader({ ...base, call_kind: "tool" }), audit: vi.fn() }))?.callKind)
      .toBe("tool");
    expect((await readPendingCall("cipc_1", { query: reader(base), audit: vi.fn() }))?.callKind)
      .toBe("connector_instance");
  });
});

// The preview of a parked call is kept when the call is over, and is what the person is shown.
describe("the preview of a call", () => {
  it.each([
    "password", "smtpPass", "pwd", "db_pwd", "privateKey", "private-key", "accessKey", "access_key_id",
    "secretKey", "signingKey", "clientKey", "apiKey", "API key", "passphrase", "credential", "idToken",
    "Authorization", "bearer", "jwt",
  ])("hides the value of the field %s", (name) => {
    const preview = redactArgsPreview({ to: "a@example.com", nested: [{ [name]: "value-1" }] });
    expect(preview).not.toContain("value-1");
    expect(preview).toContain("[redacted]");
    expect(preview).toContain("a@example.com");
  });

  it("keeps ordinary fields, so the person can read what they confirm", () => {
    const args = { rootPath: "/blog", sessionTitle: "Keynote", cookieNotice: "We use cookies", monkey: "see", oauthProvider: "google" };
    expect(JSON.parse(redactArgsPreview(args))).toEqual(args);
  });
});

// A load with no verified install: the row of a held chat call keeps the mark
// of the registry entry it was held against, so nothing can be thrown away.
describe("the mark of an unverified load's registry entry", () => {
  /** The mark one park writes into its row. */
  async function parkedMark(owner: Record<string, unknown>): Promise<unknown> {
    let written: unknown;
    const query = (async (text: string, values?: readonly unknown[]) => {
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (!text.trimStart().startsWith("INSERT")) return [];
      written = insertedRow(text, values ?? []).registration_mark;
      return [{ id: values?.[0], expires_at: "2026-12-18T12:15:00.000Z" }];
    }) as unknown as PendingCallStoreQuery;
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: ARGS, owner: owner as never, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked.outcome).toBe("parked");
    return written;
  }

  it("is the same for one entry, another for another, and stays after many parks", async () => {
    const entry = {};
    const first = await parkedMark({ ...OWNER, registration: entry });
    expect(typeof first).toBe("string");
    for (let i = 0; i < 1001; i++) await parkedMark({ ...OWNER, registration: {} });
    expect(await parkedMark({ ...OWNER, registration: entry })).toBe(first);
    expect(await parkedMark({ ...OWNER, registration: {} })).not.toBe(first);
  });

  /** The chat call rows, answering the park's statements by the columns each one names. */
  function cardTable() {
    const rows: Array<Record<string, unknown>> = [];
    const matching = (text: string, values: readonly unknown[]) => {
      const where = text.slice(text.indexOf("WHERE"));
      const equals = [...where.matchAll(/(\w+) = \$(\d+)/g)];
      const literals = [...where.matchAll(/(\w+) = '(\w+)'/g)];
      const absent = [...where.matchAll(/(\w+) IS NULL/g)].map(([, column]) => column!);
      const differs = /\(([\w, ]+)\)\s+IS DISTINCT FROM\s+\(([^)]+)\)/.exec(where);
      const columns = differs?.[1].split(",").map((column) => column.trim()) ?? [];
      const others = differs?.[2].split(",").map((param) => values[Number(/\$(\d+)/.exec(param)![1]) - 1]) ?? [];
      return rows.filter((row) =>
        !where.includes("expires_at <= now()") &&
        literals.every(([, column, value]) => row[column!] === value) &&
        absent.every((column) => row[column] === undefined || row[column] === null) &&
        equals.every(([, column, n]) => row[column] === values[Number(n) - 1]) &&
        (!differs || columns.some((column, i) => row[column] !== others[i])));
    };
    const query = (async (text: string, values: readonly unknown[] = []) => {
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.trimStart().startsWith("INSERT")) {
        rows.push(insertedRow(text, values));
        return [{ id: values[0], expires_at: "2026-12-18T12:15:00.000Z" }];
      }
      if (text.trimStart().startsWith("UPDATE")) {
        const hit = matching(text, values);
        const set = text.slice(text.indexOf("SET"), text.indexOf("WHERE"));
        const status = /status = '(\w+)'/.exec(set)?.[1];
        for (const row of hit) {
          if (status) row.status = status;
          if (/\bargs = NULL\b/.test(set)) row.args = null;
        }
        return hit.map((row) => ({ id: row.id, connector_key: row.connector_key, instance_id: row.instance_id, status: row.status, failure_code: null }));
      }
      if (text.trimStart().startsWith("SELECT id, expires_at")) {
        return matching(text, values).map((row) => ({ id: row.id, expires_at: "2026-12-18T12:15:00.000Z" }));
      }
      return [];
    }) as unknown as PendingCallStoreQuery;
    const audit = vi.fn();
    const park = async (call: { owner?: Record<string, unknown>; args?: Record<string, unknown>; userId?: string; toolName?: string; declaredOutward?: unknown; assistant?: string } = {}) => {
      const parked = await parkPendingToolCall(
        { toolName: call.toolName ?? "mail_send", args: call.args ?? ARGS, owner: { ...OWNER, registration: entry, ...call.owner } as never,
          declaredOutward: (call.declaredOutward ?? OUTWARD) as never, surface: "chat", userId: call.userId ?? "u1", orgId: "org1",
          ...(call.assistant ? { context: { assistant: call.assistant } } : {}) },
        transaction ? { query, transaction, audit } : { query, audit },
      );
      if (parked.outcome !== "parked") throw new Error(parked.outcome);
      return parked;
    };
    const entry = {};
    const statusOf = (id: string) => rows.find((row) => row.id === id)?.status;
    // Transactions that run beside each other: every statement yields first, and an advisory lock is one owner per
    // key until its transaction ends, as the database grants it.
    const locks = new Map<string, Promise<void>>();
    let transaction: PendingCallTransaction | undefined;
    const concurrent = () => {
      transaction = async (fn) => {
        const releases: Array<() => void> = [];
        const tx = (async (text: string, values: readonly unknown[] = []) => {
          await new Promise((resolve) => setImmediate(resolve));
          if (!text.includes("pg_advisory_xact_lock")) return query(text, values);
          const key = `${text}${JSON.stringify(values)}`;
          const before = locks.get(key) ?? Promise.resolve();
          let release!: () => void;
          locks.set(key, before.then(() => new Promise<void>((resolve) => { release = resolve; })));
          await before;
          await Promise.resolve();
          releases.push(() => release());
          return [];
        }) as PendingCallStoreQuery;
        try {
          return await fn(tx);
        } finally {
          for (const release of releases.reverse()) release();
        }
      };
    };
    return { rows, park, statusOf, concurrent, audit };
  }

  it.each([
    ["a newer version", { version: "9.0.0" }],
    ["another kind of owner", { kind: "extension-versioned" }],
    ["another package", { packageName: "@acme/other" }],
  ])("expires the card of the same call once it is made against %s", async (_label, owner) => {
    const { rows, park, statusOf, audit } = cardTable();
    const old = await park();
    const renewed = await park({ owner });
    expect(renewed).toMatchObject({ reused: false });
    expect(rows.find((row) => row.id === old.id)).toMatchObject({ status: "expired", args: null });
    expect(statusOf(renewed.id)).toBe("pending");
    expect(JSON.stringify(audit.mock.calls)).toContain(old.id);
  });

  // cinatra#6324: the same call made at the same moment against two registrations. The one that comes second has to
  // see the first one's card, whatever owner or version each of them names.
  it.each([
    ["two versions", { version: "9.0.0" }],
    ["two packages", { packageName: "@acme/other" }],
  ])("leaves one pending card when the same call is parked against %s at once", async (_label, owner) => {
    const { rows, park, concurrent } = cardTable();
    concurrent();
    const [first, second] = await Promise.all([park(), park({ owner })]);
    expect(first.id).not.toBe(second.id);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("parks different calls beside each other without one waiting for the other for good", async () => {
    const { rows, park, concurrent } = cardTable();
    concurrent();
    await Promise.all([
      park(),
      park({ args: { to: "c@example.com", body: "hi" } }),
      park({ owner: { version: "9.0.0" } }),
      park({ args: { to: "c@example.com", body: "hi" }, owner: { version: "9.0.0" } }),
    ]);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(2);
  });

  it("leaves every other card pending", async () => {
    const { rows, park, statusOf } = cardTable();
    const old = await park();
    // A connector instance's own card is that instance's call, whatever its tool is named.
    const instance = { ...rows[0], id: "cipc_instance", call_kind: "connector_instance", connector_key: "wordpress", instance_id: "site-1" };
    rows.push(instance);
    const others = [
      await park({ args: { to: "c@example.com", body: "hi" } }),
      await park({ userId: "u2" }),
      await park({ toolName: "mail_draft" }),
    ];
    // The same call's card in another organization or on another surface, a held call of an agent run, and a card
    // that is already decided.
    const apart = [
      { id: "cipc_org", org_id: "org2" },
      { id: "cipc_surface", surface: "session" },
      { id: "cipc_run", run_id: "run-1" },
      { id: "cipc_decided", status: "executed" },
    ].map((change) => ({ ...rows[0], ...change }));
    rows.push(...apart);
    expect(await park()).toMatchObject({ id: old.id, reused: true });
    await park({ owner: { version: "9.0.0" } });
    expect(statusOf("cipc_instance")).toBe("pending");
    expect(apart.map((row) => row.status)).toEqual(["pending", "pending", "pending", "executed"]);
    for (const other of others) expect(statusOf(other.id)).toBe("pending");
    expect(statusOf(old.id)).toBe("expired");
  });

  // The confirmed call is made under the assistant the row keeps, so a card asked for under another one is not this
  // call's: what it may start could differ.
  it("keeps the assistant of the turn on the row, and does not reuse a card another assistant asked for", async () => {
    const { rows, park, statusOf } = cardTable();
    const first = await park({ assistant: "assistant-a" });
    expect(rows.find((row) => row.id === first.id)!.context).toBe(JSON.stringify({ assistant: "assistant-a" }));
    expect(await park({ assistant: "assistant-a" })).toMatchObject({ id: first.id, reused: true });
    const other = await park({ assistant: "assistant-b" });
    expect(other).toMatchObject({ reused: false });
    expect(statusOf(first.id)).toBe("expired");
    expect(await park()).toMatchObject({ reused: false });
    expect(statusOf(other.id)).toBe("expired");
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  // The statement's own comparison decides here: without the column of the declaration, of the target or of the
  // mark, the old card stays and a case fails.
  it("does not reuse a pending row that another registration made", async () => {
    const { rows, park } = cardTable();
    const first = await park();
    expect(await park()).toMatchObject({ id: first.id, reused: true });
    // A replaced handler, or the same entry after a restart: a new record.
    const replaced = await park({ owner: { registration: {} } });
    expect(replaced).toMatchObject({ reused: false });
    expect(replaced.id).not.toBe(first.id);
    // Another install of the same version: a new record.
    expect(await park({ owner: { installId: "i1", digest: "d1", registration: {} } })).toMatchObject({ reused: false });
    expect(await park({ owner: { installId: "i2", digest: "d1", registration: {} } })).toMatchObject({ reused: false });
    // Another declaration of the same owner: a new record.
    const owner = { installId: "i2", digest: "d1", registration: {} };
    expect(await park({ owner, declaredOutward: { subject: "recipient" } })).toMatchObject({ reused: false });
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(1);
  });

  it("is none for a verified install and for an owner without a registry entry", async () => {
    expect(await parkedMark(OWNER)).toBeNull();
    expect(await parkedMark({ ...OWNER, installId: "i1", digest: "d1", registration: {} })).toBeNull();
  });
});

describe("the single-use release", () => {
  it("leaves the release of a run's call to the run (cinatra#6470)", async () => {
    await runWithOutwardHoldRelease({ pendingCallId: "cipc_r", toolName: "mail_send", args: ARGS, runId: "run-1" }, async () => {
      expect(takeBoundOutwardRelease("mail_send", ARGS, { owner: OWNER, declaredOutward: OUTWARD })).toEqual({ kind: "none" });
      expect(takeOutwardHoldRelease("mail_send", ARGS, "run-1")).toBe("cipc_r");
    });
  });

  const REGISTRATION = { owner: OWNER, declaredOutward: OUTWARD, generation: 3 };
  const RELEASE = {
    pendingCallId: "cipc_1",
    toolName: "mail_send",
    args: ARGS,
    toolFingerprint: computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
    targetFingerprint: computeOutwardTargetFingerprint(OWNER),
    generation: 3,
  };

  it("lets exactly the released call through, once", async () => {
    await runWithOutwardHoldRelease(RELEASE, async () => {
      // A release bound to a registration is never taken without one, nor by a run's call (cinatra#6470).
      expect(takeOutwardHoldRelease("mail_send", ARGS)).toBeNull();
      expect(takeOutwardHoldRelease("mail_send", ARGS, "run-1")).toBeNull();
      expect(takeBoundOutwardRelease("mail_send", { to: "b@example.com", body: "hi" }, REGISTRATION)).toEqual({ kind: "none" });
      expect(takeBoundOutwardRelease("other_tool", ARGS, REGISTRATION)).toEqual({ kind: "none" });
      expect(takeBoundOutwardRelease("mail_send", { body: "hi", to: "a@example.com" }, REGISTRATION))
        .toEqual({ kind: "released", pendingCallId: "cipc_1" });
      expect(takeBoundOutwardRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
    });
  });

  it("releases nothing outside its scope", () => {
    expect(takeBoundOutwardRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
  });

  // cinatra#6324 review finding 1: the release is bound to the registration.
  it.each([
    ["another owner version", { ...REGISTRATION, owner: { ...OWNER, version: "2.0.0" } }],
    ["another declaration", { ...REGISTRATION, declaredOutward: { subject: "recipient" } }],
    ["no declaration", { ...REGISTRATION, declaredOutward: null }],
    ["no owner", { ...REGISTRATION, owner: null }],
    ["another generation", { ...REGISTRATION, generation: 4 }],
  ])("refuses the released call on %s and uses the release up", async (_label, registration) => {
    const release = { ...RELEASE };
    await runWithOutwardHoldRelease(release, async () => {
      expect(takeBoundOutwardRelease("mail_send", ARGS, registration)).toEqual({ kind: "registration_changed", pendingCallId: "cipc_1" });
      expect(takeBoundOutwardRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
    });
    expect(wasOutwardHoldReleaseRefused(release)).toBe(true);
  });

  it.each([
    ["no arguments", {}],
    ["other arguments", { to: "b@example.com", body: "hi" }],
    ["arguments that are no record", null],
  ])("refuses a call of the released tool on another registration with %s", async (_label, args) => {
    const release = { ...RELEASE };
    await runWithOutwardHoldRelease(release, async () => {
      expect(takeBoundOutwardRelease("mail_send", args, { ...REGISTRATION, declaredOutward: null }))
        .toEqual({ kind: "registration_changed", pendingCallId: "cipc_1" });
    });
    expect(wasOutwardHoldReleaseRefused(release)).toBe(true);
  });
});

describe("decidePendingCall on a parked tool call", () => {
  function toolRow(overrides: Partial<ConnectorInstancePendingCallRecord> = {}): ConnectorInstancePendingCallRecord {
    return {
      id: "cipc_t1", callKind: "tool", connectorKey: OWNER.packageName, instanceId: `tool:${OWNER.version}`,
      serverId: `tool:${OWNER.kind}`, toolName: "mail_send", args: { ...ARGS }, argsHash: computeArgsDigest(ARGS).hash,
      argsBytes: 10, argsPreview: "{…}", toolFingerprint: computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
      targetFingerprint: computeOutwardTargetFingerprint(OWNER), derivedClass: "outward", surface: "chat",
      userId: SESSION.userId, orgId: SESSION.orgId, primitiveName: "mail_send", intent: null, causation: null,
      context: null, status: "pending", failureCode: null, resultSummary: null, decidedBy: null, decidedAt: null,
      consumedAt: null, executingDeadline: null, executedAt: null, expiresAt: "2026-12-18T12:15:00.000Z",
      createdAt: "2026-12-18T12:00:00.000Z", updatedAt: "2026-12-18T12:00:00.000Z", ...overrides,
    };
  }

  function makeDeps(overrides: Partial<PendingCallExecutorDeps> = {}) {
    const taken: Array<string | null> = [];
    const take = (input: { toolName: string; args: Record<string, unknown> }) => {
      const result = takeBoundOutwardRelease(input.toolName, input.args, { owner: OWNER, declaredOutward: OUTWARD });
      return result.kind === "released" ? result.pendingCallId : null;
    };
    const invokeTool = vi.fn<NonNullable<PendingCallExecutorDeps["invokeTool"]>>(async (input) => {
      taken.push(take(input));
      taken.push(take(input));
      return { sent: true };
    });
    const deps: PendingCallExecutorDeps = {
      verifyToken: vi.fn(() => ({ pendingCallId: "cipc_t1", userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
      readPendingCall: vi.fn(async () => toolRow()),
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", decidedBy: "u1" })),
      denyPendingCall: vi.fn(async (_id, input) => toolRow({ status: input.as, args: null })),
      recordOutcome: vi.fn(async (_id, input) => ({
        record: toolRow({ status: input.status, failureCode: input.failureCode ?? null, args: null }),
        lateUpgrade: false,
      })),
      readToolIdentity: vi.fn(async () => ({ owner: OWNER, declaredOutward: OUTWARD })),
      invokeTool,
      invoke: vi.fn(async () => { throw new Error("the connector road must not run"); }),
      listTools: vi.fn(async () => { throw new Error("the connector catalog must not be read"); }),
      audit: vi.fn(async () => {}),
      ...overrides,
    };
    return { deps, invokeTool, taken };
  }

  const decide = (action: "confirm" | "deny" | "cancel", deps: PendingCallExecutorDeps) =>
    decidePendingCall({ pendingCallId: "cipc_t1", action, token: "t", session: SESSION, actor: ACTOR }, deps);

  // A dev or legacy load has no verified install to store: the row keeps the
  // mark of the registry entry it was held against.
  it("runs a call only on the registry entry whose mark the row keeps", async () => {
    const parkedAgainst = {};
    const replacement = {};
    let mark: string | null = null;
    const query = vi.fn(async (text: string, values?: readonly unknown[]) => {
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (!text.trimStart().startsWith("INSERT")) return [];
      mark = insertedRow(text, values!).registration_mark as string;
      return [{ id: "cipc_t9", expires_at: "2026-12-18T12:15:00.000Z" }];
    }) as unknown as PendingCallStoreQuery;
    await parkPendingToolCall(
      {
        toolName: "mail_send", args: ARGS, owner: { ...OWNER, registration: parkedAgainst },
        declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1",
      },
      { query, audit: vi.fn() },
    );
    const confirmOn = async (registration: object, registrationMark: string | null = mark) => {
      const { deps, invokeTool } = makeDeps({
        verifyToken: vi.fn(() => ({ pendingCallId: "cipc_t9", userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
        readPendingCall: vi.fn(async () => toolRow({ id: "cipc_t9", registrationMark })),
        consumePendingCall: vi.fn(async () => toolRow({ id: "cipc_t9", status: "executing", decidedBy: "u1", registrationMark })),
        readToolIdentity: vi.fn(async () => ({ owner: { ...OWNER, registration }, declaredOutward: OUTWARD })),
      });
      await decidePendingCall({ pendingCallId: "cipc_t9", action: "confirm", token: "t", session: SESSION, actor: ACTOR }, deps);
      return { invokeTool, recorded: deps.recordOutcome };
    };

    const replaced = await confirmOn(replacement);
    expect(replaced.invokeTool).not.toHaveBeenCalled();
    expect(replaced.recorded).toHaveBeenCalledWith(
      "cipc_t9", expect.objectContaining({ status: "failed", failureCode: "target_changed" }), undefined,
    );
    // A row without the mark binds no entry of this load.
    const unbound = await confirmOn(parkedAgainst, null);
    expect(unbound.invokeTool).not.toHaveBeenCalled();
    expect(unbound.recorded).toHaveBeenCalledWith(
      "cipc_t9", expect.objectContaining({ failureCode: "target_changed" }), undefined,
    );
    expect((await confirmOn(parkedAgainst)).invokeTool).toHaveBeenCalledTimes(1);
  });

  it("builds the owner from a dispatch target with the verified install and the registry entry", () => {
    const registration = {};
    const target = { kind: "extension-default", packageName: "@acme/mail-agent", version: "1.2.0" };
    expect(
      pendingToolCallOwner({ ...target, loadedIdentity: { installId: "i1", digest: "d1", generation: 3 }, registration }, "mail_send"),
    ).toEqual({ ...target, name: "mail_send", installId: "i1", digest: "d1", registration });
    expect(pendingToolCallOwner(target, "mail_send")).toEqual({ ...target, name: "mail_send" });
  });

  it("runs the parked arguments once, under a release that is used up by the first call", async () => {
    const { deps, invokeTool, taken } = makeDeps();
    const result = await decide("confirm", deps);
    expect(result).toMatchObject({ outcome: "decided", status: "executed", alreadyDecided: false });
    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(invokeTool.mock.calls[0]![0]).toMatchObject({ toolName: "mail_send", args: ARGS, surface: "chat" });
    expect(taken).toEqual(["cipc_t1", null]);
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(deps.recordOutcome).toHaveBeenCalledWith("cipc_t1", expect.objectContaining({ status: "executed" }), undefined);
  });

  it("does not run a call whose owner moved since the park", async () => {
    const { deps, invokeTool } = makeDeps({
      readToolIdentity: vi.fn(async () => ({ owner: { ...OWNER, version: "2.0.0" }, declaredOutward: OUTWARD })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "target_changed" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("does not run a call whose tool no longer declares the same outward effect", async () => {
    const { deps, invokeTool } = makeDeps({
      readToolIdentity: vi.fn(async () => ({ owner: OWNER, declaredOutward: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_changed" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("does not run a call whose tool is gone", async () => {
    const { deps, invokeTool } = makeDeps({ readToolIdentity: vi.fn(async () => null) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_not_found" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("records a failure when the tool throws", async () => {
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => { throw new Error("smtp down"); }) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "error" });
  });

  const startedThen = (end: () => unknown) =>
    vi.fn(async () => {
      markOutwardHoldReleaseStarted();
      return end();
    });

  it("records a failure the tool reported when it throws after it started", async () => {
    const { deps } = makeDeps({ invokeTool: startedThen(() => { throw new Error("smtp down"); }) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_reported_failure" });
  });

  it("does not call a started call failed when its end cannot be written", async () => {
    const recordOutcome = vi.fn(async () => { throw new Error("db down"); });
    const { deps } = makeDeps({ invokeTool: startedThen(() => ({ sent: true })), recordOutcome });
    const result = await decide("confirm", deps);
    expect(result).toMatchObject({ outcome: "decided" });
    expect(result).not.toMatchObject({ status: "failed" });
    expect(recordOutcome).toHaveBeenCalledTimes(1);
  });

  it("never runs a denied or cancelled call", async () => {
    for (const action of ["deny", "cancel"] as const) {
      const { deps, invokeTool } = makeDeps();
      expect(await decide(action, deps)).toMatchObject({ outcome: "decided", status: action === "deny" ? "denied" : "cancelled" });
      expect(invokeTool).not.toHaveBeenCalled();
    }
  });

  it("refuses a call parked on any surface other than chat or session, without running it", async () => {
    for (const surface of ["agent_run", "public_site_widget", "unknown"]) {
      const { deps, invokeTool } = makeDeps({
        consumePendingCall: vi.fn(async () => toolRow({ status: "executing", surface })),
      });
      expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "surface_not_resumable" });
      expect(invokeTool).not.toHaveBeenCalled();
      expect(deps.readToolIdentity).not.toHaveBeenCalled();
    }
  });

  it("refuses an executing row without its arguments", async () => {
    const { deps, invokeTool } = makeDeps({
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", args: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "args_missing" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("records an indeterminate outcome at the deadline and the real one when the run ends", async () => {
    let finish: (value: unknown) => void = () => {};
    const { deps } = makeDeps({
      executeTimeoutMs: 5,
      invokeTool: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
    finish({ sent: true });
    await vi.waitFor(() =>
      expect(deps.recordOutcome).toHaveBeenCalledWith("cipc_t1", expect.objectContaining({ status: "executed" }), undefined),
    );
  });

  it("by default reads and runs a chat park under a delegated chat frame", async () => {
    seams.frames.length = 0;
    seams.calls.length = 0;
    seams.plan = { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
    const { deps } = makeDeps({ hostPrimitives });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "executed" });
    const chatFrame = {
      userId: "u1", orgId: "org1", platformRole: "member",
      delegatedActor: { delegation: "chat", userId: "u1", orgId: "org1", platformRole: "member" },
      delegatedRestricted: true,
    };
    expect(seams.frames).toEqual([chatFrame, chatFrame]);
    expect(seams.calls).toEqual([{ name: "mail_send", input: ARGS, frame: chatFrame }]);
  });

  it("by default runs a session park under the person's own frame", async () => {
    seams.frames.length = 0;
    seams.calls.length = 0;
    seams.plan = { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
    const { deps } = makeDeps({
      hostPrimitives,
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", surface: "session" })),
    });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "executed" });
    const ownFrame = { userId: "u1", orgId: "org1", platformRole: "member" };
    expect(seams.frames).toEqual([ownFrame, ownFrame]);
    expect(seams.calls).toEqual([{ name: "mail_send", input: ARGS, frame: ownFrame }]);
  });

  it("by default finds no tool when the host plans none under that name", async () => {
    seams.plan = null;
    seams.calls.length = 0;
    const { deps } = makeDeps({ hostPrimitives });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_not_found" });
    expect(seams.calls).toHaveLength(0);
  });

  it("refuses without running when the caller passes no door to the host's primitives", async () => {
    seams.calls.length = 0;
    const { deps } = makeDeps();
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_executor_unavailable" });
    expect(seams.calls).toHaveLength(0);
  });

  it("loads no screen code: the executor imports neither the MCP server's package entry nor the self-invoker", () => {
    const source = readFileSync(path.join(__dirname, "..", "connector-instance-pending-call-executor.ts"), "utf8");
    const specifiers = [...source.matchAll(/(?:import|from)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
    expect(specifiers).not.toContain("@cinatra-ai/mcp-server");
    expect(specifiers).toContain("@cinatra-ai/mcp-server/request-context");
    // The self-invoker is only named by a type import (runs nothing).
    expect(source).toMatch(/import type \{[^}]*callHostPrimitive[^}]*\} from "@\/lib\/extension-self-mcp"/);
    expect(source).not.toMatch(/import\(\s*["']@\/lib\/extension-self-mcp["']\s*\)/);
  });

  it("does not run a call that was already decided", async () => {
    const { deps, invokeTool } = makeDeps({
      consumePendingCall: vi.fn(async () => null),
      readPendingCall: vi.fn(async () => toolRow({ status: "executed", args: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ outcome: "decided", alreadyDecided: true });
    expect(invokeTool).not.toHaveBeenCalled();
  });
});

// Last in the file: it loads the store anew, which other cases must not see.
describe("the mark of a tool of the host", () => {
  it("marks a tool of the host with the process, so a later process has another mark", async () => {
    const host = { ...OWNER, kind: "host" };
    const key = Symbol.for("@cinatra-ai/host:core-tool-process-mark/v1");
    const held = globalThis as unknown as Record<symbol, unknown>;
    const first = held[key];
    const mark = registrationMarkOf(host);
    expect(typeof mark).toBe("string");
    expect(registrationMarkOf({ ...host, registration: {} })).toBe(mark);
    try {
      // Another copy of the module in this process reads the same mark.
      vi.resetModules();
      const copy = await import("@/lib/connector-instance-pending-call-store");
      expect(copy.registrationMarkOf(host)).toBe(mark);
      // A later process draws another one.
      delete held[key];
      vi.resetModules();
      const later = await import("@/lib/connector-instance-pending-call-store");
      expect(later.registrationMarkOf(host)).not.toBe(mark);
    } finally {
      held[key] = first ?? mark;
      vi.resetModules();
    }
  });
});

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
  errorAnswer: undefined as unknown,
};
const hostPrimitives = {
  readCallerBoundToolPlan: async () => {
    seams.frames.push(mcpRequestContextStorage.getStore());
    return seams.plan;
  },
  callHostPrimitive: async (name: string, input: unknown, options?: { onErrorAnswer?: (failure: AnswerFailure) => void }) => {
    const frame = mcpRequestContextStorage.getStore();
    seams.frames.push(frame);
    seams.calls.push({ name, input, frame });
    if (seams.errorAnswer !== undefined) {
      // As the door does: it reads the tool result, whose words are the error's here.
      const words = seams.errorAnswer instanceof Error ? seams.errorAnswer.message
        : typeof seams.errorAnswer === "string" ? seams.errorAnswer : null;
      options?.onErrorAnswer?.(readAnswerFailure(words === null
        ? { isError: true, structuredContent: seams.errorAnswer }
        : { isError: true, content: [{ type: "text", text: words }] })!);
      // An answer in words only arrives as a thrown error with those words.
      if (seams.errorAnswer instanceof Error) throw seams.errorAnswer;
      return seams.errorAnswer;
    }
    return { sent: true };
  },
} as never;

import { connectorInstancePendingCallSchemaQueries } from "@/lib/connector-instance-pending-call-schema";
import {
  registrationMarkOf,
  ARGS_MAX_BYTES,
  computeArgsDigest,
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  parkPendingToolCall,
  denyPendingCall,
  recordOutcome,
  readAnswerFailure,
  type AnswerFailure,
  pendingToolCallOwner,
  readPendingCall,
  runWithOutwardHoldRelease,
  takeOutwardHoldRelease,
  wasOutwardHoldReleaseRefused,
  type ConnectorInstancePendingCallRecord,
  type PendingCallStoreQuery,
  type PendingCallTransaction,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall, readToolAnswer, REFUSAL_TEXT_MAX_BYTES, NO_WORDS_TEXT, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";

// cinatra#6324 step 2 — the chat's pending-call record holds a plain tool call
// (a tool whose registration declares an outward effect), not only a
// destructive connector call; the executor runs the parked arguments once,
// under a single-use release. Nothing parks such a row yet.

const SESSION = { userId: "u1", orgId: "org1", sessionId: "s1" };
const ACTOR = { principalType: "HumanUser", principalId: "u1" } as never;
const OWNER = { kind: "extension", packageName: "@acme/mail-agent", version: "1.2.0", name: "mail_send" };
const OUTWARD = { subject: null };
const ARGS = { to: "a@example.com", body: "hi" };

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
    expect(insert.text).toContain("call_kind");
    const v = insert.values;
    expect(v[1]).toBe("@acme/mail-agent");
    expect(v[2]).toBe("tool:1.2.0");
    expect(v[3]).toBe("tool:extension");
    expect(v[4]).toBe("mail_send");
    expect(JSON.parse(v[5] as string)).toEqual(ARGS);
    expect(v[6]).toBe(computeArgsDigest(ARGS).hash);
    expect(v[9]).toBe(computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }));
    expect(v[10]).toBe(computeOutwardTargetFingerprint(OWNER));
    expect(v[11]).toBe("outward");
    expect(v[12]).toBe("chat");
    expect(v[20]).toBe("tool");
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
    const reader = (row: Record<string, unknown>) =>
      (async (text: string) => (text.trimStart().startsWith("SELECT") ? [row] : [])) as unknown as PendingCallStoreQuery;
    expect((await readPendingCall("cipc_1", { query: reader({ ...base, call_kind: "tool" }), audit: vi.fn() }))?.callKind)
      .toBe("tool");
    expect((await readPendingCall("cipc_1", { query: reader(base), audit: vi.fn() }))?.callKind)
      .toBe("connector_instance");
  });
});

// A load with no verified install: the row of a held chat call keeps the mark
// of the registry entry it was held against, so nothing can be thrown away.
describe("the mark of an unverified load's registry entry", () => {
  /** The mark one park writes into its row. */
  async function parkedMark(owner: Record<string, unknown>): Promise<unknown> {
    let written: readonly unknown[] = [];
    const query = (async (text: string, values?: readonly unknown[]) => {
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (!text.trimStart().startsWith("INSERT")) return [];
      expect(text).toContain("registration_mark");
      written = values ?? [];
      return [{ id: values?.[0], expires_at: "2026-12-18T12:15:00.000Z" }];
    }) as unknown as PendingCallStoreQuery;
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: ARGS, owner: owner as never, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked.outcome).toBe("parked");
    return written.at(-1);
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
      const kind = /call_kind = '(\w+)'/.exec(where)?.[1];
      const differs = /\(([\w, ]+)\)\s+IS DISTINCT FROM\s+\(([^)]+)\)/.exec(where);
      const columns = differs?.[1].split(",").map((column) => column.trim()) ?? [];
      const others = differs?.[2].split(",").map((param) => values[Number(/\$(\d+)/.exec(param)![1]) - 1]) ?? [];
      return rows.filter((row) =>
        row.status === "pending" &&
        !where.includes("expires_at <= now()") &&
        (kind === undefined || row.call_kind === kind) &&
        equals.every(([, column, n]) => row[column] === values[Number(n) - 1]) &&
        (!differs || columns.some((column, i) => row[column] !== others[i])));
    };
    const query = (async (text: string, values: readonly unknown[] = []) => {
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.trimStart().startsWith("INSERT")) {
        const columns = text.slice(text.indexOf("(") + 1, text.indexOf(")")).split(",").map((column) => column.trim());
        const row: Record<string, unknown> = Object.fromEntries(columns.slice(0, 19).map((column, i) => [column, values[i]]));
        rows.push({ ...row, status: "pending", call_kind: values[20], registration_mark: values[21] });
        return [{ id: values[0], expires_at: "2026-12-18T12:15:00.000Z" }];
      }
      if (text.trimStart().startsWith("UPDATE")) {
        const hit = matching(text, values);
        for (const row of hit) row.status = "expired";
        return hit.map((row) => ({ id: row.id, connector_key: row.connector_key, instance_id: row.instance_id, status: "expired", failure_code: null }));
      }
      if (text.trimStart().startsWith("SELECT id, expires_at")) {
        return matching(text, values).map((row) => ({ id: row.id, expires_at: "2026-12-18T12:15:00.000Z" }));
      }
      return [];
    }) as unknown as PendingCallStoreQuery;
    const park = async (call: { owner?: Record<string, unknown>; args?: Record<string, unknown>; userId?: string; toolName?: string } = {}) => {
      const parked = await parkPendingToolCall(
        { toolName: call.toolName ?? "mail_send", args: call.args ?? ARGS, owner: { ...OWNER, registration: entry, ...call.owner } as never,
          declaredOutward: OUTWARD, surface: "chat", userId: call.userId ?? "u1", orgId: "org1" },
        transaction ? { query, transaction, audit: vi.fn() } : { query, audit: vi.fn() },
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
    return { rows, park, statusOf, concurrent };
  }

  it.each([
    ["a newer version", { version: "9.0.0" }],
    ["another kind of owner", { kind: "extension-versioned" }],
    ["another package", { packageName: "@acme/other" }],
  ])("expires the card of the same call once it is made against %s", async (_label, owner) => {
    const { park, statusOf } = cardTable();
    const old = await park();
    const renewed = await park({ owner });
    expect(renewed).toMatchObject({ reused: false });
    expect(statusOf(old.id)).toBe("expired");
    expect(statusOf(renewed.id)).toBe("pending");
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
    expect(await park()).toMatchObject({ id: old.id, reused: true });
    await park({ owner: { version: "9.0.0" } });
    expect(statusOf("cipc_instance")).toBe("pending");
    for (const other of others) expect(statusOf(other.id)).toBe("pending");
    expect(statusOf(old.id)).toBe("expired");
  });

  it("does not reuse a pending row that another registration made", async () => {
    // One dedup key's rows, answered as the database answers the park's statements.
    const rows: Array<{ id: unknown; made: unknown[]; status: string }> = [];
    const query = (async (text: string, values: readonly unknown[] = []) => {
      const live = rows.filter((r) => r.status === "pending");
      if (text.includes("count(*)")) return [{ n: live.length }];
      if (text.includes("IS DISTINCT FROM")) {
        const stale = live.filter((r) => r.made.some((value, i) => value !== values[8 + i]));
        for (const r of stale) r.status = "expired";
        return stale.map((r) => ({ id: r.id, connector_key: "k", instance_id: "i", status: "expired", failure_code: null }));
      }
      if (text.trimStart().startsWith("SELECT id, expires_at")) {
        return live.map((r) => ({ id: r.id, expires_at: "2026-12-18T12:15:00.000Z" }));
      }
      if (!text.trimStart().startsWith("INSERT")) return [];
      rows.push({ id: values[0], made: [values[9], values[10], values[21]], status: "pending" });
      return [{ id: values[0], expires_at: "2026-12-18T12:15:00.000Z" }];
    }) as unknown as PendingCallStoreQuery;
    const park = async (owner: Record<string, unknown>) => {
      const parked = await parkPendingToolCall(
        { toolName: "mail_send", args: ARGS, owner: owner as never, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
        { query, audit: vi.fn() },
      );
      if (parked.outcome !== "parked") throw new Error(parked.outcome);
      return parked;
    };

    const entry = {};
    const first = await park({ ...OWNER, registration: entry });
    expect(await park({ ...OWNER, registration: entry })).toMatchObject({ id: first.id, reused: true });
    // A replaced handler, or the same entry after a restart: a new record.
    const replaced = await park({ ...OWNER, registration: {} });
    expect(replaced).toMatchObject({ reused: false });
    expect(replaced.id).not.toBe(first.id);
    // Another install of the same version: a new record.
    const installed = await park({ ...OWNER, installId: "i1", digest: "d1", registration: {} });
    expect(installed).toMatchObject({ reused: false });
    expect(await park({ ...OWNER, installId: "i2", digest: "d1", registration: {} })).toMatchObject({ reused: false });
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(1);
  });

  it("is none for a verified install and for an owner without a registry entry", async () => {
    expect(await parkedMark(OWNER)).toBeNull();
    expect(await parkedMark({ ...OWNER, installId: "i1", digest: "d1", registration: {} })).toBeNull();
  });
});

describe("the single-use release", () => {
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
      expect(takeOutwardHoldRelease("mail_send", { to: "b@example.com", body: "hi" }, REGISTRATION)).toEqual({ kind: "none" });
      expect(takeOutwardHoldRelease("other_tool", ARGS, REGISTRATION)).toEqual({ kind: "none" });
      expect(takeOutwardHoldRelease("mail_send", { body: "hi", to: "a@example.com" }, REGISTRATION))
        .toEqual({ kind: "released", pendingCallId: "cipc_1" });
      expect(takeOutwardHoldRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
    });
  });

  it("releases nothing outside its scope", () => {
    expect(takeOutwardHoldRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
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
      expect(takeOutwardHoldRelease("mail_send", ARGS, registration)).toEqual({ kind: "registration_changed", pendingCallId: "cipc_1" });
      expect(takeOutwardHoldRelease("mail_send", ARGS, REGISTRATION)).toEqual({ kind: "none" });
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
      expect(takeOutwardHoldRelease("mail_send", args, { ...REGISTRATION, declaredOutward: null }))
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
      const result = takeOutwardHoldRelease(input.toolName, input.args, { owner: OWNER, declaredOutward: OUTWARD });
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
      mark = values!.at(-1) as string;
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

  // The tool may have acted before it threw: nothing says it did not run.
  it("records an unknown outcome when keeping the outcome of a call that ran fails", async () => {
    const { deps, invokeTool } = makeDeps();
    vi.mocked(deps.recordOutcome!).mockRejectedValueOnce(new Error("database down"));
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(deps.recordOutcome).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.recordOutcome!).mock.calls[1]![1]).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
  });

  it("records an unknown outcome when the tool throws", async () => {
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => { throw new Error("smtp down"); }) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
  });

  // Every way a confirmed call can end without having done what was confirmed.
  it.each([
    ["a returned refusal", { code: "review_blocked", error: "Two problems: a; b." }, "review_blocked", "Two problems: a; b."],
    ["a returned refusal without a code", { error: "not the author" }, "tool_refused", "not the author"],
    ["a refusal object", { error: { code: "LIMIT", message: "too many" } }, "LIMIT", "too many"],
    ["an Error object", { error: new Error("no quota") }, "tool_refused", "no quota"],
    ["ok: false", { ok: false, code: "TURN_FAILED", message: "no turn" }, "TURN_FAILED", "no turn"],
    ["success: false", { success: false, message: "not installed" }, "tool_refused", "not installed"],
    ["a refusal inside a whole tool result", { content: [], structuredContent: { code: "x_y", error: "no" } }, "x_y", "no"],
    ["a code that is no code", { code: "two words", error: "no" }, "tool_refused", "no"],
    ["a code that has a meaning of its own here", { code: "execution_interrupted", error: "no" }, "tool_refused", "no"],
    ["the code of work that was saved", { code: "saved_not_published", error: "no" }, "tool_refused", "no"],
    ["a failure with no words", { success: false, apiKey: "k-1" }, "tool_refused", NO_WORDS_TEXT],
    ["words that are data with no words", { success: false, message: '{"apiKey":"k-1"}' }, "tool_refused", '{"apiKey [redacted]'],
  ])("records %s as failed and keeps the tool's own words", async (_label, answer, failureCode, refusal) => {
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => answer) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode });
    expect(deps.recordOutcome).toHaveBeenCalledTimes(1);
    expect(deps.recordOutcome).toHaveBeenCalledWith(
      "cipc_t1", expect.objectContaining({ status: "failed", failureCode, resultSummary: expect.objectContaining({ ok: false, refusal }) }), undefined,
    );
    const audits = JSON.stringify(vi.mocked(deps.audit!).mock.calls);
    expect(audits).toContain("pending_call_execution_failed");
    expect(audits).not.toContain("pending_call_executed");
    expect(audits).not.toContain(refusal);
  });

  // The work was saved, so the call ran: the card says it did, and the record says what did not follow.
  it("records work that was saved and not published as executed, with a code that says so", async () => {
    const answer = { content: [], structuredContent: { request: { id: "acr_1" }, buildError: { code: "proposal_build_failed", error: "no license" } } };
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => answer) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "executed", failureCode: "saved_not_published" });
    expect(deps.recordOutcome).toHaveBeenCalledTimes(1);
    expect(deps.recordOutcome).toHaveBeenCalledWith(
      "cipc_t1",
      expect.objectContaining({ status: "executed", failureCode: "saved_not_published", resultSummary: expect.objectContaining({ ok: false, refusal: "no license" }) }),
      undefined,
    );
  });

  // From a secret-ish name on everything goes, quoted or not: a value of several words leaves none behind.
  it.each([
    ["Rejected: api_key=k-1", "Rejected: api_key [redacted]"],
    ["The Authorization: Bearer k-1 was refused", "The Authorization [redacted]"],
    ['Login failed. password: "correct horse battery staple"', "Login failed. password [redacted]"],
    ["token = first, second; third", "token [redacted]"],
    ["The secret is\nk-1 k-2", "The secret [redacted]"],
    ["Incorrect API key provided: sk-live-abc123. Check it.", "Incorrect API key [redacted]"],
    ["The access key is k-1", "The access key [redacted]"],
    ["A private\u2011key k-1 was rejected", "A private\u2011key [redacted]"],
    ["Bearer k-1 was refused", "Bearer [redacted]"],
  ])("masks the words of a failure to their end: %s", (message, refusal) => {
    expect(readToolAnswer({ success: false, message }).resultSummary).toStrictEqual({ ok: false, refusal });
  });

  it.each([
    ["a failure", { success: false, message: "not installed", apiKey: "k-1", content: [{ type: "text", text: "password: k-2" }] }, "not installed"],
    ["work that was not published", { id: "acr_1", apiKey: "k-1", buildError: { error: "no license" } }, "no license"],
  ])("keeps no preview of the answer of %s", (_label, answer, refusal) => {
    expect(readToolAnswer(answer).resultSummary).toStrictEqual({ ok: false, refusal });
  });

  it.each([
    ["an error object with nothing in it", { error: {}, id: "x" }],
    ["an error list with nothing in it", { structuredContent: { error: [] } }],
  ])("reads %s as no failure", (_label, answer) => {
    expect(readAnswerFailure(answer)).toBeNull();
  });

  it.each([
    ["words only", "mailbox closed", "tool_refused", "mailbox closed"],
    ["a coded answer", { code: "quota", message: "limit reached" }, "quota", "limit reached"],
    ["a refusal that is only text", new Error('{"code":"invalid_input","reason":"Choose a recipient"}'), "invalid_input", "Choose a recipient"],
    ["text that is no object", new Error("mailbox is full"), "tool_refused", "mailbox is full"],
    ["the code of work that was saved", { code: "saved_not_published", message: "nothing was saved" }, "tool_refused", "nothing was saved"],
  ])("records an answer marked isError as failed on the default road: %s", async (_label, answer, failureCode, refusal) => {
    seams.plan = { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
    seams.errorAnswer = answer;
    try {
      const { deps } = makeDeps({ hostPrimitives });
      delete deps.readToolIdentity;
      delete deps.invokeTool;
      expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode });
      const recorded = vi.mocked(deps.recordOutcome!).mock.calls[0]![1];
      expect((recorded.resultSummary as { refusal?: string }).refusal).toBe(refusal);
    } finally {
      seams.errorAnswer = undefined;
    }
  });

  it("keeps the words of a thrown error in the server log and out of the record", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = new Error("connect refused at db.internal:5432");
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => { throw thrown; }) });
    await decide("confirm", deps);
    expect(deps.recordOutcome).toHaveBeenCalledWith(
      "cipc_t1",
      expect.objectContaining({ failureCode: "execution_interrupted", resultSummary: { ok: false, refusal: "The tool stopped with an error and gave no answer." } }),
      undefined,
    );
    expect(JSON.stringify(vi.mocked(deps.recordOutcome!).mock.calls)).not.toContain("db.internal");
    expect(log).toHaveBeenCalledWith(expect.any(String), "cipc_t1", thrown);
    log.mockRestore();
  });

  it("records a refusal that arrives after the deadline as that refusal", async () => {
    let finish: (value: unknown) => void = () => {};
    const { deps } = makeDeps({ executeTimeoutMs: 5, invokeTool: vi.fn(() => new Promise((resolve) => { finish = resolve; })) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
    finish({ code: "review_blocked", error: "b" });
    await vi.waitFor(() => expect(deps.recordOutcome).toHaveBeenCalledTimes(2));
    expect(vi.mocked(deps.recordOutcome!).mock.calls[1]![1]).toMatchObject({ status: "failed", failureCode: "review_blocked" });
  });

  it("reads an answer that reports no failure, an empty one included, as executed", () => {
    for (const answer of [null, undefined, "", "done", {}, { content: [] }, { error: null, ok: true }, { error: {} }, { error: [] }, { buildError: {} }, { code: "sent" }, [{ error: "row" }]]) {
      expect(readToolAnswer(answer)).toMatchObject({ status: "executed", resultSummary: { ok: true } });
    }
  });

  it("bounds the refusal text and keeps it on one line", () => {
    const { resultSummary } = readToolAnswer({ error: `a\n\u2028b ${"é".repeat(5000)}` });
    const refusal = (resultSummary as { refusal: string }).refusal;
    expect(refusal.startsWith("a b é")).toBe(true);
    expect(refusal).not.toContain("\uFFFD");
    expect(refusal.endsWith("…")).toBe(true);
    expect(Buffer.byteLength(refusal)).toBeLessThanOrEqual(REFUSAL_TEXT_MAX_BYTES);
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
  it("marks a tool of the host with the process, so a later process refuses its card", async () => {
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

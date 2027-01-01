import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6324 — how the end of a confirmed tool call is told: "not executed" until the line that starts the tool's
// handler, "outcome unknown" from there on. Real here: the executor, the in-process primitive call, the pinned
// dispatch and the extension registry. Stood in: the host's primitive map, the boundary's and the chat admission's
// answers, the role store, the pending row and the audit log. An extension's tool has two functions: the one the map captured and the
// one its registration carries, so that a case sees which one ran.

const hoisted = vi.hoisted(() => ({
  ran: [] as string[],
  refused: false,
  // Awaited by the boundary before it answers.
  boundary: Promise.resolve() as Promise<unknown>,
  input: undefined as unknown,
  end: (async () => ({ structuredContent: { ok: true } })) as () => Promise<unknown>,
  tools: new Map<string, unknown>(),
  // The pending row the store reads for a case that goes through the chat's surface.
  row: null as null | Record<string, unknown>,
}));

vi.mock("@/lib/mcp-server", () => ({ buildHostSelfPrimitiveHandlers: async () => new Map(hoisted.tools) }));
vi.mock("@cinatra-ai/mcp-server", async () => ({
  mcpRequestContextStorage: (await import("@cinatra-ai/mcp-server/request-context")).mcpRequestContextStorage,
}));
vi.mock("@/lib/authz/mcp-boundary", () => ({
  enforceMcpBoundary: async () => {
    await hoisted.boundary;
    return hoisted.refused ? { allowed: false, shouldBlock: true, reason: "not_admitted" } : { allowed: true };
  },
}));
vi.mock("@cinatra-ai/mcp-server/delegated-chat-admission", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluateDelegatedChatAdmission: () => ({ allowed: true }),
}));
vi.mock("@/lib/delegated-chat-admission-store", () => ({ loadDelegatedChatAdmissionSnapshot: async () => ({}) }));
vi.mock("@/lib/connector-instance-pending-call-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPendingCall: async () => hoisted.row,
  consumePendingCall: async () => hoisted.row,
  recordOutcome: async (_id: string, end: object) => ({ record: { ...hoisted.row, ...end }, lateUpgrade: false }),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logAuditEvent: async () => {},
}));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));

import { bumpActivationGeneration } from "@/lib/extension-activation-generation";
import { callHostPrimitive, readCallerBoundToolPlan, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import * as registry from "@/lib/extension-mcp-registry";
import { _resetExtensionMcpForTests, listExtensionMcpTools, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";
import {
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  type ConnectorInstancePendingCallRecord,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";
import { decidePendingToolCallFor } from "@/lib/chat/pending-tool-call-surface";
import { issuePendingCallDecisionToken } from "@/lib/connector-instance-pending-call-decision-token";

const OWN = "records_publish";
const HOST = "host_publish";

function register(name: string, target: Record<string, unknown>, captured: () => Promise<unknown>) {
  hoisted.tools.set(name, {
    handler: captured,
    inputSchema: {},
    planned: {
      name, registeredName: name, order: 0, declaredClass: undefined, declarationMalformed: false,
      declaredOutward: { subject: null }, outwardStatement: "acts-outward", ownerPackage: target.packageName,
      resolvedVersion: "1.0.0", capabilityKey: null, dispatchTarget: { version: "1.0.0", name, ...target },
      identityFailure: null, reserved: false,
    },
  });
}

const SESSION = { userId: "u1", orgId: "org1", sessionId: "s1" };
const ACTOR = { principalType: "HumanUser", principalId: "u1", platformRole: "member" } as never;

function pendingRow(name: string, surface: "session" | "chat") {
  const owner = (hoisted.tools.get(name) as { planned: { dispatchTarget: Record<string, string> } }).planned.dispatchTarget;
  const { kind, packageName, version } = owner as { kind: "host"; packageName: string; version: string };
  return {
    id: "cipc_o1", callKind: "tool", connectorKey: packageName, instanceId: `tool:${version}`, serverId: `tool:${kind}`,
    toolName: name, args: { id: "r1" }, argsPreview: "{…}",
    toolFingerprint: computeOutwardToolFingerprint({ name, declaredOutward: { subject: null } }),
    targetFingerprint: computeOutwardTargetFingerprint({ kind, packageName, version, name }), surface, userId: "u1",
    orgId: "org1", context: null, status: "pending", failureCode: null,
  } as unknown as ConnectorInstancePendingCallRecord;
}

async function confirm(
  name: string,
  surface: "session" | "chat" = "session",
  over: Partial<PendingCallExecutorDeps> = {},
) {
  const row = pendingRow(name, surface);
  return decidePendingCall(
    {
      pendingCallId: row.id, action: "confirm", token: "t",
      session: SESSION,
      actor: ACTOR,
    },
    {
      verifyToken: (() => ({ pendingCallId: row.id, userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
      readPendingCall: async () => row,
      consumePendingCall: async () => row,
      recordOutcome: async (_id, end) => ({ record: { ...row, ...end } as never, lateUpgrade: false }),
      audit: async () => {},
      hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan },
      ...over,
    },
  );
}

const marked = (words: string[]) => async () => ({ isError: true, content: words.map((text) => ({ type: "text", text })) });
const throws = async () => {
  throw new Error("the site is down");
};

/** A record of ends that notes each failure code. */
function noted() {
  const written: unknown[] = [];
  const recordOutcome = vi.fn<NonNullable<PendingCallExecutorDeps["recordOutcome"]>>(async (_id, end) => {
    written.push(end.failureCode);
    return { record: { status: end.status, failureCode: end.failureCode ?? null } as never, lateUpgrade: false };
  });
  return { written, recordOutcome };
}

/** Installs `version` of the extension; `label` is what its registration's handler notes when it runs. */
function installRecords(version: string, label: string) {
  registerExtensionMcpTool(
    "@acme/records",
    {
      name: OWN, outward: {},
      handler: async (input: unknown) => {
        hoisted.ran.push(label);
        hoisted.input = input;
        return hoisted.end();
      },
    } as never,
    { resolvedVersion: version },
  );
  register(
    OWN,
    { kind: "extension-default", packageName: "@acme/records", version, registration: listExtensionMcpTools()[0] },
    async () => {
      hoisted.ran.push("captured");
      return { structuredContent: { ok: true } };
    },
  );
}

beforeEach(() => {
  hoisted.ran.length = 0;
  hoisted.refused = false;
  hoisted.boundary = Promise.resolve();
  hoisted.input = undefined;
  hoisted.end = async () => ({ structuredContent: { ok: true } });
  hoisted.tools.clear();
  _resetExtensionMcpForTests();
  __resetHostSelfPrimitiveHandlers();
  installRecords("1.0.0", "registration");
  register(HOST, { kind: "host", packageName: "@cinatra-ai/host" }, async () => {
    hoisted.ran.push("host");
    return hoisted.end();
  });
});
afterAll(() => {
  __resetHostSelfPrimitiveHandlers();
  _resetExtensionMcpForTests();
});

describe.each(["session", "chat"] as const)("a confirmed %s call of an extension's tool (cinatra#6324)", (surface) => {
  it("runs the registration's handler, not the captured one", async () => {
    expect(await confirm(OWN, surface)).toMatchObject({ status: "executed" });
    expect(hoisted.ran).toEqual(["registration"]);
    expect(hoisted.input).toEqual({ id: "r1" });
  });

  it.each([
    ["throws", throws],
    ["marks its answer with words", marked(["the site refused"])],
    ["marks its answer without words", marked([])],
  ])("is told as outcome unknown when the handler %s", async (_label, end) => {
    hoisted.end = end;
    expect(await confirm(OWN, surface)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
    expect(hoisted.ran).toEqual(["registration"]);
  });

  it("is told as not executed, with neither function run, when the registration is gone at the dispatch", async () => {
    const goneAfterTheRead = (async (name: string) => {
      const plan = await readCallerBoundToolPlan(name);
      _resetExtensionMcpForTests();
      return plan;
    }) as typeof readCallerBoundToolPlan;
    const end = await confirm(OWN, surface, {
      hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan: goneAfterTheRead },
    });
    expect(end).toMatchObject({ status: "failed", failureCode: "error" });
    expect(hoisted.ran).toEqual([]);
  });

  it.each([["the next version", "2.0.0"], ["a replacement at the same version", "1.0.0"]])(
    "is told as not executed, with neither function run, when %s takes over between the check and the call",
    async (_label, version) => {
      const updatedAfterTheRead = (async (name: string) => {
        const plan = await readCallerBoundToolPlan(name);
        _resetExtensionMcpForTests();
        installRecords(version, "replacement");
        bumpActivationGeneration("hot-update", "@acme/records");
        return plan;
      }) as typeof readCallerBoundToolPlan;
      const end = await confirm(OWN, surface, {
        hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan: updatedAfterTheRead },
      });
      expect(end).toMatchObject({ status: "failed", failureCode: "error" });
      expect(hoisted.ran).toEqual([]);
    },
  );
});

it("runs a confirmed call through the chat's surface, which hands the executor its door (cinatra#6324)", async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "made-up-secret");
  const row = pendingRow(OWN, "chat");
  hoisted.row = row as unknown as Record<string, unknown>;
  const token = issuePendingCallDecisionToken({ pendingCallId: row.id, ...SESSION, act: "confirm" });
  const end = await decidePendingToolCallFor({
    pendingCallId: row.id, action: "confirm", token, principal: SESSION, actor: ACTOR,
  });
  vi.unstubAllEnvs();
  expect(end).toMatchObject({ status: "executed" });
  expect(hoisted.ran).toEqual(["registration"]);
});

it.each(["session", "chat"] as const)(
  "tells a confirmed %s call as not executed when its registration is torn down at the last read (cinatra#6324)",
  async (surface) => {
    const installed = [...listExtensionMcpTools()];
    let reads = 0;
    // Listed when the dispatch is chosen, gone when the handler would start.
    const listed = vi.spyOn(registry, "listExtensionMcpTools").mockImplementation(() => (reads++ === 0 ? installed : []));
    const end = await confirm(OWN, surface);
    listed.mockRestore();
    expect(end).toMatchObject({ status: "failed", failureCode: "error" });
    expect(hoisted.ran).toEqual([]);
  },
);

it.each(["session", "chat"] as const)(
  "runs nothing when a %s call's registration is replaced while its serving version is read (cinatra#6324)",
  async (surface) => {
    const read = registry.listExtensionMcpTools;
    const installed = [...read()];
    let reads = 0;
    const listed = vi.spyOn(registry, "listExtensionMcpTools").mockImplementation(() => {
      if (reads++ > 0) return read();
      queueMicrotask(() => {
        _resetExtensionMcpForTests();
        installRecords("1.0.0", "replacement");
      });
      return installed;
    });
    const end = await confirm(OWN, surface);
    listed.mockRestore();
    expect(end).toMatchObject({ status: "failed", failureCode: "error" });
    expect(hoisted.ran).toEqual([]);
  },
);

describe.each(["session", "chat"] as const)("a confirmed %s call of a tool of the host (cinatra#6324)", (surface) => {
  it("runs the registration that was checked", async () => {
    expect(await confirm(HOST, surface)).toMatchObject({ status: "executed" });
    expect(hoisted.ran).toEqual(["host"]);
  });

  it("is told as not executed, with no function run, when the tool is registered anew between the check and the call", async () => {
    const registeredAnew = (async (name: string) => {
      const plan = await readCallerBoundToolPlan(name);
      // The same owner, name and version with another function, as after the next registration pass.
      register(HOST, { kind: "host", packageName: "@cinatra-ai/host" }, async () => {
        hoisted.ran.push("replacement");
        return { structuredContent: { ok: true } };
      });
      bumpActivationGeneration("hot-update", "@acme/records");
      return plan;
    }) as typeof readCallerBoundToolPlan;
    const end = await confirm(HOST, surface, {
      hostPrimitives: { callHostPrimitive, readCallerBoundToolPlan: registeredAnew },
    });
    expect(end).toMatchObject({ status: "failed", failureCode: "error" });
    expect(hoisted.ran).toEqual([]);
  });
});

it("leaves a call that nobody confirmed on the captured function (cinatra#6324)", async () => {
  await expect(callHostPrimitive(OWN, {})).resolves.toEqual({ ok: true });
  expect(hoisted.ran).toEqual(["captured"]);
});

// The host takes a copy of the result of a tool that states records (cinatra#4859): the mark stays on it.
// red-first-pin: a tool that states records and marks its answer on a prototype
it("is told as outcome unknown for a tool that states records and marks its answer on a prototype", async () => {
  class Refusal {
    get isError() { return true; }
    get content() { return []; }
  }
  _resetExtensionMcpForTests();
  const records = { typeId: "@acme/records:sent", resultField: "record" };
  const version = "1.0.0";
  registerExtensionMcpTool("@acme/records", { name: OWN, outward: {}, records, handler: () => hoisted.end() } as never, { resolvedVersion: version });
  const registration = listExtensionMcpTools()[0];
  register(OWN, { kind: "extension-default", packageName: "@acme/records", version, registration }, async () => ({}));
  hoisted.end = async () => new Refusal() as never;
  expect(await confirm(OWN)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
});

describe("a confirmed call of a tool of the host (cinatra#6324)", () => {
  it("is told as not executed when the boundary refuses it", async () => {
    hoisted.refused = true;
    expect(await confirm(HOST)).toMatchObject({ status: "failed", failureCode: "error" });
    expect(hoisted.ran).toEqual([]);
  });

  it("is told as outcome unknown when the tool throws", async () => {
    hoisted.end = throws;
    expect(await confirm(HOST)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
    expect(hoisted.ran).toEqual(["host"]);
  });

  it("is told as outcome unknown when its answer with data is marked; a direct call still gets the data", async () => {
    hoisted.end = async () => ({ structuredContent: { state: "half done" }, isError: true });
    expect(await confirm(HOST)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
    await expect(callHostPrimitive(HOST, {})).resolves.toEqual({ state: "half done" });
  });

  it("is told as outcome unknown when its end cannot be written", async () => {
    const written: unknown[] = [];
    const recordOutcome = vi.fn<NonNullable<PendingCallExecutorDeps["recordOutcome"]>>(async (_id, end) => {
      written.push(end);
      return { record: { status: end.status, failureCode: end.failureCode ?? null } as never, lateUpgrade: false };
    });
    recordOutcome.mockRejectedValueOnce(new Error("database down"));
    expect(await confirm(HOST, "session", { recordOutcome })).toMatchObject({ failureCode: "outcome_unknown" });
    expect(written).toEqual([expect.objectContaining({ status: "failed", failureCode: "outcome_unknown" })]);
  });

  it("is told as not executed when the boundary refuses it after the time limit", async () => {
    let answer: () => void = () => {};
    hoisted.boundary = new Promise<void>((resolve) => { answer = resolve; });
    hoisted.refused = true;
    const { written, recordOutcome } = noted();
    expect(await confirm(HOST, "session", { recordOutcome, executeTimeoutMs: 200 })).toMatchObject({
      failureCode: "execution_interrupted",
    });
    answer();
    await vi.waitFor(() => expect(written).toEqual(["execution_interrupted", "error"]));
    expect(hoisted.ran).toEqual([]);
  });

  it("is told as outcome unknown when the time limit passes and that cannot be written", async () => {
    let answer: () => void = () => {};
    hoisted.boundary = new Promise<void>((resolve) => { answer = resolve; });
    const { written, recordOutcome } = noted();
    recordOutcome.mockRejectedValueOnce(new Error("database down"));
    expect(await confirm(HOST, "session", { recordOutcome, executeTimeoutMs: 200 })).toMatchObject({
      failureCode: "outcome_unknown",
    });
    expect(written).toEqual(["outcome_unknown"]);
    answer();
    await vi.waitFor(() => expect(hoisted.ran).toEqual(["host"]));
  });

  it("is told as outcome unknown when the tool throws at once, with no promise", async () => {
    register("host_at_once", { kind: "host", packageName: "@cinatra-ai/host" }, (() => {
      hoisted.ran.push("at once");
      throw new Error("the site is down");
    }) as never);
    expect(await confirm("host_at_once")).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
    expect(hoisted.ran).toEqual(["at once"]);
  });

  it("is told as executed when only its data says error", async () => {
    hoisted.end = async () => ({ structuredContent: { isError: true } });
    expect(await confirm(HOST)).toMatchObject({ status: "executed" });
  });

  it("is told as outcome unknown when the tool throws after the time limit", async () => {
    let fail: (error: Error) => void = () => {};
    hoisted.end = () => new Promise((_resolve, reject) => { fail = reject; });
    const written: unknown[] = [];
    const recordOutcome: PendingCallExecutorDeps["recordOutcome"] = async (_id, end) => {
      written.push(end.failureCode);
      return { record: { status: end.status, failureCode: end.failureCode ?? null } as never, lateUpgrade: false };
    };
    expect(await confirm(HOST, "session", { recordOutcome, executeTimeoutMs: 200 })).toMatchObject({
      failureCode: "execution_interrupted",
    });
    expect(hoisted.ran).toEqual(["host"]);
    fail(new Error("the site is down"));
    await vi.waitFor(() => expect(written).toEqual(["execution_interrupted", "outcome_unknown"]));
  });
});

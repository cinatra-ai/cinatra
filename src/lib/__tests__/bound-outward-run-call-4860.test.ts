/**
 * A tool whose host fills its arguments from the released decision (cinatra#4860).
 *
 * A tool that declares `outward.bind` beside `outward.subject` takes from the
 * model only the item and its revision. Before the boundary, in the run call's
 * preparation (where its arguments are frozen), the host refuses any other
 * argument, reads the decision the frame names, takes the drawn row values
 * and optional reference, reads the pinned revision's text, and hands the
 * tool exactly those arguments. A tool without `bind` is prepared as before.
 *
 * These cases drive the real `createMcpRuntimeServer` choke point, the real
 * capability plan, the real argument preparation and the real
 * `enforceMcpBoundary`. The run store is a test double: its bound-value read
 * answers what the real read returns (the read itself, its decision checks and
 * its row rules are pinned through the real function in packages/agents), and
 * its consumption double keeps one decision for the made-up tool. The pinned
 * revision's text read is a double too. The audit writer, the classification
 * reader and the extension-registry reader are spies, restored after each case.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auditModule from "@/lib/authz/audit";
import * as augmentModule from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import { prepareDeclaredRunToolArguments, runActionRefusalClassCode } from "@/lib/extension-host-context";
import { readDeclaredOutward } from "../../../packages/mcp-server/src/capability-plan";
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "../../../packages/mcp-server/src/request-context";

const store = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return { RunStepToolPolicyRefusal, consume: vi.fn(), readBound: vi.fn(), used: new Set<string>() };
});
vi.mock("@cinatra-ai/agents/store", () => ({
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "declared" }),
  RunStepToolPolicyRefusal: store.RunStepToolPolicyRefusal,
  consumeRunActionDecision: (...args: unknown[]) => store.consume(...args),
  readBoundRunActionValues: (...args: unknown[]) => store.readBound(...args),
}));
const texts = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({
  readArtifactRepresentationText: (...args: unknown[]) => texts.read(...args),
}));

const BOUND = "example_bound_send";
const UNBOUND = "example_subject_send";
const CONNECTOR_TOOL = "example_connector_send";
const REASON = "outward_effect_requires_recorded_decision";
const FIXTURE_CLASSIFICATION = { resourceType: "agent_run", action: "execute", status: "enforced" } as const;
const SUBJECT = { artifactId: "itemId", representationRevisionId: "revisionId" };
const BIND = {
  fromRow: { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" } },
  revisionText: "content",
};
const ITEM = { itemId: "item-2", revisionId: "rev-2" };
const SOURCE = {
  contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
};
const AUTHORITY = { orgId: "org-1", lease: "run-lease" };
const runFrame = (over: Partial<Record<string, unknown>> = {}): McpRequestContext =>
  ({
    orgId: "org-1", userId: "user-1", runId: "run-1", verifiedStepId: "step-1", verifiedExecutedSource: SOURCE,
    orgWriteAuthority: AUTHORITY, verifiedPublishDecisionId: "decision-1", ...over,
  }) as McpRequestContext;

type ToolResult = { content?: Array<{ type?: string; text?: string }>; isError?: boolean };

/** One runtime server with the made-up bound tool and the made-up subject-only tool (host built-ins). The server is
 *  loaded here, inside the case, so the preparation cases of this file run where its SDK is not installed. */
async function buildServer(options: { failBound?: true; connectorStops?: boolean; versioned?: boolean; hostCallsConnector?: true } = {}) {
  const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
  const received: Array<{ name: string; args: unknown }> = [];
  // A connector's own tool, planned and dispatched as the host's replay does it.
  const { recordLoadedExtensionIdentity } = await import("@/lib/extension-capabilities-registry");
  const { dispatchPlannedExtensionMcpTool } = await import("@/lib/extension-edge-bound-serving");
  const [packageName, version] = ["@example-org/mail-connector", "1.0.0"];
  extensionRegistryModule.registerExtensionMcpTool(packageName, { name: CONNECTOR_TOOL, outward: { subject: SUBJECT },
    handler: async (args: unknown) => {
      received.push({ name: CONNECTOR_TOOL, args });
      return { content: [{ type: "text", text: "sent" }] };
    } } as unknown as Parameters<typeof extensionRegistryModule.registerExtensionMcpTool>[1], { resolvedVersion: version,
    loadedIdentity: recordLoadedExtensionIdentity({ packageName, version, installId: "install-1", digest: "sha256:abc" }) });
  extensionRegistryModule.markEffectiveExtensionMcpTools([{ name: CONNECTOR_TOOL, packageName }]);
  const connectorTool = extensionRegistryModule.listExtensionMcpTools().find((tool) => tool.name === CONNECTOR_TOOL)!;
  const dispatchConnector = (args: unknown) => dispatchPlannedExtensionMcpTool(
    options.versioned ? { expected: "versioned", packageName, name: CONNECTOR_TOOL, version } : { expected: "default", tool: connectorTool }, args,
    options.connectorStops ? { getDependentInstallId: () => "install-2", readInstalledExtensionById: async () => { throw new Error("connection lost"); } } : {});
  const runtime = await createMcpRuntimeServer({
    name: "bound-outward-test",
    version: "0.0.0",
    registerCapabilities: (toolServer) => {
      const register = toolServer.registerTool as unknown as (n: string, c: unknown, h: (...a: unknown[]) => unknown) => unknown;
      for (const [name, outward] of [[BOUND, { subject: SUBJECT, bind: BIND }], [UNBOUND, { subject: SUBJECT }]] as const) {
        register(name, { title: name, description: name, outward }, async (args: unknown) => {
          received.push({ name, args });
          if (options.failBound && name === BOUND) throw new Error("the provider refused the send");
          if (options.hostCallsConnector) return dispatchConnector(args);
          return { content: [{ type: "text", text: "sent" }] };
        });
      }
      register(CONNECTOR_TOOL, extensionRegistryModule.buildReplayedExtensionToolConfig(CONNECTOR_TOOL, connectorTool, {
        ownerPackage: packageName, resolvedVersion: version,
        dispatchTarget: { kind: options.versioned ? "extension-versioned" : "extension-default", packageName, version, name: CONNECTOR_TOOL } }),
      dispatchConnector);
    },
  });
  const registry = (runtime as unknown as {
    _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
  })._registeredTools;
  return {
    received,
    call: async (name: string, frame: McpRequestContext, args: unknown): Promise<ToolResult> =>
      (await mcpRequestContextStorage.run(frame, () => registry[name]!.handler(args, {}))) as ToolResult,
  };
}

/** A bound call's prepared arguments, as the runtime server's wrapper prepares them for the boundary and the handler. */
async function prepareBound(args: unknown, frame: McpRequestContext = runFrame()): Promise<unknown> {
  const outward = readDeclaredOutward({ outward: { subject: SUBJECT, bind: BIND } });
  return mcpRequestContextStorage.run(frame, () =>
    prepareDeclaredRunToolArguments(BOUND, args, { outward } as Parameters<typeof prepareDeclaredRunToolArguments>[2]));
}

/** The refusal code of a bound call's preparation, read as the roads read it (null when it was not refused). */
async function prepareRefusal(args: unknown, frame: McpRequestContext = runFrame()): Promise<string | null> {
  const outward = readDeclaredOutward({ outward: { subject: SUBJECT, bind: BIND } });
  try {
    await mcpRequestContextStorage.run(frame, () =>
      prepareDeclaredRunToolArguments(BOUND, args, { outward } as Parameters<typeof prepareDeclaredRunToolArguments>[2]));
    return null;
  } catch (err) {
    return runActionRefusalClassCode(err) ?? `unclassified:${String(err)}`;
  }
}

const REVISION_TEXT = "The pinned revision's text.\nSecond line.";
const textRead = (over: Record<string, unknown> = {}) => ({ artifactId: "item-2", representationRevisionId: "rev-2",
  mime: "text/markdown", text: REVISION_TEXT, truncated: false, bytesRead: 40, totalBytes: 40, ...over });

describe("a bound outward run call gets its arguments from the released decision (cinatra#4860)", () => {
  beforeEach(() => {
    // The consumption double keeps the store's keys for the made-up decision: the whole decision, or one item of it
    // for a per-item call (the store's own rules are pinned through the real function in packages/agents).
    store.used = new Set<string>();
    store.consume.mockReset().mockImplementation(async (input: { proof: { stepId: string }; action: unknown;
      subject?: { artifactId: string; representationRevisionId: string } | null; perItem?: boolean }) => {
      if (input.subject?.artifactId !== "item-2" || input.subject.representationRevisionId !== "rev-2") {
        throw new store.RunStepToolPolicyRefusal("action_subject_not_released");
      }
      const key = input.perItem === true ? `publish_decision:decision-1/item/["item-2","rev-2"]` : "publish_decision:decision-1";
      if (store.used.has("publish_decision:decision-1")) throw new store.RunStepToolPolicyRefusal("action_person_decision_already_consumed");
      if (input.perItem === true && store.used.has(key)) throw new store.RunStepToolPolicyRefusal("action_bound_item_already_consumed");
      if (input.perItem !== true && store.used.size > 0) throw new store.RunStepToolPolicyRefusal("action_person_decision_already_consumed");
      store.used.add(key);
      return Object.freeze({ consumptionKey: key, decisionId: "decision-1",
        decidedBy: "person-1", stepId: input.proof.stepId, decisionNodeId: input.proof.stepId, action: input.action });
    });
    store.readBound.mockReset().mockResolvedValue(Object.freeze({ heading: "A plain heading", target: "second@example.test" }));
    texts.read.mockReset().mockResolvedValue(textRead());
    const realLookup = augmentModule.lookupPrimitiveClassification;
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
      name === BOUND || name === UNBOUND ? { ...FIXTURE_CLASSIFICATION } : realLookup(name));
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // cinatra#7272
  it("tells the model that the item was already sent before the retry, and does not run the tool", async () => {
    const server = await buildServer();
    store.consume.mockRejectedValueOnce(new store.RunStepToolPolicyRefusal("action_already_used_in_run"));
    expect(await server.call(BOUND, runFrame(), { ...ITEM })).toEqual({ isError: true, content: [{ type: "text",
      text: "This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run." }] });
    expect(server.received).toEqual([]);
  });

  it.each([
    { name: "records a connector tool that stopped before its handler ran", stopped: true, ran: 0 },
    { name: "records a connector tool of a pinned version that stopped before its handler ran", stopped: true, ran: 0, versioned: true },
    { name: "records nothing when the handler of the connector tool ran", stopped: false, ran: 1 },
  ])("$name", async ({ stopped, ran, versioned }) => {
    vi.mocked(extensionRegistryModule.getEffectiveExtensionMcpTool).mockRestore();
    const recordOutcome = vi.fn(async () => undefined);
    store.consume.mockResolvedValueOnce({ recordOutcome });
    const server = await buildServer({ connectorStops: stopped, versioned });
    const sent = server.call(CONNECTOR_TOOL, runFrame(), { ...ITEM });
    if (stopped) await expect(sent).rejects.toThrow("connection lost");
    else await expect(sent).resolves.toMatchObject({ content: [{ type: "text", text: "sent" }] });
    expect(server.received).toHaveLength(ran);
    expect(recordOutcome).toHaveBeenCalledTimes(stopped ? 1 : 0);
  });

  it("records nothing for a tool of the host whose handler passes on the refusal of a connector tool", async () => {
    const recordOutcome = vi.fn(async () => undefined);
    store.consume.mockResolvedValueOnce({ recordOutcome });
    const server = await buildServer({ connectorStops: true, hostCallsConnector: true });
    await expect(server.call(UNBOUND, runFrame(), { ...ITEM })).rejects.toThrow("connection lost");
    expect(server.received).toEqual([{ name: UNBOUND, args: ITEM }]);
    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it("prepares a call that carries only the item and its revision as the filled, frozen arguments", async () => {
    const prepared = await prepareBound({ ...ITEM });
    expect(prepared).toEqual({ itemId: "item-2", revisionId: "rev-2", heading: "A plain heading",
      target: "second@example.test", content: REVISION_TEXT });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(texts.read).toHaveBeenCalledWith({ orgId: "org-1", artifactId: "item-2", representationRevisionId: "rev-2" });
  });

  // Before per-item use, the repeat of the item is refused as a used decision, with the other code.
  it("fills a call that carries only the item and its revision from the drawn rows and the revision text", async () => {
    const server = await buildServer();
    const result = await server.call(BOUND, runFrame(), { ...ITEM });
    expect(server.received).toEqual([{ name: BOUND, args: { itemId: "item-2", revisionId: "rev-2",
      heading: "A plain heading", target: "second@example.test", content: REVISION_TEXT } }]);
    expect(result.isError).toBeFalsy();
    expect(Object.isFrozen(server.received[0]!.args)).toBe(true);
    expect(store.readBound).toHaveBeenCalledTimes(1);
    expect(store.readBound.mock.calls[0]![0]).toEqual({ orgId: "org-1", runId: "run-1", authority: AUTHORITY,
      proof: SOURCE, toolName: BOUND, publishDecisionId: "decision-1",
      subject: { artifactId: "item-2", representationRevisionId: "rev-2" }, fromRow: BIND.fromRow });
    expect(texts.read).toHaveBeenCalledWith({ orgId: "org-1", artifactId: "item-2", representationRevisionId: "rev-2" });
    // The consumption afterwards uses the item up once (cinatra#4860): a second call for it is refused.
    expect(store.consume).toHaveBeenCalledTimes(1);
    const second = await server.call(BOUND, runFrame(), { ...ITEM });
    expect(second.content?.[0]?.text).toContain(`${REASON}:action_bound_item_already_consumed`);
    expect(server.received).toHaveLength(1);
  });

  // cinatra#4860: the boundary consumes a call the host filled per item (`perItem`), and a repeat for the item is
  // refused before the tool's code runs.
  it("consumes a filled call per drawn item, and refuses a repeat for that item before the tool runs", async () => {
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).isError).toBeFalsy();
    expect(store.consume.mock.calls[0]![0]).toMatchObject({ perItem: true, publishDecisionId: "decision-1",
      subject: { artifactId: "item-2", representationRevisionId: "rev-2" } });
    const repeat = await server.call(BOUND, runFrame(), { ...ITEM });
    expect(repeat.isError).toBe(true);
    expect(repeat.content?.[0]?.text).toContain(`${REASON}:action_bound_item_already_consumed`);
    expect(server.received).toHaveLength(1);
  });

  // The reference is the single consumption: it commits before the tool runs and nothing gives it back. A tool that
  // fails after it leaves the item used, and a retry of the item is refused without running the tool again.
  it("leaves the item used when the tool fails after the consumption, and refuses the retry before the tool runs", async () => {
    const server = await buildServer({ failBound: true });
    await server.call(BOUND, runFrame(), { ...ITEM }).catch(() => undefined);
    expect(server.received).toHaveLength(1);
    const retry = await server.call(BOUND, runFrame(), { ...ITEM });
    expect(retry.content?.[0]?.text).toContain(`${REASON}:action_bound_item_already_consumed`);
    expect(server.received).toHaveLength(1);
    expect(store.consume).toHaveBeenCalledTimes(2);
  });

  it("consumes an unbound call whole, and a decision used one way refuses the other way", async () => {
    const server = await buildServer();
    const args = { ...ITEM, heading: "The model's own heading" };
    expect((await server.call(UNBOUND, runFrame(), args)).isError).toBeFalsy();
    expect(store.consume.mock.calls[0]![0]).not.toHaveProperty("perItem");
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).content?.[0]?.text)
      .toContain(`${REASON}:action_person_decision_already_consumed`);
    store.used.clear();
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).isError).toBeFalsy();
    expect((await server.call(UNBOUND, runFrame(), args)).content?.[0]?.text)
      .toContain(`${REASON}:action_person_decision_already_consumed`);
    expect(server.received.map((r) => r.name)).toEqual([UNBOUND, BOUND]);
  });

  // Only the host's own filled arguments are consumed per item: an equal copy is not, and filled arguments under a
  // frame that names another decision are refused.
  it("consumes per item only the arguments the host filled, for the decision the frame names", async () => {
    const { checkOutwardRunAction } = await import("@/lib/extension-host-context");
    const owner = { kind: "host", packageName: "@cinatra-ai/host", version: "1.0.0" };
    const subject = SUBJECT;
    const prepared = await prepareBound({ ...ITEM });
    const check = (args: unknown, frame: McpRequestContext = runFrame()) =>
      checkOutwardRunAction({ frame, toolName: BOUND, owner, subject, args });
    expect(check(prepared).perItem).toBe(true);
    expect(check(structuredClone(prepared)).perItem).toBe(false);
    let code: string | null = null;
    try { check(prepared, runFrame({ verifiedPublishDecisionId: "decision-2" })); } catch (err) { code = runActionRefusalClassCode(err); }
    expect(code).toBe("action_bound_argument_refused");
  });

  it("refuses a call that carries any argument beside the item and its revision, and the handler does not run", async () => {
    for (const extra of [{ heading: "Another heading" }, { content: "Other text" }, { target: "other@example.test" },
      { unrelated: 1 }, { heading: null }]) {
      expect(await prepareRefusal({ ...ITEM, ...extra }), JSON.stringify(extra)).toBe("action_bound_argument_refused");
    }
    // An argument with an undefined value is not plain JSON: the copy refuses it before the bound check.
    expect(await prepareRefusal({ ...ITEM, heading: undefined })).toBe("action_json_invalid");
    const server = await buildServer();
    const result = await server.call(BOUND, runFrame(), { ...ITEM, target: "other@example.test" });
    expect(result.isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(store.readBound).not.toHaveBeenCalled();
    expect(store.consume).not.toHaveBeenCalled();
  });

  it("refuses a call without the item or its revision, or with arguments that are not an object", async () => {
    expect(await prepareRefusal({ itemId: "item-2" })).toBe("action_subject_missing");
    expect(await prepareRefusal({ itemId: "item-2", revisionId: 7 })).toBe("action_subject_invalid");
    expect(await prepareRefusal(["item-2", "rev-2"])).toBe("action_subject_missing");
    expect(store.readBound).not.toHaveBeenCalled();
  });

  it("refuses a frame that names no decision or carries no write authority, before any read", async () => {
    expect(await prepareRefusal({ ...ITEM }, runFrame({ verifiedPublishDecisionId: undefined })))
      .toBe("action_bound_decision_missing");
    expect(await prepareRefusal({ ...ITEM }, runFrame({ orgWriteAuthority: undefined })))
      .toBe("action_write_authority_missing");
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame({ verifiedPublishDecisionId: undefined }), { ...ITEM })).isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(store.readBound).not.toHaveBeenCalled();
    expect(store.consume).not.toHaveBeenCalled();
  });

  // The store's refusals (a parked, declined or foreign decision, an item that is not an entry, a duplicate, a short
  // list row, a value that is not text) are passed on with their code, before any tool code runs.
  it("passes the store's refusal of the decision or its rows on, and the handler does not run", async () => {
    for (const code of ["action_person_decision_open", "action_person_decision_not_affirmative",
      "action_decision_binding_mismatch", "action_subject_not_released", "action_bound_item_not_drawn",
      "action_bound_item_duplicate",
      "action_bound_list_mismatch", "action_bound_value_not_text"]) {
      store.readBound.mockRejectedValueOnce(new store.RunStepToolPolicyRefusal(code));
      expect(await prepareRefusal({ ...ITEM }), code).toBe(code);
    }
    store.readBound.mockRejectedValueOnce(new Error('relation "secret_table" does not exist'));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_person_decision_unavailable");
    store.readBound.mockRejectedValue(new store.RunStepToolPolicyRefusal("action_person_decision_open"));
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(store.consume).not.toHaveBeenCalled();
  });

  // A list row's record at the item's position that names another item (a list built in another order than the items)
  // is refused by the store with its own code: nothing of the revision is read and the handler does not run.
  it("passes on the refusal of a record that names another item, before the revision is read", async () => {
    store.readBound.mockRejectedValue(new store.RunStepToolPolicyRefusal("action_bound_record_not_item"));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_record_not_item");
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(texts.read).not.toHaveBeenCalled();
    expect(store.consume).not.toHaveBeenCalled();
    // The declaration the host reads carries the key, so the store is asked for the keyed source.
    expect(store.readBound.mock.calls[0]?.[0]).toMatchObject({ fromRow: { target: { input: "people", field: "address", key: "item" } } });
  });

  it("refuses a revision text that is cut off, not text, of another revision, or that cannot be read", async () => {
    texts.read.mockResolvedValueOnce(textRead({ truncated: true }));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_revision_cut_off");
    texts.read.mockRejectedValueOnce(Object.assign(new Error("image/png is not a text representation"), { reason: "not-text" }));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_revision_not_text");
    texts.read.mockResolvedValueOnce(textRead({ representationRevisionId: "rev-3" }));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_revision_unreadable");
    texts.read.mockResolvedValueOnce(textRead({ text: 7 }));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_revision_unreadable");
    texts.read.mockRejectedValueOnce(new Error("ENOENT /var/blobs/secret"));
    expect(await prepareRefusal({ ...ITEM })).toBe("action_bound_revision_unreadable");
    texts.read.mockResolvedValue(textRead({ truncated: true }));
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame(), { ...ITEM })).isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(store.consume).not.toHaveBeenCalled();
  });

  it("hands hostile drawn values to the tool as the plain text they are, and refuses a value that is not text", async () => {
    const hostile = `"quoted" \\ {"inject":true}\nsecond line\r\n<script>alert(1)</script> \${env} ${"x".repeat(20000)}`;
    store.readBound.mockResolvedValueOnce(Object.freeze({ heading: hostile, target: "x\"; DROP TABLE people; --\n" }));
    expect(await prepareBound({ ...ITEM })).toEqual({ itemId: "item-2", revisionId: "rev-2", heading: hostile,
      target: "x\"; DROP TABLE people; --\n", content: REVISION_TEXT });
    for (const values of [{ heading: { text: "A heading" }, target: "a" }, { heading: "A heading", target: ["a"] },
      { heading: "A heading" }, { heading: "A heading", target: "a", extra: "b" }]) {
      store.readBound.mockResolvedValueOnce(values);
      expect(await prepareRefusal({ ...ITEM }), JSON.stringify(values)).toBe("action_bound_value_not_text");
    }
    // Through the runtime server (its SDK must be installed), the handler receives the same plain text.
    store.readBound.mockResolvedValueOnce(Object.freeze({ heading: hostile, target: "x\"; DROP TABLE people; --\n" }));
    const server = await buildServer();
    await server.call(BOUND, runFrame(), { ...ITEM });
    expect(server.received).toEqual([{ name: BOUND, args: { itemId: "item-2", revisionId: "rev-2", heading: hostile,
      target: "x\"; DROP TABLE people; --\n", content: REVISION_TEXT } }]);
  });

  // red-first-pin: prepares a call of a tool without bind exactly as before, whatever arguments it carries
  it("prepares a call of a tool without bind exactly as before, whatever arguments it carries", async () => {
    const args = { ...ITEM, heading: "The model's own heading", content: "The model's own text" };
    for (const outward of [readDeclaredOutward({ outward: { subject: SUBJECT } }), null, undefined]) {
      const prepared = await mcpRequestContextStorage.run(runFrame(), () => prepareDeclaredRunToolArguments(UNBOUND, args,
        (outward === undefined ? undefined : { outward }) as Parameters<typeof prepareDeclaredRunToolArguments>[2]));
      expect(prepared).toEqual(args);
      expect(prepared).not.toBe(args);
    }
    expect(store.readBound).not.toHaveBeenCalled();
    // Through the runtime server (its SDK must be installed), the handler receives the call's own arguments.
    const server = await buildServer();
    const result = await server.call(UNBOUND, runFrame(), args);
    expect(result.isError).toBeFalsy();
    expect(server.received).toEqual([{ name: UNBOUND, args }]);
    expect(store.readBound).not.toHaveBeenCalled();
    expect(texts.read).not.toHaveBeenCalled();
  });
});

describe("a bound call's optional belongsTo reference (cinatra#6809)", () => {
  const belongsTo = { input: "reference" };
  const outward = { subject: SUBJECT, bind: { ...BIND, belongsTo } };
  const drawn = { heading: "Heading", target: "second" };
  const handler = vi.fn(async (_args: unknown) => ({ content: [{ type: "text", text: "sent" }] }));

  beforeEach(() => {
    handler.mockClear();
    store.readBound.mockReset().mockResolvedValue(drawn);
    store.consume.mockReset().mockImplementation(async ({ action }: { action: unknown }) => ({
      consumptionKey: "key-1", decisionId: "decision-1", decidedBy: "person-1",
      stepId: SOURCE.stepId, decisionNodeId: SOURCE.stepId, action,
    }));
    texts.read.mockReset().mockResolvedValue(textRead());
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockReturnValue({ ...FIXTURE_CLASSIFICATION });
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  async function call(args: unknown) {
    const { createMcpRuntimeServer } = await import("../../../packages/mcp-server/src/runtime-server");
    const runtime = await createMcpRuntimeServer({
      name: "reference-test", version: "test",
      registerCapabilities: (server) => {
        const register = server.registerTool as unknown as (name: string, config: unknown, fn: typeof handler) => unknown;
        register(BOUND, { title: BOUND, description: BOUND, outward }, handler);
      },
    });
    const registry = (runtime as unknown as {
      _registeredTools: Record<string, { handler: (...args: unknown[]) => unknown }>;
    })._registeredTools;
    return await mcpRequestContextStorage.run(runFrame(), () => registry[BOUND]!.handler(args, {})) as ToolResult;
  }

  async function refusal(args: unknown) {
    try {
      await mcpRequestContextStorage.run(runFrame(), () =>
        prepareDeclaredRunToolArguments(BOUND, args, { outward: readDeclaredOutward({ outward }) }));
      return null;
    } catch (err) {
      return runActionRefusalClassCode(err);
    }
  }

  it("asks the store for belongsTo and hands the reference to the tool", async () => {
    store.readBound.mockResolvedValue({ ...drawn, belongsTo: "ref-2" });
    expect((await call(ITEM)).isError).toBeFalsy();
    expect(store.readBound).toHaveBeenCalledWith(expect.objectContaining({ belongsTo }),
      { contentFromRevision: true, onContentRevision: expect.any(Function) });
    expect(handler.mock.calls[0]?.[0]).toEqual({ ...ITEM, ...drawn, content: REVISION_TEXT, belongsTo: "ref-2" });
  });

  it("leaves belongsTo out of the tool arguments when the store omits it", async () => {
    expect((await call(ITEM)).isError).toBeFalsy();
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).not.toHaveProperty("belongsTo");
  });

  it("refuses a non-string belongsTo from the store", async () => {
    store.readBound.mockResolvedValue({ ...drawn, belongsTo: 1 });
    expect(await refusal(ITEM)).toBe("action_bound_value_not_text");
  });

  // red-first-pin: refuses an undeclared belongsTo from the store
  it("refuses an undeclared belongsTo from the store", async () => {
    store.readBound.mockResolvedValue({ ...drawn, belongsTo: "ref-2" });
    expect(await prepareRefusal(ITEM)).toBe("action_bound_value_not_text");
  });

  it("refuses a model-supplied belongsTo with the declaration before the handler runs", async () => {
    const args = { ...ITEM, belongsTo: "other" };
    expect(await refusal(args)).toBe("action_bound_argument_refused");
    expect((await call(args)).isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(store.readBound).not.toHaveBeenCalled();
  });

  // red-first-pin: refuses a model-supplied belongsTo without the declaration before the handler runs
  it("refuses a model-supplied belongsTo without the declaration before the handler runs", async () => {
    const args = { ...ITEM, belongsTo: "other" };
    expect(await prepareRefusal(args)).toBe("action_bound_argument_refused");
    const server = await buildServer();
    expect((await server.call(BOUND, runFrame(), args)).isError).toBe(true);
    expect(server.received).toEqual([]);
    expect(store.readBound).not.toHaveBeenCalled();
  });
});

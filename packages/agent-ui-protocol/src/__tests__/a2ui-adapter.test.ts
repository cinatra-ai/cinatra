import { afterAll, describe, expect, it } from "vitest";
import {
  A2UiAdapter,
  __disconnectSharedA2UiPublisher,
  A2UI_MID_RUN_TRANSLATOR_KINDS,
} from "../a2ui-adapter";
import { A2UI_BASIC_CATALOG_ID, type A2UiMessage } from "../a2ui-messages";
import * as events from "../events";
import type { MidRunTranslator } from "../a2ui-translator";

// A made-up translator and resolver: the adapter takes an INJECTED resolver
// (cinatra#151 Stage 5), and core's own table holds no translator (cinatra#5849).
const MADE_UP_OUTPUT = "@example-org/plinth-agent:output";
const madeUpTranslator: MidRunTranslator = (surfaceId, _schema, values) => [
  { version: "1.0", createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID, sendDataModel: true } },
  { version: "1.0", updateComponents: { surfaceId, components: [{ id: "root", component: "Text", text: "Plinths" }] } },
  { version: "1.0", updateDataModel: { surfaceId, path: "/", value: { plinths: values.plinths } } },
];
const testMidRunResolver = (xRenderer: string) => (xRenderer === MADE_UP_OUTPUT ? madeUpTranslator : undefined);

// The pause's own road for a drawing hint (cinatra#5951); read off the module so
// the file loads where the export does not exist yet.
const GATE_DRAWING_HINT = (events as Record<string, unknown>).GATE_DRAWING_HINT as string;

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });

describe("A2UiAdapter", () => {
  function makeAdapter(messages: A2UiMessage[]) {
    const publish = async (m: A2UiMessage) => { messages.push(m); };
    return new A2UiAdapter("run-123", "thread-456", publish);
  }

  it("onRunStarted emits createSurface with surfaceId === runId and catalogId === the spec's basic catalog", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onRunStarted();
    await Promise.resolve(); // drain microtasks
    expect(messages).toHaveLength(1);
    const msg = messages[0] as { version: string; createSurface: { surfaceId: string; catalogId: string; sendDataModel?: boolean } };
    expect(msg.version).toBe("1.0");
    expect(msg.createSurface).toBeDefined();
    expect(msg.createSurface.surfaceId).toBe("run-123");
    expect(msg.createSurface.catalogId).toBe(A2UI_BASIC_CATALOG_ID);
  });

  it("text/tool/resume methods do not call publish", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = makeAdapter(messages);
    adapter.onTextDelta("msg-1", "hello");
    adapter.onToolCallStart("tc-1", "my_tool", {});
    adapter.onToolCallEnd("tc-1", "my_tool", { result: "ok" });
    adapter.onResume();
    await Promise.resolve(); // drain microtasks
    expect(messages).toHaveLength(0);
  });

  it("onInterrupt is a no-op when xRenderer is not the grouped renderer id", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); });
    adapter.onInterrupt({}, "@cinatra/test:other-renderer", {}, "rt-1");
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(0);
  });

  it("onInterrupt emits createSurface + updateComponents + updateDataModel when xRenderer === grouped-setup-form", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); });
    const schema = {
      type: "object",
      properties: { website: { type: "string", title: "Website" } },
      required: ["website"],
    };
    adapter.onInterrupt(schema, "@cinatra-ai/agent-builder:grouped-setup-form", {}, "rt-1");
    await new Promise((r) => setTimeout(r, 0)); // flush the void-catch promises

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ version: "1.0", createSurface: { surfaceId: "run-1:hitl:rt-1", catalogId: A2UI_BASIC_CATALOG_ID } });
    expect(messages[1]).toMatchObject({ version: "1.0", updateComponents: { surfaceId: "run-1:hitl:rt-1" } });
    expect(messages[2]).toMatchObject({ version: "1.0", updateDataModel: { surfaceId: "run-1:hitl:rt-1", path: "/" } });
  });

  it("HITL surfaceId is ${runId}:hitl:${reviewTaskId} (distinct from the root run surface)", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-42", "tpl-1", async (m) => { messages.push(m); });
    adapter.onInterrupt(
      { type: "object", properties: {}, required: [] },
      "@cinatra-ai/agent-builder:grouped-setup-form",
      {},
      "rt-xyz",
    );
    await new Promise((r) => setTimeout(r, 0));
    for (const msg of messages) {
      if ("createSurface" in msg) expect(msg.createSurface.surfaceId).toBe("run-42:hitl:rt-xyz");
      if ("updateComponents" in msg) expect(msg.updateComponents.surfaceId).toBe("run-42:hitl:rt-xyz");
      if ("updateDataModel" in msg) expect(msg.updateDataModel.surfaceId).toBe("run-42:hitl:rt-xyz");
    }
  });

  it("onRunFinished emits deleteSurface with surfaceId === runId", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onRunFinished("completed");
    await Promise.resolve();
    expect(messages).toHaveLength(1);
    const msg = messages[0] as { version: string; deleteSurface: { surfaceId: string } };
    expect(msg.version).toBe("1.0");
    expect(msg.deleteSurface).toBeDefined();
    expect(msg.deleteSurface.surfaceId).toBe("run-123");
  });

  it("onStateSnapshot(null) emits nothing", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onStateSnapshot(null);
    await Promise.resolve();
    expect(messages).toHaveLength(0);
  });

  it("onStateSnapshot(tool_call_summary) emits nothing", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onStateSnapshot({ type: "tool_call_summary" });
    await Promise.resolve();
    expect(messages).toHaveLength(0);
  });

  it("onStateSnapshot(card_list hint) emits updateComponents as first message", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onStateSnapshot({
      type: "card_list",
      items: [{ title: "Card A" }],
      title: "Test Cards",
    });
    await Promise.resolve();
    expect(messages.length).toBeGreaterThan(0);
    const first = messages[0] as { updateComponents?: { surfaceId: string } };
    expect(first.updateComponents).toBeDefined();
    expect(first.updateComponents?.surfaceId).toBe("run-123");
  });

  it("onStateSnapshot(contacts_table hint) emits updateComponents + updateDataModel", async () => {
    const messages: A2UiMessage[] = [];
    makeAdapter(messages).onStateSnapshot({
      type: "contacts_table",
      columns: ["name", "email"],
      rows: [{ name: "Alice", email: "alice@test.com" }],
    });
    await Promise.resolve();
    expect(messages).toHaveLength(2);
    const first = messages[0] as { updateComponents?: { surfaceId: string } };
    expect(first.updateComponents?.surfaceId).toBe("run-123");
  });

  it("core's own translator table holds no entry (cinatra#5849)", () => {
    expect(Object.keys(A2UI_MID_RUN_TRANSLATOR_KINDS)).toEqual([]);
  });

  it("dispatches to the translator the injected resolver gives for the renderer id", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); }, testMidRunResolver);
    adapter.onInterrupt(
      { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
      MADE_UP_OUTPUT,
      { plinths: [] },
      "lg-run-1",
    );
    await new Promise((r) => setTimeout(r, 0));
    // Should emit 3 A2UI messages (createSurface + updateComponents + updateDataModel)
    expect(messages).toHaveLength(3);
    const m0 = messages[0] as { createSurface?: { surfaceId: string } };
    expect(m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-1");
  });

  it("regression: grouped-setup-form still dispatches correctly (no regression from dispatch-table refactor)", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); });
    const schema = {
      type: "object",
      properties: { website: { type: "string", title: "Website" } },
      required: ["website"],
    };
    adapter.onInterrupt(schema, "@cinatra-ai/agent-builder:grouped-setup-form", {}, "rt-1");
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ version: "1.0", createSurface: { surfaceId: "run-1:hitl:rt-1", catalogId: A2UI_BASIC_CATALOG_ID } });
    expect(messages[1]).toMatchObject({ version: "1.0", updateComponents: { surfaceId: "run-1:hitl:rt-1" } });
    expect(messages[2]).toMatchObject({ version: "1.0", updateDataModel: { surfaceId: "run-1:hitl:rt-1", path: "/" } });
  });

  // ---------------------------------------------------------------------------
  // Coverage for the presentation-first dispatch branch.
  // values.presentation must be handled before mid-run renderer translators.
  // ---------------------------------------------------------------------------

  it("onInterrupt with values.presentation (card_list) emits createSurface + updateComponents + updateDataModel IN ORDER", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); });
    const hint = {
      type: "card_list",
      title: "Review drafts",
      items: [{ title: "Draft A", description: "Body A" }],
    };
    adapter.onInterrupt(
      // The pause as the host builds it (cinatra#5951): the step's own message
      // in the values, its drawing hint on its own road in the schema.
      { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"], [GATE_DRAWING_HINT]: hint },
      "@cinatra-ai/email-drafting-agent:output",
      { presentation: hint },
      "lg-run-1",
    );
    // Two microtask flushes: the branch is an async IIFE that awaits
    // createSurface before publishing the translator messages, so the
    // test-side publisher queue needs more than one tick to drain.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    expect(messages).toHaveLength(3);
    // ORDER IS LOAD-BEARING: createSurface MUST be index 0, not "somewhere".
    expect(messages[0]).toMatchObject({
      version: "1.0",
      createSurface: { surfaceId: "run-1:hitl:lg-run-1", catalogId: A2UI_BASIC_CATALOG_ID },
    });
    const m1 = messages[1] as { updateComponents?: { surfaceId: string } };
    const m2 = messages[2] as { updateDataModel?: { surfaceId: string; path?: string } };
    expect(m1.updateComponents?.surfaceId).toBe("run-1:hitl:lg-run-1");
    expect(m2.updateDataModel?.surfaceId).toBe("run-1:hitl:lg-run-1");
    // Generic dispatcher roots data model at "/" (see a2ui-translator.ts:625-643).
    expect(m2.updateDataModel?.path).toBe("/");
  });

  it("values.presentation wins over MID_RUN_TRANSLATORS when xRenderer also matches", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); }, testMidRunResolver);
    const hint = { type: "card_list", title: "t", items: [{ title: "x" }] };
    adapter.onInterrupt(
      { type: "object", properties: {}, required: [], [GATE_DRAWING_HINT]: hint },
      // The resolver gives a translator for this id — the presentation branch must still win.
      MADE_UP_OUTPUT,
      { presentation: hint, plinths: [] },
      "lg-run-1",
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(3);
    // The generic card_list dispatcher emits updateDataModel.value shaped
    // { items: [...] }. The made-up translator emits updateDataModel.value
    // shaped { plinths: [...] }. The shape of
    // updateDataModel.value uniquely identifies which code path fired — the
    // generic dispatcher must win.
    const m2 = messages[2] as { updateDataModel?: { surfaceId: string; value?: unknown } };
    expect(m2.updateDataModel?.value).toMatchObject({ items: expect.any(Array) });
    expect(m2.updateDataModel?.value).not.toHaveProperty("plinths");
  });

  it("absent values.presentation falls through to MID_RUN_TRANSLATORS (regression guard)", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); }, testMidRunResolver);
    adapter.onInterrupt(
      { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
      MADE_UP_OUTPUT,
      { campaignId: "c1", recipients: [] }, // no presentation key
      "lg-run-2",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(3);
    const m0 = messages[0] as { createSurface?: { surfaceId: string } };
    expect(m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-2");
  });

  it("malformed values.presentation (null/string/array/object-without-type) falls through to MID_RUN_TRANSLATORS", async () => {
    // null case
    const messagesNull: A2UiMessage[] = [];
    const a1 = new A2UiAdapter("run-1", "tpl-1", async (m) => { messagesNull.push(m); }, testMidRunResolver);
    a1.onInterrupt(
      { type: "object", properties: {}, required: [] },
      MADE_UP_OUTPUT,
      { presentation: null, campaignId: "c1", recipients: [] },
      "lg-run-3",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(messagesNull).toHaveLength(3);
    const a1m0 = messagesNull[0] as { createSurface?: { surfaceId: string } };
    expect(a1m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-3");

    // string case
    const messagesStr: A2UiMessage[] = [];
    const a2 = new A2UiAdapter("run-1", "tpl-1", async (m) => { messagesStr.push(m); }, testMidRunResolver);
    a2.onInterrupt(
      { type: "object", properties: {}, required: [] },
      MADE_UP_OUTPUT,
      { presentation: "not an object", campaignId: "c1", recipients: [] },
      "lg-run-4",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(messagesStr).toHaveLength(3);
    const a2m0 = messagesStr[0] as { createSurface?: { surfaceId: string } };
    expect(a2m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-4");

    // array case — `typeof [] === "object"` is true, so a naive check would
    // accept it. The tightened guard must reject arrays explicitly.
    const messagesArr: A2UiMessage[] = [];
    const a3 = new A2UiAdapter("run-1", "tpl-1", async (m) => { messagesArr.push(m); }, testMidRunResolver);
    a3.onInterrupt(
      { type: "object", properties: {}, required: [] },
      MADE_UP_OUTPUT,
      { presentation: [1, 2, 3], campaignId: "c1", recipients: [] },
      "lg-run-5",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(messagesArr).toHaveLength(3);
    const a3m0 = messagesArr[0] as { createSurface?: { surfaceId: string } };
    expect(a3m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-5");

    // object-without-string-type case — a generic object that lacks the
    // discriminator field MUST be rejected by the guard (translator would
    // return null messages if it got in, but we prefer to never dispatch).
    const messagesNoType: A2UiMessage[] = [];
    const a4 = new A2UiAdapter("run-1", "tpl-1", async (m) => { messagesNoType.push(m); }, testMidRunResolver);
    a4.onInterrupt(
      { type: "object", properties: {}, required: [] },
      MADE_UP_OUTPUT,
      { presentation: { foo: "bar" }, campaignId: "c1", recipients: [] },
      "lg-run-6",
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(messagesNoType).toHaveLength(3);
    const a4m0 = messagesNoType[0] as { createSurface?: { surfaceId: string } };
    expect(a4m0.createSurface?.surfaceId).toBe("run-1:hitl:lg-run-6");
  });

  // cinatra#5951: a pause's values are data (the run's inputs, a step's data).
  // A run input named like the hint, with no hint on the pause's own road, is
  // no instruction: the step publishes its own surface.
  // red-first-expect: expected { items: [] } to not have property "items"
  it("a run input named like the hint is no drawing hint: the step publishes its own surface", async () => {
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-1", "tpl-1", async (m) => { messages.push(m); }, testMidRunResolver);
    adapter.onInterrupt(
      { type: "object", properties: {}, required: [] },
      MADE_UP_OUTPUT,
      { presentation: { type: "card_list", title: "a run input", items: [] }, plinths: [] },
      "lg-run-7",
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const data = messages.find((m) => "updateDataModel" in m) as { updateDataModel?: { value?: unknown } } | undefined;
    expect(data?.updateDataModel?.value).not.toHaveProperty("items");
    expect(data?.updateDataModel?.value).toHaveProperty("plinths");
  });
});

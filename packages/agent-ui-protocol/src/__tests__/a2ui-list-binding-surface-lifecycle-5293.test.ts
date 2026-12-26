// A list template binds its item's fields relative to the item, and the
// adapter creates a surface once per stream (cinatra#5293). The messages go
// through the 1.0 message processor and node resolver of the upstream package
// the repository pins (@a2ui/web_core), with made-up rows.
//
// red-first-expect: the template draws the item values
import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { A2UI_BASIC_CATALOG_ID, A2UI_ENVELOPE_VERSION, type A2UiMessage } from "../a2ui-messages";
import { translateHintToA2UiMessages } from "../a2ui-translator";
import { GATE_DRAWING_HINT } from "../events";
import { installedUpstreamFolder } from "./upstream-spec-support";

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });

type Upstream = {
  MessageProcessor: new (catalogs: unknown[]) => {
    processMessages: (messages: unknown[]) => void;
    getSurfaces: () => Map<string, unknown>;
  };
  NodeResolver: new (surface: unknown, catalog: unknown) => { rootNode: unknown; dispose: () => void };
  basicCatalog: unknown;
  isComponentNode: (v: unknown) => boolean;
  peekValue: (s: unknown) => unknown;
  getValue: (s: unknown) => unknown;
  ResolvedBinding: new (...args: never[]) => { value: unknown };
};

async function upstream(ctx: { skip: (note: string) => void }): Promise<Upstream> {
  if (!installedUpstreamFolder(import.meta.url)) {
    if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
    ctx.skip("@a2ui/web_core is not installed here");
  }
  return (await import(/* @vite-ignore */ "@a2ui/web_core/v1_0")) as unknown as Upstream;
}

/** The texts a surface draws, in tree order, after the upstream processor took the messages; a refusal is the one entry. */
function drawnTexts(up: Upstream, messages: readonly A2UiMessage[], surfaceId: string): unknown[] {
  const processor = new up.MessageProcessor([up.basicCatalog]);
  try {
    processor.processMessages([...messages]);
  } catch (error) {
    return [`the processor refused the messages: ${(error as Error).message}`];
  }
  const resolver = new up.NodeResolver(processor.getSurfaces().get(surfaceId), up.basicCatalog);
  const texts: unknown[] = [];
  const walk = (node: unknown): void => {
    if (!up.isComponentNode(node)) return;
    const props = up.peekValue((node as { props: unknown }).props) as Record<string, unknown>;
    if ((node as { type: string }).type === "Text") {
      texts.push(props.text instanceof up.ResolvedBinding ? props.text.value : props.text);
    }
    for (const value of Object.values(props)) {
      if (Array.isArray(value)) value.forEach(walk);
      else walk(value);
    }
  };
  walk(up.getValue(resolver.rootNode));
  resolver.dispose();
  return texts;
}

const SID = "run-7:hitl:task-1";
const create: A2UiMessage = { version: A2UI_ENVELOPE_VERSION, createSurface: { surfaceId: SID, catalogId: A2UI_BASIC_CATALOG_ID } };

describe("a list template binds the fields of its item", () => {
  it("a table draws each row's values", async (ctx) => {
    const up = await upstream(ctx);
    const hint = { type: "contacts_table", title: "Zorbels", columns: ["name", "a/b"], rows: [{ name: "Ada", "a/b": "plinth" }, { name: "Bo", "a/b": "quill" }] };
    expect(drawnTexts(up, [create, ...translateHintToA2UiMessages(SID, hint)], SID), "the template draws the item values")
      .toEqual(["Zorbels", "Ada", "plinth", "Bo", "quill"]);
  });

  it("a card list draws each item's title and description", async (ctx) => {
    const up = await upstream(ctx);
    const hint = { type: "card_list", title: "Zorbels", items: [{ title: "Zorbel one", description: "A plinth" }, { title: "Zorbel two", description: "A quill" }] };
    expect(drawnTexts(up, [create, ...translateHintToA2UiMessages(SID, hint)], SID), "the template draws the item values")
      .toEqual(["Zorbels", "Zorbel one", "A plinth", "Zorbel two", "A quill"]);
  });
});

describe("the adapter creates a surface once per stream", () => {
  const presentation = { type: "card_list", items: [{ title: "Zorbel one", description: "A plinth" }] };
  // The pause as the host builds it (cinatra#5951): the step's drawing hint on
  // its own road in the schema, the step's own message in the values.
  const schema = { [GATE_DRAWING_HINT]: presentation };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const creations = (messages: A2UiMessage[], surfaceId: string) =>
    messages.filter((m) => "createSurface" in m && m.createSurface.surfaceId === surfaceId).length;

  it("a retry of the same (run, review task) pair sends updates without a second createSurface", async (ctx) => {
    const up = await upstream(ctx);
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-7", "thread-1", async (m) => { messages.push(m); });
    adapter.onRunStarted();
    adapter.onInterrupt(schema, "@example-org/plinth-agent:output", { presentation }, "task-1");
    await tick();
    adapter.onInterrupt(schema, "@example-org/plinth-agent:output", { presentation }, "task-1");
    await tick();
    expect(creations(messages, SID), "one createSurface for the step's surface").toBe(1);
    expect(messages.filter((m) => "updateComponents" in m && m.updateComponents.surfaceId === SID)).toHaveLength(2);
    // The whole stream is accepted by the 1.0 processor and draws the item.
    expect(drawnTexts(up, messages, SID)).toEqual(["Results", "Zorbel one", "A plinth"]);
  });

  it("the step's surface is deleted on resume, once, and the stream stays valid", async (ctx) => {
    const up = await upstream(ctx);
    const messages: A2UiMessage[] = [];
    const adapter = new A2UiAdapter("run-7", "thread-1", async (m) => { messages.push(m); });
    adapter.onRunStarted();
    adapter.onInterrupt(schema, "@example-org/plinth-agent:output", { presentation }, "task-1");
    await tick();
    adapter.onResume();
    adapter.onResume();
    await tick();
    expect(messages.filter((m) => "deleteSurface" in m)).toEqual([{ version: A2UI_ENVELOPE_VERSION, deleteSurface: { surfaceId: SID } }]);
    adapter.onRunFinished("completed");
    await tick();
    const processor = new up.MessageProcessor([up.basicCatalog]);
    expect(() => processor.processMessages([...messages])).not.toThrow();
    expect(processor.getSurfaces().size).toBe(0);
  });
});

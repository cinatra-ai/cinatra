// The adapter publishes the surface of a step that names a custom component of
// the host's catalogue (cinatra#5649): what the component step compiler returns,
// as it publishes the form compiler's. A name the catalogue does not declare
// (the product's catalogue declares no made-up name), properties its schema
// refuses and a declaration of another form publish exactly what a step without
// the declaration publishes today. The catalogue is handed to the adapter as a
// parameter, the way it takes the product's. Made-up names only.
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { a2uiGateSurfaceId, readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { A2UI_SURFACE_CATALOGUE, readA2UiSurface, type A2UiSurfaceCatalogue } from "../a2ui-surface-reader";

const RUN = "run-5649-c";
const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";
// A property without a constraint: the component step compiler gives no
// surface for one it would leave unchecked.
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth" } } };
const PLINTHS = [
  { id: "p-1", title: "Amber plinth" },
  { id: "p-2", title: "Slate plinth" },
];
const DECLARATION = { name: "ZorbelPick", props: { heading: "Pick a plinth", plinths: PLINTHS } };

const MADE_UP: A2UiSurfaceCatalogue = Object.freeze({
  ...A2UI_SURFACE_CATALOGUE,
  custom: Object.freeze({
    ZorbelPick: {
      properties: z.strictObject({
        heading: z.string().max(80),
        plinths: z.array(z.strictObject({ id: z.string().min(1).max(40), title: z.string().max(80) })).max(20),
      }),
      value: z.string().max(40),
      empty: "",
    },
  }),
});

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });

async function publishedFor(args: { component?: unknown; catalogue?: A2UiSurfaceCatalogue; xRenderer?: string; reviewTaskId?: string }): Promise<A2UiMessage[]> {
  const published: A2UiMessage[] = [];
  const adapter = new A2UiAdapter(RUN, RUN, async (m) => void published.push(m), undefined, args.catalogue);
  (adapter.onInterrupt as (...a: unknown[]) => void)(ONE_TEXT, args.xRenderer ?? FALLBACK, {}, args.reviewTaskId ?? "wayflow-task-c1", undefined, undefined, args.component);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return published;
}

/** The surface's one input: its component that is no column, text or button. */
const componentOf = (messages: A2UiMessage[]) =>
  (messages[1] as { updateComponents?: { components: Array<{ component: string }> } }).updateComponents?.components
    .find((c) => !["Column", "Text", "Button"].includes(c.component))?.component;

describe("the adapter publishes the surface of a step that names a custom component", () => {
  it("publishes the component's surface on the step's surface id, which the reader reads with the same catalogue", async () => {
    // red-first-expect: expected 'TextField' to be 'ZorbelPick'
    const published = await publishedFor({ component: DECLARATION, catalogue: MADE_UP });
    expect(published).toHaveLength(3);
    expect(componentOf(published)).toBe("ZorbelPick");
    const read = readA2UiSurface(published.map((m) => readA2UiFrame(m, RUN)), MADE_UP);
    expect(read.ok && read.model.surfaceId).toBe(a2uiGateSurfaceId(RUN, "wayflow-task-c1"));
  });

  it("an undeclared name, refused properties and the product's catalogue publish what a step without the declaration publishes", async () => {
    // red-first-pin: today's behaviour for a step whose declaration the catalogue refuses
    const today = await publishedFor({});
    expect(today).toHaveLength(3);
    expect(componentOf(today)).toBe("TextField");
    expect(await publishedFor({ component: { name: "QuillSwitch", props: {} }, catalogue: MADE_UP })).toEqual(today);
    expect(await publishedFor({ component: { ...DECLARATION, props: { heading: 7, plinths: PLINTHS } }, catalogue: MADE_UP })).toEqual(today);
    expect(await publishedFor({ component: "ZorbelPick", catalogue: MADE_UP })).toEqual(today);
    // The product's catalogue does not declare the made-up name.
    expect(await publishedFor({ component: DECLARATION })).toEqual(today);
  });

  it("a setup question and a step with its own renderer publish nothing, with or without the declaration", async () => {
    // red-first-pin: today's behaviour for a gate the schema form does not draw
    expect(await publishedFor({ component: DECLARATION, catalogue: MADE_UP, reviewTaskId: `setup-${RUN}` })).toEqual([]);
    expect(await publishedFor({ component: DECLARATION, catalogue: MADE_UP, xRenderer: "@example/zorbel:plinth" })).toEqual([]);
  });
});

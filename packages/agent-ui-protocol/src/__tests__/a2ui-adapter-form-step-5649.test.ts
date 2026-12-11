// The adapter publishes a plain input step's form surface (cinatra#5649): a
// pause of a run drawn by the host's generic schema form whose schema the form
// draws whole. A setup question, a step with its own renderer and a schema
// the form cannot draw whole publish nothing (they stay as they are).
// Made-up schemas only.
//
// red-first-expect: expected [] to have a length of 3 but got +0
import { afterAll, describe, expect, it } from "vitest";
import { A2UiAdapter, __disconnectSharedA2UiPublisher } from "../a2ui-adapter";
import { a2uiGateSurfaceId, readA2UiFrame, type A2UiMessage } from "../a2ui-messages";
import { readA2UiSurface } from "../a2ui-surface-reader";

const RUN = "run-5649";
const FALLBACK = "@cinatra-ai/agent-builder:schema-field-fallback";
const SCHEMA = {
  type: "object",
  properties: { quill: { type: "string", title: "Quill" }, count: { type: "integer", minimum: 0 } },
  required: ["quill"],
};

afterAll(async () => { await __disconnectSharedA2UiPublisher(); });

async function publishedFor(schema: unknown, xRenderer: string, reviewTaskId: string): Promise<A2UiMessage[]> {
  const published: A2UiMessage[] = [];
  new A2UiAdapter(RUN, RUN, async (m) => void published.push(m)).onInterrupt(schema as Record<string, unknown>, xRenderer, {}, reviewTaskId);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return published;
}

describe("the adapter publishes a plain input step's form surface", () => {
  it("publishes the form, which the surface reader reads, on the step's surface id", async () => {
    const published = await publishedFor(SCHEMA, FALLBACK, "wayflow-task-1");
    expect(published).toHaveLength(3);
    const surfaceId = a2uiGateSurfaceId(RUN, "wayflow-task-1");
    const read = readA2UiSurface(published.map((m) => readA2UiFrame(m, RUN)));
    expect(read.ok && read.model.surfaceId).toBe(surfaceId);
  });

  it("publishes nothing for a setup question, a step with its own renderer, or a schema the form cannot draw whole", async () => {
    expect(await publishedFor(SCHEMA, FALLBACK, `setup-${RUN}`)).toEqual([]);
    expect(await publishedFor(SCHEMA, "@example/zorbel:plinth", "wayflow-task-2")).toEqual([]);
    const undrawable = { ...SCHEMA, properties: { ...SCHEMA.properties, when: { type: "string", format: "date" } } };
    expect(await publishedFor(undrawable, FALLBACK, "wayflow-task-3")).toEqual([]);
  });

  it("publishes nothing when a frame would be above the byte bound", async () => {
    const options = Array.from({ length: 200 }, (_, i) => `${i}`.padStart(128, "o"));
    const big = { type: "object", properties: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`q${i}`, { type: "string", enum: options }])) };
    expect(await publishedFor(big, FALLBACK, "wayflow-task-4")).toEqual([]);
  });
});

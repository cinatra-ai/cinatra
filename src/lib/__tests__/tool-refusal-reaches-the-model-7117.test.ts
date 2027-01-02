// cinatra#7117: a tool of an extension that answers with an error reads as an error for the
// model, with its words. The host's own registration pass (`registerAllCapabilities`) fills the
// real runtime server and a real client calls the tool, so an answer that the client refuses
// fails its row. Only the outer edges of the extension boot are stubbed; the boundary allows.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/mcp-boundary", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  enforceMcpBoundary: async () => ({ allowed: true }),
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const TOOL = "example_org_send";
const handler = vi.fn<() => Promise<unknown>>();
let client: Client;

// The registration pass imports every capability module; it is built once for the file.
beforeAll(async () => {
  const { registerExtensionMcpTool } = await import("@/lib/extension-mcp-registry");
  registerExtensionMcpTool("@example-org/mail-connector", { name: TOOL, description: "sends", handler: () => handler() }, { resolvedVersion: "1.0.0" });
  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
  const runtime = await createMcpRuntimeServer({ name: "example-refusal", version: "0.0.0", registerCapabilities: registerAllCapabilities });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "example-model", version: "0.0.0" });
  await runtime.connect(serverSide);
  await client.connect(clientSide);
}, 120_000);
afterAll(() => client?.close());

const words = { type: "text", text: "The mail service refused the message." };
const more = { type: "text", text: "Ask the owner of the mailbox." };
const image = { type: "image", data: "AA==", mimeType: "image/png" };
const link = { type: "resource_link", uri: "file:///report", name: "report", mimeType: "text/plain" };
const file = { type: "resource", resource: { uri: "file:///log", text: "log" } };
const data = { code: "refused" };
const circular: Record<string, unknown> = {};
circular.self = circular;

// name, what the tool answers beside its mark, the texts that its caller receives
const REFUSALS: [string, Record<string, unknown>, string[]][] = [
  ["words alone", { content: [words] }, [words.text]],
  ["several texts", { content: [words, more] }, [words.text, more.text]],
  ["words and data", { content: [words], structuredContent: data }, [words.text]],
  ["words beside every other kind of content", { content: [image, words, link, file] }, [words.text]],
  ["the protocol's own note beside the content", { content: [words], _meta: { "example.org/ticket": "T-1" } }, [words.text]],
  ["a field the protocol does not know", { content: [words], other: 1 }, [words.text]],
  ["a link with a wrong optional field", { content: [words, { ...link, mimeType: 42 }] }, [words.text]],
  ["a text with a wrong optional field", { content: [{ ...words, annotations: { priority: "high" } }, more] }, [words.text, more.text]],
  ["an unknown kind of content", { content: [words, { type: "video" }] }, [words.text]],
  ["an empty place in the content", { content: [null, words] }, [words.text]],
  ["a blank text", { content: [{ type: "text", text: " " }, words] }, [words.text]],
  ["a date as the data", { content: [words], structuredContent: new Date(0) }, [words.text]],
  ["a list as the data", { content: [words], structuredContent: [1] }, [words.text]],
  ["data that cannot be sent", { content: [words], structuredContent: circular }, [words.text]],
  ["a form of its own for sending", { content: [words], toJSON: () => ({ content: [] }) }, [words.text]],
];

describe("a refusal reaches the model as an error with its words and nothing else", () => {
  it.each(REFUSALS)("%s", async (_name, answer, texts) => {
    handler.mockResolvedValueOnce({ isError: true, ...answer });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    expect(result).toEqual({ isError: true, content: texts.map((text) => ({ type: "text", text })) });
  });
});

// The in-process call runs through the map the host builds from the same registration.
// red-first-expect: instead of rejecting
describe("a refusal fails the in-process call with its words, with or without data", () => {
  it.each(REFUSALS)("%s", async (_name, answer, texts) => {
    const { callHostPrimitive } = await import("@/lib/extension-self-mcp");
    handler.mockResolvedValueOnce({ isError: true, ...answer });
    await expect(callHostPrimitive(TOOL, {})).rejects.toThrow(new Error(texts.join("\n")));
  }, 120_000);
});

it("any other answer reaches the model as data, as before", async () => {
  handler.mockResolvedValueOnce({ sent: true });
  const result = await client.callTool({ name: TOOL, arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual({ sent: true });
});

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
const data = { code: "refused", at: "2026-12-28T00:00:00.000Z" };
const circular: Record<string, unknown> = {};
circular.self = circular;

describe("a refusal reaches the model as an error, with its words", () => {
  // name, what the tool answers beside its mark, what the model receives beside the mark
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["words alone", { content: [words] }, { content: [words] }],
    ["several texts", { content: [words, more] }, { content: [words, more] }],
    ["words and data", { content: [words], structuredContent: data }, { content: [words], structuredContent: data }],
    ["a date inside the data", { content: [words], structuredContent: { ...data, at: new Date(data.at) } }, { content: [words], structuredContent: data }],
    ["every other kind of content", { content: [image, words, link, file] }, { content: [image, words, link, file] }],
    ["a field the protocol does not know", { content: [words], other: 1 }, { content: [words] }],
    // The protocol's schema or the tool contract refuses these answers: the words alone remain.
    ["a link with a wrong optional field", { content: [words, { ...link, mimeType: 42 }], structuredContent: data }, { content: [words] }],
    ["a link without its address", { content: [words, { type: "resource_link", name: "report" }] }, { content: [words] }],
    ["an image whose data is no base64", { content: [words, { ...image, data: "%" }] }, { content: [words] }],
    ["a file without its content", { content: [words, { type: "resource", resource: { uri: "file:///log" } }] }, { content: [words] }],
    ["a text with a wrong optional field", { content: [{ ...words, annotations: { priority: "high" } }, more] }, { content: [words, more] }],
    ["an unknown kind of content", { content: [words, { type: "video" }] }, { content: [words] }],
    ["an empty place in the content", { content: [null, words] }, { content: [words] }],
    ["a date as the data", { content: [words], structuredContent: new Date(data.at) }, { content: [words] }],
    ["a list as the data", { content: [words], structuredContent: [1] }, { content: [words] }],
    ["a word as the data", { content: [words], structuredContent: "refused" }, { content: [words] }],
    ["empty data", { content: [words], structuredContent: null }, { content: [words] }],
    ["data that cannot be sent", { content: [words], structuredContent: circular }, { content: [words] }],
    ["a number too large to be sent", { content: [words], structuredContent: { n: BigInt(1) } }, { content: [words] }],
  ])("%s", async (_name, answer, received) => {
    handler.mockResolvedValueOnce({ isError: true, ...answer });
    const { isError, content, structuredContent } = await client.callTool({ name: TOOL, arguments: {} });
    expect(isError).toBe(true);
    expect({ content, ...(structuredContent === undefined ? {} : { structuredContent }) }).toEqual(received);
  });
});

it("any other answer reaches the model as data, as before", async () => {
  handler.mockResolvedValueOnce({ sent: true });
  const result = await client.callTool({ name: TOOL, arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual({ sent: true });
});

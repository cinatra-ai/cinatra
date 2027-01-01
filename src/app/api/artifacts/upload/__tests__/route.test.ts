import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobTooLargeError } from "@cinatra-ai/artifacts";

// Upload route handler status mapping.
// Pure handler logic: auth + write helper mocked (no DB / no fs).

const getAuthSession = vi.fn();
const writeUploadedArtifact = vi.fn();
const notifyUploadRefusal = vi.fn();
const authenticateWidget = vi.fn();
const readChat = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: () => getAuthSession(),
  isPlatformAdmin: () => false,
}));
// The place of a file and who may add it are proven on a real database, with the real rule:
// src/lib/artifacts/__tests__/a-file-of-a-chat-in-its-project-7751.integration.test.ts.
vi.mock("@/lib/assistant-thread-store", () => ({ getAssistantThread: (id: string) => readChat(id) }));
vi.mock("@/lib/assistant-runtime/ag-ui-stream-route", () => ({
  maySendInStoredThread: (chat: { ownerUserId: string }, person: string) => chat.ownerUserId === person,
}));
vi.mock("@/lib/widget-conversation-branch", () => ({
  authenticateWidgetConversationRequest: (...args: unknown[]) => authenticateWidget(...args),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  createUploadedArtifact: (i: unknown) => writeUploadedArtifact(i),
}));
// cinatra#1890 — the route dynamically imports the refusal-advisory module in
// the 415 branch. Mock it so the advisory + deep link are observable without a
// DB/notifications host.
vi.mock("@/lib/artifacts/upload-refusal-advisory", () => ({
  notifyUploadRefusal: (a: unknown) => notifyUploadRefusal(a),
  buildUploadRefusalMarketplaceHref: (mime: string) =>
    `/configuration/marketplace?accepts=${encodeURIComponent(mime)}`,
}));

/** Build the structured upload type-refusal the service throws (cinatra#1785 /
 *  #1890): an ObjectsTypeNotRegisteredError-shaped Error carrying the refusal
 *  classification the route branches on. */
function typeRefusal(
  kind: "no_type" | "ambiguous" | "no_mime",
  normalizedMime: string,
): Error {
  const e = new Error(`upload cannot be typed to a system-base artifact pack: ${kind}`);
  e.name = "ObjectsTypeNotRegisteredError";
  Object.assign(e, {
    code: "OBJECTS_TYPE_NOT_REGISTERED",
    uploadRefusal: { kind, normalizedMime },
  });
  return e;
}

// Raw-body upload: never multipart formData.
async function POST(
  body: string | ReadableStream<Uint8Array> | null,
  opts?: {
    origin?: string;
    filename?: string;
    contentLength?: string;
    chatThreadId?: string;
    headers?: Record<string, string>;
    query?: string;
  },
) {
  const { POST: handler } = await import("../route");
  const headers = new Headers(opts?.headers);
  if (opts?.origin) headers.set("origin", opts.origin);
  if (opts?.filename) headers.set("x-artifact-filename", opts.filename);
  if (opts?.contentLength) headers.set("content-length", opts.contentLength);
  if (opts?.chatThreadId)
    headers.set("x-artifact-chat-thread-id", opts.chatThreadId);
  if (body != null) headers.set("content-type", "text/plain");
  const req = new Request(`http://localhost:3000/api/artifacts/upload${opts?.query ?? ""}`, {
    method: "POST",
    headers,
    body: body ?? undefined,
    // @ts-expect-error Node fetch requires duplex for a streaming body
    duplex: "half",
  });
  return handler(req);
}

/** A body that records whether anybody read it: with no high-water mark the
 *  stream is pulled only for a reader. */
function watchedBody() {
  const pull = vi.fn((c: ReadableStreamDefaultController<Uint8Array>) => c.close());
  return { pull, body: new ReadableStream({ pull }, { highWaterMark: 0 }) };
}

describe("POST /api/artifacts/upload", () => {
  beforeEach(() => {
    getAuthSession.mockReset();
    authenticateWidget.mockReset();
    readChat.mockReset();
    writeUploadedArtifact.mockReset();
    notifyUploadRefusal.mockReset();
    notifyUploadRefusal.mockResolvedValue(undefined);
  });
  afterEach(() => vi.resetModules());

  it("401 when unauthenticated", async () => {
    getAuthSession.mockResolvedValue(null);
    const { body, pull } = watchedBody();
    expect((await POST(body, { filename: "a.txt" })).status).toBe(401);
    expect(pull).not.toHaveBeenCalled();
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("401 for a refused widget credential, also beside a good session", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    authenticateWidget.mockResolvedValue(null);
    const { body, pull } = watchedBody();
    const res = await POST(body, {
      filename: "a.txt",
      headers: { "X-Cinatra-Widget-User-Token": "cwu_refused" },
    });
    expect(res.status).toBe(401);
    expect(authenticateWidget).toHaveBeenCalledTimes(1);
    expect(pull).not.toHaveBeenCalled();
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("400 when no active organization", async () => {
    getAuthSession.mockResolvedValue({ user: { id: "u1" }, session: {} });
    const { body, pull } = watchedBody();
    expect((await POST(body, { filename: "a.txt" })).status).toBe(400);
    expect(pull).not.toHaveBeenCalled();
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("400 when request body is empty", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    expect((await POST(null)).status).toBe(400);
  });

  it("413 early when Content-Length exceeds the cap (no buffering)", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    const { body, pull } = watchedBody();
    const res = await POST(body, {
      filename: "big.bin",
      contentLength: String(50 * 1024 * 1024 + 1),
    });
    expect(res.status).toBe(413);
    expect(pull).not.toHaveBeenCalled();
    expect((await res.json()).error).toBe("The file is larger than the 50 MB limit.");
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("gives the writer the 50 MB cap and answers 413 when the writer reports an overflow", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockRejectedValue(new BlobTooLargeError(10));
    const res = await POST("xxxx", { filename: "big.bin" });
    expect(res.status).toBe(413);
    const call = writeUploadedArtifact.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call?.maxBytes).toBe(50 * 1024 * 1024);
    expect((await res.json()).error).toBe("The file is larger than the 50 MB limit.");
  });

  describe("in the chat of another person (cinatra#7751)", () => {
    const upload = (headers: Record<string, string>) => {
      getAuthSession.mockResolvedValue({ user: { id: "u1" }, session: { activeOrganizationId: "org1" } });
      writeUploadedArtifact.mockResolvedValue({});
      readChat.mockReturnValue({ ownerUserId: "someone-else", projectId: "p" });
      return POST("hi", { filename: "a.txt", headers });
    };

    it("403 with the marker, on one read of the chat, and nothing is stored", async () => {
      expect((await upload({ "x-artifact-chat-thread-id": "chat", "x-artifact-in-chat": "1" })).status).toBe(403);
      expect(readChat.mock.calls).toEqual([["chat"]]);
      expect(writeUploadedArtifact).not.toHaveBeenCalled();
    });

    it.each([
      ["no marker", { "x-artifact-chat-thread-id": "chat" }],
      ["another value of the marker", { "x-artifact-chat-thread-id": "chat", "x-artifact-in-chat": "true" }],
      ["the marker without an id", { "x-artifact-in-chat": "1" }],
      ["the marker with an id that is not plain", { "x-artifact-chat-thread-id": "%63hat", "x-artifact-in-chat": "1" }],
      ["the marker with a dot", { "x-artifact-chat-thread-id": ".", "x-artifact-in-chat": "1" }],
      ["the marker with two dots", { "x-artifact-chat-thread-id": "..", "x-artifact-in-chat": "1" }],
      ["the marker with an id that is too long", { "x-artifact-chat-thread-id": "c".repeat(257), "x-artifact-in-chat": "1" }],
    ])("%s: the chat is not read, and the file is stored", async (_name, headers: Record<string, string>) => {
      expect((await upload(headers)).status).toBe(201);
      expect(readChat).not.toHaveBeenCalled();
      expect(writeUploadedArtifact).toHaveBeenCalledTimes(1);
    });
  });

  it("201 + ref on success", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockResolvedValue({
      objectId: "o1",
      artifactId: "a1",
      representationRevisionId: "v1",
      ref: {
        artifactId: "a1",
        representationRevisionId: "v1",
        digest: "sha",
        mime: "text/plain",
        originKind: "upload",
      },
    });
    const res = await POST("hi", { filename: "a.txt" });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { ok: boolean; ref: { representationRevisionId: string } };
    expect(json.ok).toBe(true);
    expect(json.ref.representationRevisionId).toBe("v1");
    const call = writeUploadedArtifact.mock.calls[0]?.[0] as { stream: AsyncIterable<Uint8Array> };
    const chunks: Uint8Array[] = [];
    for await (const chunk of call.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("hi");
  });

  it("403 on cross-origin", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    const { body, pull } = watchedBody();
    const res = await POST(body, {
      filename: "a.txt",
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(pull).not.toHaveBeenCalled();
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("x-artifact-chat-thread-id header forwards as chatContextSource handle", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockResolvedValue({
      objectId: "o1",
      artifactId: "a1",
      representationRevisionId: "v1",
      ref: {
        artifactId: "a1",
        representationRevisionId: "v1",
        digest: "sha",
        mime: "text/plain",
        originKind: "upload",
      },
    });
    const res = await POST("hi", {
      filename: "a.txt",
      chatThreadId: "thread-abc-123",
    });
    expect(res.status).toBe(201);
    // Route passes only the HANDLE — never a pre-built signals blob.
    // The service composes server-side.
    const call = writeUploadedArtifact.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call?.chatContextSource).toEqual({ threadId: "thread-abc-123" });
    expect(call?.classifierSignals).toBeUndefined();
  });

  it("header absence means NO chatContextSource (back-compat invariant)", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockResolvedValue({
      objectId: "o1",
      artifactId: "a1",
      representationRevisionId: "v1",
      ref: {
        artifactId: "a1",
        representationRevisionId: "v1",
        digest: "sha",
        mime: "text/plain",
        originKind: "upload",
      },
    });
    const res = await POST("hi", { filename: "a.txt" });
    expect(res.status).toBe(201);
    const call = writeUploadedArtifact.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call?.chatContextSource).toBeUndefined();
  });

  it("upload lands session-user-owned + private, never organization-wide (#1885 C1 / D10, ruling 3)", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockResolvedValue({
      objectId: "o1",
      artifactId: "a1",
      representationRevisionId: "v1",
      ref: {
        artifactId: "a1",
        representationRevisionId: "v1",
        digest: "sha",
        mime: "text/plain",
        originKind: "upload",
      },
    });
    // The client asks for every other input of the writer, each as a header and
    // in the address. Its own to give are only the file, its MIME type, its
    // name, its title and the chat thread.
    const choices: Record<string, string> = {
      orgId: "client-choice",
      organizationId: "client-choice",
      userId: "client-choice",
      createdBy: "client-choice",
      teamId: "client-choice",
      projectId: "client-choice",
      scope: "organization",
      ownerId: "client-choice",
      ownerLevel: "organization",
      visibility: "public",
      objectType: "client-choice",
      originKind: "generated",
      parentId: "client-choice",
      parentType: "client-choice",
      maxBytes: "1",
      runId: "client-choice",
      createdByRunId: "client-choice",
      typedData: '{"a":"client-choice"}',
      skipFallbackClassification: "true",
      authoringStepId: "client-choice",
      producerAssertionExtension: "client-choice",
      expectedAcceptMimes: "client-choice",
      additionalTx2Queries: "client-choice",
    };
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(choices)) {
      const kebab = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      for (const prefix of ["x-", "x-artifact-", "x-cinatra-"]) headers[prefix + kebab] = value;
    }
    const res = await POST("hi", {
      filename: "a.txt",
      query: `?${new URLSearchParams(choices)}`,
      headers,
    });
    expect(res.status).toBe(201);
    // The whole input: one field more, or one other value, fails here.
    expect(writeUploadedArtifact.mock.calls[0]?.[0]).toStrictEqual({
      orgId: "org1",
      createdBy: "u1",
      ownerLevel: "user",
      ownerId: "u1",
      visibility: "private",
      declaredMime: "text/plain",
      title: "a.txt",
      originKind: "upload",
      stream: expect.anything(),
      maxBytes: 50 * 1024 * 1024,
    });
  });

  it("session without a user id is Unauthorized (uploader ownership requires a user)", async () => {
    getAuthSession.mockResolvedValue({
      user: {},
      session: { activeOrganizationId: "org1" },
    });
    const { body, pull } = watchedBody();
    const res = await POST(body, { filename: "a.txt" });
    expect(res.status).toBe(401);
    expect(pull).not.toHaveBeenCalled();
    expect(writeUploadedArtifact).not.toHaveBeenCalled();
  });

  it("header value is truncated to 256 chars (cap-floor; the leaf schema also enforces)", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockResolvedValue({
      objectId: "o1",
      artifactId: "a1",
      representationRevisionId: "v1",
      ref: {
        artifactId: "a1",
        representationRevisionId: "v1",
        digest: "sha",
        mime: "text/plain",
        originKind: "upload",
      },
    });
    const longId = "t".repeat(1000);
    await POST("hi", { filename: "a.txt", chatThreadId: longId });
    const call = writeUploadedArtifact.mock.calls[0]?.[0] as Record<string, unknown>;
    expect((call?.chatContextSource as { threadId: string }).threadId).toHaveLength(256);
  });

  // ---------------------------------------------------------------------------
  // cinatra#1890 — 415 refusal surfacing + advisory (D6).
  // ---------------------------------------------------------------------------

  it("415 no_type refusal → visible body (mime + marketplaceHref) + advisory fired", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockRejectedValue(typeRefusal("no_type", "application/zip"));
    const res = await POST("PK", { filename: "bundle.zip" });
    expect(res.status).toBe(415);
    const json = (await res.json()) as {
      ok: boolean;
      mime?: string;
      marketplaceHref?: string;
    };
    expect(json.ok).toBe(false);
    expect(json.mime).toBe("application/zip");
    expect(json.marketplaceHref).toBe(
      "/configuration/marketplace?accepts=application%2Fzip",
    );
    // Advisory fired to the uploader with the refused MIME + filename.
    expect(notifyUploadRefusal).toHaveBeenCalledTimes(1);
    expect(notifyUploadRefusal.mock.calls[0]?.[0]).toEqual({
      userId: "u1",
      normalizedMime: "application/zip",
      filename: "bundle.zip",
    });
  });

  it("415 ambiguous refusal → visible 415 but NO marketplace link + NO advisory", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockRejectedValue(typeRefusal("ambiguous", "image/png"));
    const res = await POST("x", { filename: "amb.png" });
    expect(res.status).toBe(415);
    const json = (await res.json()) as { marketplaceHref?: string; mime?: string };
    expect(json.marketplaceHref).toBeUndefined();
    // The refused MIME is still echoed for the visible surface.
    expect(json.mime).toBe("image/png");
    expect(notifyUploadRefusal).not.toHaveBeenCalled();
  });

  it("advisory throw never turns the 415 into a 500", async () => {
    getAuthSession.mockResolvedValue({
      user: { id: "u1" },
      session: { activeOrganizationId: "org1" },
    });
    writeUploadedArtifact.mockRejectedValue(typeRefusal("no_type", "application/zip"));
    notifyUploadRefusal.mockRejectedValue(new Error("bell down"));
    const res = await POST("x", { filename: "bundle.zip" });
    expect(res.status).toBe(415);
    expect(notifyUploadRefusal).toHaveBeenCalledTimes(1);
    const json = (await res.json()) as { marketplaceHref?: string };
    expect(json.marketplaceHref).toBe(
      "/configuration/marketplace?accepts=application%2Fzip",
    );
  });
});

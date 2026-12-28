/**
 * The one reader of a picked context item (cinatra#7745): the short names, the
 * parts of a text, and the sentences it answers when it gives nothing. What the
 * database decides (which version, who may see it, the record itself) is proven
 * in `context-item-read.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  answers: vi.fn(),
  run: vi.fn(),
  actor: vi.fn(),
  row: vi.fn(),
  version: vi.fn(),
  bytes: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: h.run,
  readAgentTemplateById: async () => null,
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: h.audit }));
vi.mock("@/lib/objects-store", () => ({ getObjectById: h.row }));
vi.mock("../artifact-read", () => ({
  resolveArtifactVersionForServe: h.version,
}));
vi.mock("../context-route-io", () => ({ deriveContextActorForRun: h.actor }));
vi.mock("../run-context-selections-store", () => ({ readRunContextAnswers: h.answers }));
vi.mock("../local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openByStorageKey: async () => ({ stream: [h.bytes()] }),
  }),
}));

// The first test also loads the module.
vi.setConfig({ testTimeout: 30_000 });

const TYPE = "@example/note-artifact";
const load = () => import("../context-item-read");

const ref = (artifactId: string, revision = "rev-1") => ({
  artifactId,
  representationRevisionId: revision,
  semanticAssertionId: "sa",
  extension: TYPE,
  sourceScope: "team",
});
const answer = (slotId: string, answerSeq: number, refs: unknown[] | null) => ({
  parentPackageName: "@example/agent",
  slotId,
  answerSeq,
  refs,
  selectedBy: "user",
  selectionMode: "interactive",
});

function store(content: string | Buffer, mime = "text/markdown") {
  h.bytes.mockReturnValue(Buffer.from(content as string));
  h.version.mockReturnValue({ storageKey: "k", mime, sizeBytes: 1 });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.answers.mockReturnValue([answer("a", 1, [ref("one")])]);
  h.run.mockResolvedValue({ id: "run", orgId: "org", runBy: "person", templateId: "t" });
  h.actor.mockResolvedValue({ principalId: "person" });
  h.row.mockReturnValue({ data: { title: "A note" }, deletedAt: null });
  h.audit.mockResolvedValue({ id: "record" });
  store("hello");
});

describe("the short names of the picked items", () => {
  // red-first-expect: Cannot find module
  it("numbers the items in the order of the run's answers, one name for one version", async () => {
    const { listPickedContextItems } = await load();
    h.answers.mockReturnValue([
      answer("a", 1, [ref("one"), ref("two")]),
      answer("b", 1, [ref("two"), ref("two", "rev-2")]),
      answer("c", 1, null),
    ]);
    expect(
      listPickedContextItems({ orgId: "org", runId: "run" }).map((i) => [
        i.item,
        i.artifactId,
        i.representationRevisionId,
      ]),
    ).toEqual([
      ["c1", "one", "rev-1"],
      ["c2", "two", "rev-1"],
      ["c3", "two", "rev-2"],
    ]);
  });

  it("keeps every name when a slot is answered again, and leaves out what is no longer picked", async () => {
    const { listPickedContextItems, readPickedContextItem } = await load();
    h.answers.mockReturnValue([
      answer("a", 1, [ref("one")]),
      answer("b", 1, [ref("two")]),
      answer("a", 2, [ref("three")]),
    ]);
    expect(
      listPickedContextItems({ orgId: "org", runId: "run" }).map((i) => [i.item, i.artifactId]),
    ).toEqual([
      ["c2", "two"],
      ["c3", "three"],
    ]);
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toMatchObject({
      reason: "not-picked",
    });
    expect(h.audit).not.toHaveBeenCalled();
  });
});

describe("a text comes in parts", () => {
  it("gives 40,000 characters, the place of the part and where to go on", async () => {
    const { readPickedContextItem } = await load();
    const text = "x".repeat(40_000) + "y".repeat(40_000) + "z";
    store(text);
    const first = await readPickedContextItem({ runId: "run", item: "c1" });
    expect(first).toEqual({
      status: "text",
      item: "c1",
      title: "A note",
      type: "Note Artifact",
      mime: "text/markdown",
      text: "x".repeat(40_000),
      start: 0,
      end: 40_000,
      total: 80_001,
      next: 40_000,
    });
    expect(
      await readPickedContextItem({ runId: "run", item: "c1", at: { start: 80_000 } }),
    ).toMatchObject({ text: "z", start: 80_000, end: 80_001, next: null });
  });

  it("never cuts a character in two", async () => {
    const { readPickedContextItem } = await load();
    store("x".repeat(39_999) + "\u{1F600}" + "y");
    const first = await readPickedContextItem({ runId: "run", item: "c1" });
    expect(first).toMatchObject({ end: 39_999, next: 39_999 });
    expect(
      await readPickedContextItem({ runId: "run", item: "c1", at: { start: 40_000 } }),
    ).toMatchObject({ text: "\u{1F600}y", start: 39_999, next: null });
  });

  it("starts shortly before the first place of a word, whatever its case", async () => {
    const { readPickedContextItem } = await load();
    store("a".repeat(50_000) + "The Price (net) is 5. price (NET)");
    const found = await readPickedContextItem({
      runId: "run",
      item: "c1",
      at: { find: "price (net)" },
    });
    expect(found).toMatchObject({ status: "text", start: 50_004 - 200, next: null });
    expect((found as { text: string }).text.indexOf("Price (net)")).toBe(200);
  });

  it("says so when the word is not in the text", async () => {
    const { readPickedContextItem } = await load();
    expect(
      await readPickedContextItem({ runId: "run", item: "c1", at: { find: "h.llo" } }),
    ).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "word-not-found",
      message: 'The text of this item does not contain "h.llo".',
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ found: false, total: 5 }) }),
    );
  });

  it.each([
    [{ start: 5 }, "past-end"],
    [{ start: -1 }, "bad-position"],
    [{ start: 1.5 }, "bad-position"],
    [{ find: "  " }, "bad-position"],
  ])("answers %o with a sentence", async (at, reason) => {
    const { readPickedContextItem } = await load();
    expect(await readPickedContextItem({ runId: "run", item: "c1", at })).toMatchObject({
      status: "unavailable",
      reason,
      message: expect.stringMatching(/\.$/),
    });
  });

  it("records the answer that tells the length of the text", async () => {
    const { readPickedContextItem } = await load();
    await readPickedContextItem({ runId: "run", item: "c1", at: { start: 7 } });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ start: 7, total: 5 }) }),
    );
  });

  it.each(["", " \n"])("says that %j is empty", async (content) => {
    const { readPickedContextItem } = await load();
    store(content);
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toMatchObject({
      reason: "empty",
    });
  });
});

describe("nothing is given without a right and a record", () => {
  it("gives a file with its title, type and form", async () => {
    const { readPickedContextItem } = await load();
    store(Buffer.from([1, 2, 3]), "application/pdf");
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "file",
      item: "c1",
      title: "A note",
      type: "Note Artifact",
      mime: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
    });
  });

  it.each(["text/plain", "application/pdf"])(
    "gives nothing of a %s when the record cannot be written",
    async (mime) => {
      const { readPickedContextItem } = await load();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      store("secret words", mime);
      h.audit.mockRejectedValue(new Error("the database is down"));
      expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
        status: "unavailable",
        item: "c1",
        reason: "not-recorded",
        message: "The reading could not be recorded, so nothing was given.",
      });
      log.mockRestore();
    },
  );

  it.each([
    ["the run's person has no standing", () => h.actor.mockResolvedValue(null)],
    ["the row is out of the person's sight", () => h.row.mockReturnValue(null)],
  ])("gives nothing when %s", async (_name, arrange) => {
    const { readPickedContextItem } = await load();
    arrange();
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toMatchObject({
      reason: "not-allowed",
    });
    expect(h.bytes).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });
});

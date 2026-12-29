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
  person: vi.fn(),
  row: vi.fn(),
  version: vi.fn(),
  bytes: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: h.run,
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: h.audit }));
vi.mock("@/lib/objects-store", () => ({ getObjectById: h.row }));
vi.mock("../artifact-read", () => ({
  resolveArtifactVersionForServe: h.version,
}));
vi.mock("../context-route-io", () => ({ deriveContextPersonForRun: h.person }));
vi.mock("../run-context-selections-store", () => ({ readRunContextAnswers: h.answers }));
vi.mock("../local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openByStorageKey: async () => ({ stream: [h.bytes()] }),
  }),
}));

// The first test also loads the module.
vi.setConfig({ testTimeout: 30_000 });

const TYPE = "@example/note-artifact";
const CEILING = [{ tier: "team", id: "team-1" }, { tier: "organization", id: "org" }];
const load = () => import("../context-item-read");

const ref = (artifactId: string, revision = "rev-1", extension = TYPE) => ({
  artifactId,
  representationRevisionId: revision,
  semanticAssertionId: "sa",
  extension,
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
  h.version.mockReturnValue({ storageKey: "k", mime, sizeBytes: Buffer.from(content as string).length });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.answers.mockReturnValue([answer("a", 1, [ref("one")])]);
  h.run.mockResolvedValue({ id: "run", orgId: "org", runBy: "person", oboCeiling: CEILING, status: "running" });
  h.person.mockResolvedValue({ principalId: "person" });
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

describe("the type of a picked item comes from the current answers", () => {
  const OTHER = "@example/voice-artifact";
  const typesOf = async () =>
    (await load())
      .listPickedContextItems({ orgId: "org", runId: "run" })
      .map((i) => [i.item, i.artifactId, i.extension]);

  it("names the type of the new answer when a slot takes the same version as another type", async () => {
    h.answers.mockReturnValue([
      answer("a", 1, [ref("zero"), ref("one", "rev-1", TYPE)]),
      answer("a", 2, [ref("one", "rev-1", OTHER)]),
    ]);
    expect(await typesOf()).toEqual([["c2", "one", OTHER]]);
    const { readPickedContextItem } = await load();
    expect(await readPickedContextItem({ runId: "run", item: "c2" })).toMatchObject({
      status: "text",
      type: "Voice Artifact",
    });
  });

  it("takes the newest answer when two slots hold the same version as two types", async () => {
    const both = [
      answer("a", 1, [ref("one", "rev-1", TYPE)]),
      answer("b", 2, [ref("one", "rev-1", OTHER)]),
    ];
    h.answers.mockReturnValue(both);
    expect(await typesOf()).toEqual([["c1", "one", OTHER]]);
    h.answers.mockReturnValue([...both, answer("b", 3, [])]);
    expect(await typesOf()).toEqual([["c1", "one", TYPE]]);
  });

  it("takes the newest answer also when its slot was the first one answered", async () => {
    const NEWEST = "@example/plan-artifact";
    h.answers.mockReturnValue([
      answer("a", 1, [ref("one", "rev-1", TYPE)]),
      answer("b", 2, [ref("one", "rev-1", OTHER)]),
      answer("a", 3, [ref("one", "rev-1", NEWEST)]),
    ]);
    expect(await typesOf()).toEqual([["c1", "one", NEWEST]]);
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
      await readPickedContextItem({ runId: "run", item: "c1", start: 80_000 }),
    ).toMatchObject({ text: "z", start: 80_000, end: 80_001, next: null });
  });

  it("never cuts a character in two", async () => {
    const { readPickedContextItem } = await load();
    store("x".repeat(39_999) + "\u{1F600}" + "y");
    const first = await readPickedContextItem({ runId: "run", item: "c1" });
    expect(first).toMatchObject({ end: 39_999, next: 39_999 });
    expect(
      await readPickedContextItem({ runId: "run", item: "c1", start: 40_000 }),
    ).toMatchObject({ text: "\u{1F600}y", start: 39_999, next: null });
  });

  it.each([
    [5, "past-end"],
    [-1, "bad-position"],
    [1.5, "bad-position"],
  ])("answers the start %d with a sentence", async (start, reason) => {
    const { readPickedContextItem } = await load();
    expect(await readPickedContextItem({ runId: "run", item: "c1", start })).toMatchObject({
      status: "unavailable",
      reason,
      message: expect.stringMatching(/\.$/),
    });
  });

  it("records the answer that tells the length of the text", async () => {
    const { readPickedContextItem } = await load();
    await readPickedContextItem({ runId: "run", item: "c1", start: 7 });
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
  it("reads inside the ceiling that was saved with the run", async () => {
    const { readPickedContextItem } = await load();
    await readPickedContextItem({ runId: "run", item: "c1" });
    expect(h.row).toHaveBeenCalledWith(
      "one",
      { orgId: "org" },
      { principalId: "person", oboCeiling: CEILING },
      { allowDeleted: true },
    );
  });

  it.each([
    ["none", null],
    ["an empty one", []],
  ])("reads nothing for a run with %s as its ceiling", async (_name, oboCeiling) => {
    const { readPickedContextItem } = await load();
    h.run.mockResolvedValue({ id: "run", orgId: "org", runBy: "person", oboCeiling });
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "no-scope",
      message: "The scope of this run is not known, so nothing can be read.",
    });
    expect(h.row).not.toHaveBeenCalled();
    expect(h.bytes).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "stopped"])("reads nothing for a run that is %s", async (status) => {
    const { readPickedContextItem } = await load();
    h.run.mockResolvedValue({ id: "run", orgId: "org", runBy: "person", oboCeiling: CEILING, status });
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "run-ended",
      message: "This run has ended, so nothing can be read.",
    });
    expect(h.bytes).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("says that the picked version is no longer stored when it does not resolve", async () => {
    const { readPickedContextItem } = await load();
    h.version.mockReturnValue(null);
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toMatchObject({ reason: "version-gone" });
    expect(h.bytes).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("names the form of a file that is not a text, and gives nothing of it", async () => {
    const { readPickedContextItem } = await load();
    store(Buffer.from([1, 2, 3]), "application/pdf");
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "not-text",
      message: "This item is a file of the form application/pdf. Only a text can be read.",
    });
    expect(h.bytes).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("gives nothing of a text whose bytes are not all valid UTF-8", async () => {
    const { readPickedContextItem } = await load();
    store(Buffer.concat([Buffer.from("a".repeat(512)), Buffer.from([0xff])]), "text/plain");
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "damaged",
      message: "The stored file of this item is damaged and cannot be read.",
    });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("gives nothing when the record cannot be written", async () => {
    const { readPickedContextItem } = await load();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    store("secret words");
    h.audit.mockRejectedValue(new Error("the database is down"));
    expect(await readPickedContextItem({ runId: "run", item: "c1" })).toEqual({
      status: "unavailable",
      item: "c1",
      reason: "not-recorded",
      message: "The reading could not be recorded, so nothing was given.",
    });
    log.mockRestore();
  });

  it.each([
    ["the run's person has no standing", () => h.person.mockResolvedValue(null)],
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

/**
 * cinatra#6966: a skill a run pinned to a revision is delivered with THAT
 * revision's files, not the current ones on disk.
 *
 * One made-up skill: the run chose revision A; the skill was updated since, so
 * its folder on disk holds revision B. Every delivery must give A's file text.
 * The files on disk are real; the revision store is a double.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  head: { activeRevisionId: "rev-b" as string | null, contentDigest: "digest-b", content: "" },
  installedGet: vi.fn(),
  /** SKILL.md of revision A. */
  chosenRouter: "",
}));

vi.mock("@/lib/database", () => ({
  readSkillActiveRevisionFromDatabase: () => store.head,
  readSkillRevisionContentForRollback: (_skillId: string, revisionId: string) =>
    revisionId === "rev-a" ? { revisionId, contentDigest: "digest-a", content: store.chosenRouter } : null,
}));
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: (p: string) => fsp.readFile(p, "utf8") }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: store.installedGet } }),
}));

import { resolveInjectedSkillSet } from "@cinatra-ai/skills/injection";
import {
  buildSkillTools,
  deliverInjectedSkillsInline,
  inlineSkillReaderShells,
  withPinnedSkillRevisions,
} from "../tools/skills";
import type { LlmShellTool } from "../types";

const SKILL = "@example/made-up-pack:guide-skill";
const ROUTER_A = "# Router A\nRead `references/guide.md` and `references/added-later.md`.\n";
const ROUTER_B = "# Router B\nRead `references/guide.md` and `references/added-later.md`.\n";

type StoredFile = { path: string; bytes: Buffer };
const stored = (files: Record<string, string>): StoredFile[] =>
  Object.entries(files).map(([p, text]) => ({ path: p, bytes: Buffer.from(text, "utf8") }));

let dir: string;
/** The store's files per revision; a revision that is not here has none. */
let revisions: Map<string, StoredFile[]>;
const readFiles = vi.fn((skillId: string, revisionId: string) => {
  const files = skillId === SKILL ? revisions.get(revisionId) : undefined;
  return files ? { files } : null;
});

beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), "chosen-files-6966-")), "guide-skill");
  mkdirSync(path.join(dir, "references"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), ROUTER_B);
  writeFileSync(path.join(dir, "references", "guide.md"), "FILE-TEXT-B");
  writeFileSync(path.join(dir, "references", "added-later.md"), "ADDED-IN-B");
  store.head = { activeRevisionId: "rev-b", contentDigest: "digest-b", content: ROUTER_B };
  revisions = new Map([
    ["rev-a", stored({ "SKILL.md": ROUTER_A, "references/guide.md": "FILE-TEXT-A", "references/only-in-a.md": "ONLY-IN-A" })],
    ["rev-b", stored({ "SKILL.md": ROUTER_B, "references/guide.md": "STORED-TEXT-B" })],
  ]);
  store.chosenRouter = ROUTER_A;
  readFiles.mockClear();
  store.installedGet.mockImplementation(async (id: string) => ({
    id,
    name: "guide",
    slug: "guide-skill",
    description: "d",
    body: ROUTER_B,
    content: ROUTER_B,
    sourcePath: path.join(dir, "SKILL.md"),
  }));
});
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

type Reader = typeof readFiles | null;

async function asText(revisionId: string | null, reader: Reader = readFiles, budgetBytes?: number) {
  const set = await resolveInjectedSkillSet(
    { kind: "agent-run", agentId: "made-up-agent", runId: "run-1" },
    {
      authorizeAgentRun: async () => ({ ok: true, runOwnerUserId: null }),
      resolveDeclaredDependencySkills: async () => [],
      resolveRunRecommendedSkills: async () => [{ skillId: SKILL, ...(revisionId ? { revisionId } : {}) }],
    },
  );
  return deliverInjectedSkillsInline({
    set,
    readSkillRevisionFiles: reader ?? undefined,
    ...(budgetBytes ? { budgetBytes } : {}),
  });
}

/** The skill reader the hosted way mounts, as the delivery adapter builds it inside the pinned scope. */
async function mounted(revisionId: string | null, reader: Reader = readFiles): Promise<LlmShellTool> {
  const pins = new Map<string, string>(revisionId ? [[SKILL, revisionId]] : []);
  const [tool] = await withPinnedSkillRevisions(
    pins,
    () => buildSkillTools({ skillIds: [SKILL] }),
    reader ?? undefined,
  );
  return tool as LlmShellTool;
}
async function cat(tool: LlmShellTool, file: string) {
  const [out] = (await tool.execute!({ commands: [`cat /skills/guide-skill/${file}`] } as never)) as Array<{
    stdout: string;
    stderr: string;
  }>;
  return out!;
}
async function sandboxCopy(tool: LlmShellTool): Promise<Record<string, string>> {
  const files = await tool.stagedSkills![0]!.resolveFiles();
  return Object.fromEntries(files.map((f) => [f.path, f.content]));
}

describe("a chosen revision's files reach the model on every delivery", () => {
  it("instruction text carries the chosen revision's reference file, and none the revision does not have", async () => {
    const { systemContext } = await asText("rev-a");
    expect(systemContext).toContain("# Router A");
    expect(systemContext).toContain("FILE-TEXT-A");
    expect(systemContext).not.toContain("FILE-TEXT-B");
    expect(systemContext).not.toContain("ADDED-IN-B");
  });

  it("the skill reader reads the chosen revision's files, and none the revision does not have", async () => {
    const tool = await mounted("rev-a");
    expect((await cat(tool, "SKILL.md")).stdout).toBe(ROUTER_A);
    expect((await cat(tool, "references/guide.md")).stdout).toBe("FILE-TEXT-A");
    expect((await cat(tool, "references/only-in-a.md")).stdout).toBe("ONLY-IN-A");
    const later = await cat(tool, "references/added-later.md");
    expect(later.stdout).toBe("");
    expect(later.stderr).toContain("is not a file of the skill revision chosen for this run");
  });

  it("the sandbox copy is the chosen revision's file set", async () => {
    expect(await sandboxCopy(await mounted("rev-a"))).toEqual({
      "SKILL.md": ROUTER_A,
      "references/guide.md": "FILE-TEXT-A",
      "references/only-in-a.md": "ONLY-IN-A",
    });
  });

  it("a skill reader turned into instruction text carries the chosen revision's reference file", async () => {
    const { systemContext } = await inlineSkillReaderShells({ tools: [await mounted("rev-a")] });
    expect(systemContext).toContain("FILE-TEXT-A");
    expect(systemContext).not.toContain("FILE-TEXT-B");
  });

  it("the active revision, when it is the chosen one, is read from the store too, not from the folder", async () => {
    store.head = { activeRevisionId: "rev-a", contentDigest: "digest-a", content: ROUTER_A };
    expect((await asText("rev-a")).systemContext).toContain("FILE-TEXT-A");
  });

  it("a choice recorded by content takes the files of the revision its SKILL.md text is read from", async () => {
    const { systemContext } = await asText("content:digest-b");
    expect(systemContext).toContain("STORED-TEXT-B");
    expect(systemContext).not.toContain("FILE-TEXT-B");
  });

  it("a link that now stands in the folder does not decide what the skill reader gets", async () => {
    const outside = path.join(path.dirname(dir), "outside.md");
    writeFileSync(outside, "OUTSIDE");
    rmSync(path.join(dir, "references", "guide.md"));
    symlinkSync(outside, path.join(dir, "references", "guide.md"));
    expect((await cat(await mounted("rev-a"), "references/guide.md")).stdout).toBe("FILE-TEXT-A");
  });
});

const MIB = 1024 * 1024;

/** The skill holds exactly these files, as the chosen revision or as the folder of a followed skill. */
function skillHolds(way: "chosen" | "followed", files: Record<string, string>): string | null {
  if (way === "chosen") {
    store.chosenRouter = files["SKILL.md"]!;
    revisions.set("rev-a", stored(files));
    return "rev-a";
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  // The folder lists in name order, so SKILL.md comes late on every file system.
  const readdir = fsp.readdir.bind(fsp) as unknown as (...args: unknown[]) => Promise<Array<{ name: string }>>;
  vi.spyOn(fsp, "readdir").mockImplementation((async (...args: unknown[]) =>
    (await readdir(...args)).sort((a, b) => (a.name < b.name ? -1 : 1))) as never);
  store.installedGet.mockImplementation(async (id: string) => ({
    id,
    name: "guide",
    slug: "guide-skill",
    description: "d",
    body: files["SKILL.md"],
    content: files["SKILL.md"],
    sourcePath: path.join(dir, "SKILL.md"),
  }));
  return null;
}

// red-first-pin: chosen: a skill reader turned into text keeps SKILL.md at the limit of bytes
// red-first-pin: chosen: a skill reader turned into text keeps SKILL.md at the limit of files
// red-first-pin: followed: instruction text over its budget drops the whole skill by name, whatever the file is called
// red-first-pin: followed: the skill reader has no limit and reads both files
describe.each(["chosen", "followed"] as const)("SKILL.md comes first under a limit", (way) => {
  afterEach(() => void vi.restoreAllMocks());
  const ROUTER = "# Router\nRead `A.md`.\n";
  const FULL_A = { "A.md": "x".repeat(4 * MIB), "SKILL.md": ROUTER, "small.md": "y" };
  const MANY_A = {
    ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`A${String(i).padStart(3, "0")}.md`, "x"])),
    "SKILL.md": ROUTER,
  };

  it(`${way}: the sandbox copy counts the bytes of SKILL.md before those of A.md`, async () => {
    const copy = await sandboxCopy(await mounted(skillHolds(way, FULL_A)));
    expect(Object.keys(copy)).toEqual(["SKILL.md", "small.md"]);
    expect(copy["SKILL.md"]).toBe(ROUTER);
  });

  it(`${way}: the sandbox copy takes SKILL.md before the file limit is reached`, async () => {
    const copy = await sandboxCopy(await mounted(skillHolds(way, MANY_A)));
    expect(Object.keys(copy)).toHaveLength(128);
    expect(copy["SKILL.md"]).toBe(ROUTER);
  });

  it.each([
    ["bytes", FULL_A],
    ["files", MANY_A],
  ])(`${way}: a skill reader turned into text keeps SKILL.md at the limit of %s`, async (_limit, files) => {
    const { systemContext, dropped } = await inlineSkillReaderShells({ tools: [await mounted(skillHolds(way, files))] });
    expect(systemContext).toContain(ROUTER.trim());
    expect(dropped).toEqual([]);
  });

  it(`${way}: a SKILL.md over the byte limit stops the sandbox copy and names the skill and the limit`, async () => {
    const tool = await mounted(skillHolds(way, { "SKILL.md": "x".repeat(4 * MIB + 1), "small.md": "y" }));
    const failure = await sandboxCopy(tool).then(() => "delivered", (e: Error) => e.message);
    expect(failure).toContain(`The SKILL.md of the skill "${SKILL}"`);
    expect(failure).toContain(`at most ${4 * MIB} bytes`);
    // Turned into text, the skill is dropped by name, as every skill over the text budget is.
    const asReaderText = await inlineSkillReaderShells({ tools: [tool] });
    expect(asReaderText.dropped).toMatchObject([{ skillId: SKILL, reason: "inline_budget_exhausted" }]);
  });

  it(`${way}: instruction text over its budget drops the whole skill by name, whatever the file is called`, async () => {
    const pin = skillHolds(way, { "A.md": "x".repeat(480), "SKILL.md": ROUTER });
    const { systemContext, dropped } = await asText(pin, readFiles, 500);
    expect(systemContext).toBe("");
    expect(dropped).toMatchObject([{ skillId: SKILL, reason: "inline_budget_exhausted" }]);
  });

  it(`${way}: the skill reader has no limit and reads both files`, async () => {
    const tool = await mounted(skillHolds(way, FULL_A));
    expect((await cat(tool, "SKILL.md")).stdout).toBe(ROUTER);
    expect((await cat(tool, "A.md")).stdout).toHaveLength(4 * MIB);
  });
});

describe("the bounds hold for a chosen revision's files", () => {
  it("the sandbox copy keeps its file and byte bounds, and always SKILL.md", async () => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`A${String(i).padStart(3, "0")}.md`, "x"]));
    revisions.set("rev-a", stored({ "SKILL.md": ROUTER_A, ...many }));
    const capped = await sandboxCopy(await mounted("rev-a"));
    expect(Object.keys(capped)).toHaveLength(128);
    expect(capped["SKILL.md"]).toBe(ROUTER_A);

    revisions.set("rev-a", stored({ "SKILL.md": ROUTER_A, "big.md": "x".repeat(4 * 1024 * 1024), "small.md": "y" }));
    expect(Object.keys(await sandboxCopy(await mounted("rev-a")))).toEqual(["SKILL.md", "small.md"]);
  });

  it("a stored reference larger than the text budget drops the whole skill, as an installed one does", async () => {
    revisions.set("rev-a", stored({ "SKILL.md": ROUTER_A, "references/guide.md": "x".repeat(600) }));
    const { systemContext, dropped } = await asText("rev-a", readFiles, 500);
    expect(systemContext).toBe("");
    expect(dropped.map((d) => d.skillId)).toEqual([SKILL]);
  });
});

describe("a chosen revision whose files cannot be read stops the step", () => {
  const STOP = 'is pinned to revision "rev-a" for this run, and that revision cannot be delivered';
  const noFiles = () => void revisions.delete("rev-a");
  const storeFails = () =>
    void readFiles.mockImplementationOnce(() => {
      throw new Error("made-up store failure");
    });

  it.each([
    { reason: "the store keeps no files for it", breakStore: noFiles, reader: readFiles },
    { reason: "the revision's stored files could not be read", breakStore: storeFails, reader: readFiles },
    { reason: "this call was given no way to read the revision's stored files", breakStore: () => undefined, reader: null },
  ])("$reason", async ({ reason, breakStore, reader }) => {
    for (const deliver of [asText, mounted]) {
      breakStore();
      const failure = await deliver("rev-a", reader).then(
        () => "delivered",
        (e: Error) => e.message,
      );
      expect(failure, deliver.name).toContain(STOP);
      expect(failure, deliver.name).toContain(reason);
      // The store's own error text stays out of what the step answers.
      expect(failure).not.toContain("made-up store failure");
    }
  });
});

describe("a skill without a chosen revision is delivered as it stands now", () => {
  // red-first-pin: no pin at all: the current files, and the revision store is not read
  // red-first-pin: a choice recorded as unpinned: the current files, and the revision store is not read
  it.each([
    ["no pin at all", null],
    ["a choice recorded as unpinned", `unpinned:${SKILL}`],
  ])("%s: the current files, and the revision store is not read", async (_label, revisionId) => {
    expect((await asText(revisionId)).systemContext).toContain("FILE-TEXT-B");
    const tool = await mounted(revisionId);
    expect((await cat(tool, "references/guide.md")).stdout).toBe("FILE-TEXT-B");
    expect(await sandboxCopy(tool)).toEqual({
      "SKILL.md": ROUTER_B,
      "references/added-later.md": "ADDED-IN-B",
      "references/guide.md": "FILE-TEXT-B",
    });
    expect(readFiles).not.toHaveBeenCalled();
  });
});

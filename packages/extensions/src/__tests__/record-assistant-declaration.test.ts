// red-first-expect: recordExtensionAssistantDeclaration is not a function
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseAssistantDeclaration } from "@cinatra-ai/sdk-extensions/assistant-declaration";
import { recordExtensionAssistantDeclaration as record } from "../lifecycle-primitive";

const samplePackage = "@example-vendor/sample-assistant";
const declaration = parseAssistantDeclaration(
  {
    formatVersion: 1,
    assistant: {
      abiVersion: 1,
      displayName: "Sample",
      preferredTag: "sample",
      persona: "Answer questions.",
      skillBundle: ["sample-skill"],
      launch: { kind: "local" },
      delivery: { kind: "host-runtime" },
    },
  },
  { packageName: samplePackage },
)!;

vi.mock("server-only", () => ({}));
const { read, write } = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionById: read,
  _internalUpdateInstalledExtensionMetadata: write,
}));

const opts = { actor: { source: "test" }, reason: "test" };
const row = { id: "row", packageName: samplePackage, kind: "agent", status: "locked" };

describe("recordExtensionAssistantDeclaration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    read.mockResolvedValue(row);
    write.mockResolvedValue(row);
  });

  it("writes what the shared parser makes of the block, for the files just installed", async () => {
    const altered = {
      ...declaration,
      assistantConfig: { ...declaration.assistantConfig, persona: "Different" },
    };
    await record(row.id, { activeDigest: "files", declaration: altered }, opts);
    expect(write.mock.calls).toEqual([
      [row.id, { assistantDeclaration: declaration }, { installedFiles: "files" }],
    ]);
  });

  it("clears the declaration", async () => {
    await record(row.id, { activeDigest: "files", declaration: null }, opts);
    expect(write.mock.calls).toEqual([
      [row.id, { assistantDeclaration: null }, { installedFiles: "files" }],
    ]);
  });

  it.each([
    ["a package of another kind", { ...row, kind: "skill" }, declaration, "INVALID_INPUT"],
    ["a malformed block", row,
      { ...declaration, block: { ...declaration.block, preferredTag: "bad tag" } }, "INVALID_INPUT"],
    ["an unknown record", null, null, "EXT_NOT_FOUND"],
  ])("refuses %s", async (_name, stored, given, code) => {
    read.mockResolvedValue(stored);
    await expect(record(row.id, { activeDigest: "files", declaration: given }, opts)).rejects.toMatchObject({ code });
    expect(write).not.toHaveBeenCalled();
  });
});

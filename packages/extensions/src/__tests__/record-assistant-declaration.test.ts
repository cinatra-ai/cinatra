// red-first-expect: recordExtensionAssistantDeclaration is not a function
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordExtensionAssistantDeclaration as record } from "../lifecycle-primitive";
import { parseAssistantDeclaration } from "@cinatra-ai/sdk-extensions/assistant-declaration";

const samplePackage = "@example-vendor/sample-assistant";
const sampleConfig = {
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
};
const sampleDeclaration = parseAssistantDeclaration(sampleConfig, { packageName: samplePackage })!;

vi.mock("server-only", () => ({}));
const { read, write } = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionById: read,
  _internalUpdateInstalledExtensionMetadata: write,
  _internalInsertInstalledExtension: vi.fn(),
  _internalDeleteInstalledExtension: vi.fn(),
  _internalUpdateInstalledExtensionSource: vi.fn(),
  _internalUpdateInstalledExtensionStatus: vi.fn(),
  _internalReanchorInstallRowAtomic: vi.fn(),
}));

const opts = { actor: { source: "test" }, reason: "test", liveOnly: true };
const row = { id: "row", packageName: samplePackage, kind: "agent", status: "locked" };

describe("recordExtensionAssistantDeclaration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    read.mockResolvedValue(row);
    write.mockResolvedValue(row);
  });

  it("writes only the SDK projection, ignoring a supplied sidecar", async () => {
    await record(row.id, {
      ...sampleDeclaration,
      assistantConfig: { ...sampleDeclaration.assistantConfig, persona: "Different" },
    }, opts);
    expect(write).toHaveBeenCalledWith(row.id, { assistantDeclaration: sampleDeclaration }, expect.objectContaining({ liveOnly: true }));
  });

  it("clears the declaration", async () => {
    await record(row.id, null, opts);
    expect(write).toHaveBeenCalledWith(row.id, { assistantDeclaration: null }, expect.objectContaining({ liveOnly: true }));
  });

  it("refuses a different kind", async () => {
    read.mockResolvedValue({ ...row, kind: "skill" });
    await expect(record(row.id, sampleDeclaration, opts)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(write).not.toHaveBeenCalled();
  });

  it("refuses a malformed block", async () => {
    const block = { ...sampleDeclaration.block, preferredTag: "bad tag" };
    await expect(record(row.id, { ...sampleDeclaration, block }, opts)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(write).not.toHaveBeenCalled();
  });

  it("refuses an unknown id", async () => {
    read.mockResolvedValue(null);
    await expect(record(row.id, null, opts)).rejects.toMatchObject({ code: "EXT_NOT_FOUND" });
    expect(write).not.toHaveBeenCalled();
  });
});

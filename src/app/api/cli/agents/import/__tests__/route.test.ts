import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#7068: a compressed member was taken for its own content. The archive
// reader is the real one here.
const { importAgentTemplate } = vi.hoisted(() => ({ importAgentTemplate: vi.fn() }));
vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/cli-api/agent-transfer", () => ({ importAgentTemplate }));

import { createZipBuffer } from "@/lib/cli-api/zip";
import { POST } from "../route";

const archive = () =>
  createZipBuffer([
    { name: "agent.json", content: JSON.stringify({ formatVersion: 1 }) },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
    { name: "notes.md", content: "Notes" },
  ]);
const send = (zip: Buffer) =>
  POST(new Request("http://localhost/api/cli/agents/import", { method: "POST", body: new Uint8Array(zip) }));

describe("POST /api/cli/agents/import", () => {
  beforeEach(() => {
    importAgentTemplate.mockReset().mockResolvedValue({ id: "t-1", name: "Agent" });
  });

  it("answers a compressed member with 400 and its name, and inserts nothing", async () => {
    const zip = archive();
    zip.writeUInt16LE(8, zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
    const response = await send(zip);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      'Invalid archive: "notes.md" is compressed (method 8, deflate). Only files that are stored without compression can be read. Create the archive again without compression.',
    );
    expect(importAgentTemplate).not.toHaveBeenCalled();
  });

  // red-first-pin: imports the same archive without compression as before
  it("imports the same archive without compression as before", async () => {
    expect((await send(archive())).status).toBe(201);
    expect(importAgentTemplate).toHaveBeenCalledTimes(1);
  });
});

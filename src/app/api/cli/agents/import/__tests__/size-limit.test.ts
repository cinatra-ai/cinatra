import { beforeEach, describe, expect, it, vi } from "vitest";

// The size limit of the CLI agent import (cinatra#7212): the refusal names the
// limit, and a body declared too large is refused before it is read.

const importAgentTemplate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/cli-api/route-guard", () => ({
  authorizeCliRequest: async () => ({ ok: true }),
}));
vi.mock("@/lib/cli-api/agent-transfer", () => ({ importAgentTemplate }));

import { POST } from "../route";

const MIB = 1024 * 1024;

function request(body: Uint8Array<ArrayBuffer>, declared?: number): Request {
  return new Request("http://localhost:3000/api/cli/agents/import", {
    method: "POST",
    headers: declared === undefined ? {} : { "content-length": String(declared) },
    body,
  });
}

describe("POST /api/cli/agents/import, size limit", () => {
  beforeEach(() => importAgentTemplate.mockReset());

  it("refuses a declared length above the limit without reading the body", async () => {
    const tooLarge = request(new Uint8Array(1), 9 * MIB);
    const answer = await POST(tooLarge);
    expect(answer.status).toBe(413);
    expect((await answer.json()).error).toBe("The file is larger than the 8 MB limit.");
    expect(tooLarge.bodyUsed).toBe(false);
  });

  it("refuses a body above the limit that declares no length", async () => {
    const answer = await POST(request(new Uint8Array(8 * MIB + 1)));
    expect(answer.status).toBe(413);
    expect((await answer.json()).error).toBe("The file is larger than the 8 MB limit.");
    expect(importAgentTemplate).not.toHaveBeenCalled();
  });

  it("does not refuse a body of exactly the limit for its size", async () => {
    const answer = await POST(request(new Uint8Array(8 * MIB)));
    expect(answer.status).toBe(400);
  });
});

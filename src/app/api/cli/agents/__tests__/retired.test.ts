// cinatra#4920: the command-line agent transfer is retired. Both addresses
// answer 410 with the sentence a released command-line tool prints, and they
// neither authenticate, nor read the request, nor reach the database.
import { beforeEach, describe, expect, it, vi } from "vitest";

const authorize = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: authorize }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthPool: { query, connect: query } }));

import * as exportRoute from "../export/route";
import * as importRoute from "../import/route";

beforeEach(() => {
  vi.clearAllMocks();
  // An admitted platform admin: the refusal does not depend on the caller.
  authorize.mockResolvedValue({ ok: true, actor: { userId: "u1", isPlatformAdmin: true } });
  query.mockResolvedValue({ rows: [] });
});

const call = (handler: (request: Request) => Promise<Response>, request: Request) => handler(request);

describe("the retired command-line agent transfer", () => {
  it("answers 410 to an export and names the agent_export tool", async () => {
    const res = await call(
      exportRoute.GET as (request: Request) => Promise<Response>,
      new Request("http://localhost:3000/api/cli/agents/export?query=x"),
    );
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: expect.stringContaining("agent_export") });
    expect(authorize).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("answers 410 to an import, names the agent_import tool and leaves the body unread", async () => {
    const request = new Request("http://localhost:3000/api/cli/agents/import", {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    });
    const res = await call(importRoute.POST as (request: Request) => Promise<Response>, request);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: expect.stringContaining("agent_import") });
    expect(request.bodyUsed).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});

/**
 * The admin appearance route (cinatra#4730): GET and PUT of the management
 * record, admin only, the validator as the only road, 422 with every refusal.
 *
 *   pnpm exec vitest run src/app/api/admin/appearance/__tests__/route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorContext } from "@/lib/authz/actor-context";

const getActorContext = vi.fn<() => Promise<ActorContext | undefined>>();
const logAuditEventStrict = vi.fn();
const store = new Map<string, unknown>();

vi.mock("@/lib/auth-session", () => ({
  getActorContext: () => getActorContext(),
}));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEventStrict: (input: unknown) => logAuditEventStrict(input),
}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => (store.has(key) ? store.get(key) : fallback),
  writeConnectorConfigToDatabase: (key: string, value: unknown) => {
    store.set(key, value);
  },
  deleteConnectorConfig: (key: string) => {
    store.delete(key);
  },
}));

type Route = typeof import("../route");

/** The route, loaded inside a test: where the route module does not exist
 *  yet, the file still loads and the test fails by an assertion that names
 *  the route. */
async function route(): Promise<Route> {
  let loaded: Route | null = null;
  let reason = "";
  try {
    loaded = await import("../route");
  } catch (err) {
    reason = ` (${String(err)})`;
  }
  expect(loaded, `src/app/api/admin/appearance/route.ts exists${reason}`).not.toBeNull();
  return loaded!;
}
const DELETE = async (...args: Parameters<Route["DELETE"]>) => (await route()).DELETE(...args);
const GET = async (...args: Parameters<Route["GET"]>) => (await route()).GET(...args);
const PUT = async (...args: Parameters<Route["PUT"]>) => (await route()).PUT(...args);

const admin: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-admin",
  authSource: "route",
  policyVersion: "test",
  platformRole: "platform_admin",
  organizationId: "org-1",
} as unknown as ActorContext;

const member: ActorContext = { ...admin, principalId: "user-member", platformRole: "member" } as unknown as ActorContext;

const put = (body: unknown, origin = "http://localhost:3000") =>
  PUT(
    new Request("http://localhost:3000/api/admin/appearance", {
      method: "PUT",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  store.clear();
  getActorContext.mockReset();
  logAuditEventStrict.mockReset();
  logAuditEventStrict.mockResolvedValue({ id: "audit-1" });
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET", () => {
  it("is 401 signed out and 403 for a non-admin: only admins read the record", async () => {
    getActorContext.mockResolvedValue(undefined);
    expect((await GET()).status).toBe(401);
    getActorContext.mockResolvedValue(member);
    expect((await GET()).status).toBe(403);
  });

  it("returns the empty set on the default pack, neutral, and its measurements when nothing is stored", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await GET();
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.set).toEqual({ pack: "neutral", overrides: { shared: {}, light: {}, dark: {} }, branding: {} });
    expect(json.measurements.length).toBeGreaterThan(50);
  });
});

describe("PUT", () => {
  it("stores a valid set after the audit and returns it", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await put({ set: { overrides: { light: { "--primary": "#2559c9" } }, branding: { name: "Nordlicht" } } });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.set.overrides.light["--primary"]).toBe("#2559c9");
    expect(json.set.branding.name).toBe("Nordlicht");
    expect(store.get("instance_appearance")).toEqual({ ...json.set, tokenNames: 5 });
    expect(logAuditEventStrict).toHaveBeenCalledTimes(1);
    expect(logAuditEventStrict.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        operation: "settings.appearance.update",
        resourceId: "instance_appearance",
        actorPrincipalId: "user-admin",
        metadata: expect.objectContaining({ tokens: { shared: [], light: ["--primary"], dark: [] } }),
      }),
    );
  });

  it("answers 422 with every refusal and stores nothing", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await put({ set: { overrides: { light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee" } } } });
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(json.refusals.length).toBeGreaterThan(2);
    expect(json.refusals[0]).toEqual(
      expect.objectContaining({ rule: expect.any(String), token: expect.any(String), message: expect.any(String) }),
    );
    expect(store.has("instance_appearance")).toBe(false);
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("refuses the same write in expert mode: expert admits tokens, never skips a floor", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await put({ expert: true, set: { overrides: { light: { "--muted-foreground": "#c0c0c0" } } } });
    expect(response.status).toBe(422);
    expect(store.has("instance_appearance")).toBe(false);
  });

  it("stores the favicon and the dark logos, and answers 422 for one the slot cannot load", async () => {
    getActorContext.mockResolvedValue(admin);
    const branding = {
      name: "Nordlicht",
      faviconUrl: "/branding/favicon.svg",
      darkMarkUrl: "https://cdn.example.test/mark-dark.svg",
      darkWordmarkUrl: "https://cdn.example.test/wordmark-dark.svg",
    };
    const response = await put({ set: { branding } });
    expect(response.status).toBe(200);
    expect((await response.json()).set.branding).toEqual(branding);
    expect((store.get("instance_appearance") as { branding: unknown }).branding).toEqual(branding);

    const refused = await put({ set: { branding: { faviconUrl: "http://cdn.example.test/favicon.ico" } } });
    expect(refused.status).toBe(422);
    expect((await refused.json()).refusals[0]).toEqual(
      expect.objectContaining({ rule: "branding", token: "faviconUrl", message: "branding.faviconUrl must be https or a path on this instance" }),
    );
    expect((store.get("instance_appearance") as { branding: unknown }).branding).toEqual(branding);
  });

  it("refuses an unknown token name with 422", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await put({ set: { overrides: { shared: { "--brand-gold": "#9c7434" } } } });
    expect(response.status).toBe(422);
    expect((await response.json()).refusals[0].rule).toBe("unknown-token");
  });

  it("is 401 signed out, 403 for a non-admin, and writes nothing in either case", async () => {
    getActorContext.mockResolvedValue(undefined);
    expect((await put({ set: {} })).status).toBe(401);
    getActorContext.mockResolvedValue(member);
    expect((await put({ set: {} })).status).toBe(403);
    expect(store.size).toBe(0);
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin request before anything runs", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getActorContext.mockResolvedValue(admin);
    const response = await put({ set: {} }, "https://evil.example.test");
    expect(response.status).toBe(403);
    expect(getActorContext).not.toHaveBeenCalled();
  });

  it("is 400 for a body without a set, and 503 when the audit fails (no write)", async () => {
    getActorContext.mockResolvedValue(admin);
    expect((await put({ overrides: {} })).status).toBe(400);
    logAuditEventStrict.mockRejectedValue(new Error("down"));
    const response = await put({ set: { branding: { name: "Nordlicht" } } });
    expect(response.status).toBe(503);
    expect(store.size).toBe(0);
  });
});

describe("DELETE", () => {
  it("resets the record for an admin and refuses a member", async () => {
    store.set("instance_appearance", { pack: "retro", overrides: {}, branding: { name: "Nordlicht" } });
    const request = () =>
      new Request("http://localhost:3000/api/admin/appearance", { method: "DELETE", headers: { origin: "http://localhost:3000" } });
    getActorContext.mockResolvedValue(member);
    expect((await DELETE(request())).status).toBe(403);
    expect(store.size).toBe(1);
    getActorContext.mockResolvedValue(admin);
    expect((await DELETE(request())).status).toBe(200);
    expect(store.size).toBe(0);
    expect(logAuditEventStrict).toHaveBeenCalledTimes(1);
  });
});

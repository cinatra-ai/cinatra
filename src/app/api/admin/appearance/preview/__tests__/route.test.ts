/**
 * The theme builder's preview road (cinatra#4731): derive or measure a
 * candidate with the save road's validator, store nothing, admin only.
 *
 *   pnpm exec vitest run src/app/api/admin/appearance/preview/__tests__/route.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorContext } from "@/lib/authz/actor-context";

const getActorContext = vi.fn<() => Promise<ActorContext | undefined>>();
const logAuditEventStrict = vi.fn();
const writeConnectorConfigToDatabase = vi.fn();

vi.mock("@/lib/auth-session", () => ({
  getActorContext: () => getActorContext(),
}));
vi.mock("@/lib/authz/audit", () => ({
  logAuditEventStrict: (input: unknown) => logAuditEventStrict(input),
}));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: () => null,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => writeConnectorConfigToDatabase(key, value),
  deleteConnectorConfig: () => undefined,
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
  expect(loaded, `src/app/api/admin/appearance/preview/route.ts exists${reason}`).not.toBeNull();
  return loaded!;
}
const POST = async (...args: Parameters<Route["POST"]>) => (await route()).POST(...args);
import { validateOperatorTheme } from "@/lib/theme/validate-overrides";

const admin: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-admin",
  authSource: "route",
  policyVersion: "test",
  platformRole: "platform_admin",
  organizationId: "org-1",
} as unknown as ActorContext;

const member: ActorContext = { ...admin, principalId: "user-member", platformRole: "member" } as unknown as ActorContext;

const post = (body: unknown, origin = "http://localhost:3000") =>
  POST(
    new Request("http://localhost:3000/api/admin/appearance/preview", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

beforeEach(() => {
  getActorContext.mockReset();
  logAuditEventStrict.mockReset();
  writeConnectorConfigToDatabase.mockReset();
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/admin/appearance/preview", () => {
  it("is 401 signed out and 403 for a non-admin, like the save road", async () => {
    getActorContext.mockResolvedValue(undefined);
    expect((await post({ brand: { accent: "#2559c9" } })).status).toBe(401);
    getActorContext.mockResolvedValue(member);
    expect((await post({ brand: { accent: "#2559c9" } })).status).toBe(403);
  });

  it("rejects a cross-origin request before anything runs", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getActorContext.mockResolvedValue(admin);
    expect((await post({ brand: { accent: "#2559c9" } }, "https://evil.example.test")).status).toBe(403);
    expect(getActorContext).not.toHaveBeenCalled();
  });

  it("is 400 for a body that is not the envelope", async () => {
    getActorContext.mockResolvedValue(admin);
    expect((await post("not json")).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ brand: { accent: "#2559c9" }, set: {} })).status).toBe(400);
    expect((await post([1])).status).toBe(400);
  });

  it("derives a passing diff from brand inputs and stores nothing", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await post({ pack: "retro", brand: { accent: "#f59e0b", radiusStep: 3 } });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.ok).toBe(true);
    expect(json.set.pack).toBe("retro");
    expect(json.refusals).toEqual([]);
    expect(json.set.overrides.light["--primary"]).toBe("#a66900");
    expect(json.set.overrides.shared["--radius"]).toBe("0.75rem");
    expect(json.adjustments.length).toBe(3);
    expect(json.inputs).toEqual({ accent: "#f59e0b", radiusStep: 3 });
    expect(json.measurements.length).toBeGreaterThan(50);
    // The derived set is exactly what the save road would accept.
    expect(validateOperatorTheme(json.set).ok).toBe(true);
    expect(writeConnectorConfigToDatabase).not.toHaveBeenCalled();
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("derives over the default pack, neutral, when the body names no pack and nothing is stored (cinatra#4728)", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await post({ brand: { accent: "#2559c9" } });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.set.pack).toBe("neutral");
    expect(json.refusals).toEqual([]);
    expect(validateOperatorTheme(json.set).ok).toBe(true);
  });

  it("names a brand input that is not a colour at its field", async () => {
    getActorContext.mockResolvedValue(admin);
    const response = await post({ brand: { accent: "blue" } });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.ok).toBe(false);
    expect(json.set).toBeNull();
    expect(json.problems).toEqual([{ field: "accent", message: "not a colour in hex, rgb(a) or oklch notation" }]);
  });

  it("measures a hand-edited candidate with the save road's validator and returns every refusal", async () => {
    getActorContext.mockResolvedValue(admin);
    const failing = { overrides: { light: { "--muted-foreground": "#c0c0c0", "--ring": "#eeeeee" } } };
    const response = await post({ set: failing });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.ok).toBe(false);
    expect(json.set).toBeNull();
    expect(json.refusals.length).toBeGreaterThan(2);
    expect(json.refusals).toEqual(validateOperatorTheme(failing).refusals);
    expect(json.measurements.length).toBeGreaterThan(50);
    expect(writeConnectorConfigToDatabase).not.toHaveBeenCalled();

    const passing = await post({ set: { overrides: { light: { "--primary": "#2559c9" } } } });
    const ok = await passing.json();
    expect(ok.ok).toBe(true);
    expect(ok.set.overrides.light["--primary"]).toBe("#2559c9");
  });

  it("runs expert mode through the same floors: a shadow is admitted, a failing ink is still refused", async () => {
    getActorContext.mockResolvedValue(admin);
    const shadow = { overrides: { shared: { "--cinatra-shadow-soft": "0 1px 2px rgba(0, 0, 0, 0.2)" } } };
    expect((await (await post({ set: shadow })).json()).ok).toBe(false);
    expect((await (await post({ set: shadow, expert: true })).json()).ok).toBe(true);
    const ink = { overrides: { light: { "--muted-foreground": "#c0c0c0" } } };
    expect((await (await post({ set: ink, expert: true })).json()).ok).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorContext } from "@/lib/authz/actor-context";

// ---------------------------------------------------------------------------
// Route-handler regression test for the first-class chat-capture ("autosave")
// config route on the assistants surface (cinatra#1218):
// GET/PATCH /api/assistants/autosave. The authz kernel runs for real; the
// session, the skill-autosave store, and the audit sink are mocked. Asserts the
// SAME gate as the legacy /api/chat/autosave: GET needs a session (401), PATCH
// admin arm is platform-admin only (401/403), cross-origin -> 403 before auth,
// audit-fail -> 503, and the self arm writes only the caller's own preference.
// ---------------------------------------------------------------------------

const getActorContext = vi.fn<() => Promise<ActorContext | undefined>>();
const writeSkillAutosaveConfig = vi.fn();
const logAuditEventStrict = vi.fn();
const writeSkillAutosaveUserPref = vi.fn();
const readSkillAutosaveConfig = vi.fn(() => ({
  enabled: false,
  userCanConfigure: false,
  userCanSeeIndicator: true,
}));
const readSkillAutosaveUserPref = vi.fn((_userId?: string) => ({
  chatCaptureEnabled: null as boolean | null,
}));

/** Both values with one awaited read (cinatra#9008). */
const readSkillAutosaveForUser = vi.fn(async (userId: string) => ({
  config: readSkillAutosaveConfig(),
  userPref: readSkillAutosaveUserPref(userId),
}));

vi.mock("@/lib/auth-session", () => ({
  getActorContext: () => getActorContext(),
}));
vi.mock("@/lib/skill-autosave", () => ({
  readSkillAutosaveConfig: () => readSkillAutosaveConfig(),
  writeSkillAutosaveConfig: (...a: unknown[]) => writeSkillAutosaveConfig(...a),
  readSkillAutosaveUserPref: (...a: unknown[]) => readSkillAutosaveUserPref(...(a as [string])),
  readSkillAutosaveForUser: (userId: string) => readSkillAutosaveForUser(userId),
  writeSkillAutosaveUserPref: (...a: unknown[]) => writeSkillAutosaveUserPref(...a),
}));
vi.mock("@/lib/authz/audit", async () => {
  const actual = await vi.importActual<typeof import("@/lib/authz/audit")>("@/lib/authz/audit");
  return { ...actual, logAuditEventStrict: (i: unknown) => logAuditEventStrict(i) };
});

const ENDPOINT = "https://app.test/api/assistants/autosave";

function platformAdmin(): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "admin-1",
    organizationId: "org-1",
    platformRole: "platform_admin",
    orgRole: "member",
    authSource: "ui",
    policyVersion: "v2",
  };
}
function orgAdmin(): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "user-2",
    organizationId: "org-1",
    platformRole: "member",
    orgRole: "org_admin",
    authSource: "ui",
    policyVersion: "v2",
  };
}

function patchReq(bodyObj: unknown, headers: Record<string, string> = {}): Request {
  return new Request(ENDPOINT, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(bodyObj),
  });
}

/**
 * A COOKIE-SESSION GET — no widget headers, so the route's cinatra#2683 branch
 * discriminant is absent and every check below reads the first-party path,
 * exactly as it did before the widget branch existed.
 */
const cookieGet = () => new Request("https://app.test/api/assistants/autosave");

describe("assistants/autosave route handler (chat-capture config gate)", () => {
  beforeEach(() => {
    logAuditEventStrict.mockResolvedValue({ id: "audit-1" });
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("GET 401 when unauthenticated", async () => {
    getActorContext.mockResolvedValue(undefined);
    const { GET } = await import("../route");
    const res = await GET(cookieGet());
    expect(res.status).toBe(401);
  });

  it("GET 200 for any authenticated actor", async () => {
    getActorContext.mockResolvedValue(orgAdmin());
    const { GET } = await import("../route");
    const res = await GET(cookieGet());
    expect(res.status).toBe(200);
  });

  it("PATCH 401 when unauthenticated — config never written", async () => {
    getActorContext.mockResolvedValue(undefined);
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ enabled: true }));
    expect(res.status).toBe(401);
    expect(writeSkillAutosaveConfig).not.toHaveBeenCalled();
  });

  it("PATCH 403 for a non-platform actor (org_admin) — config never written", async () => {
    getActorContext.mockResolvedValue(orgAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ enabled: true }));
    expect(res.status).toBe(403);
    expect(writeSkillAutosaveConfig).not.toHaveBeenCalled();
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("PATCH 403 cross-origin before auth runs — config never written", async () => {
    getActorContext.mockResolvedValue(platformAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ enabled: true }, { origin: "https://evil.test" }));
    expect(res.status).toBe(403);
    expect(getActorContext).not.toHaveBeenCalled();
    expect(writeSkillAutosaveConfig).not.toHaveBeenCalled();
  });

  it("PATCH platform admin — audited, then config written", async () => {
    getActorContext.mockResolvedValue(platformAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ enabled: true }));
    expect(res.status).toBe(200);
    expect(logAuditEventStrict).toHaveBeenCalledTimes(1);
    expect(writeSkillAutosaveConfig).toHaveBeenCalledWith({ enabled: true });
  });

  it("PATCH 503 when the pre-write audit fails — config never written", async () => {
    getActorContext.mockResolvedValue(platformAdmin());
    logAuditEventStrict.mockRejectedValueOnce(new Error("db down"));
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ enabled: true }));
    expect(res.status).toBe(503);
    expect(writeSkillAutosaveConfig).not.toHaveBeenCalled();
  });

  it("GET carries the caller's own userChatCaptureEnabled", async () => {
    getActorContext.mockResolvedValue(orgAdmin());
    readSkillAutosaveUserPref.mockReturnValueOnce({ chatCaptureEnabled: false });
    const { GET } = await import("../route");
    const res = await GET(cookieGet());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userChatCaptureEnabled: boolean | null };
    expect(body.userChatCaptureEnabled).toBe(false);
    expect(readSkillAutosaveForUser.mock.calls).toEqual([["user-2"]]);
  });

  it("PATCH self arm 403 for a non-admin while userCanConfigure is off — pref never written", async () => {
    getActorContext.mockResolvedValue(orgAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ userChatCaptureEnabled: false }));
    expect(res.status).toBe(403);
    expect(writeSkillAutosaveUserPref).not.toHaveBeenCalled();
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("PATCH self arm allows a platform admin; null resets to follow-default", async () => {
    getActorContext.mockResolvedValue(platformAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({ userChatCaptureEnabled: null }));
    expect(res.status).toBe(200);
    expect(writeSkillAutosaveUserPref).toHaveBeenCalledWith("admin-1", {
      chatCaptureEnabled: null,
    });
  });

  it("PATCH without either arm stays a read — nothing written, nothing audited", async () => {
    getActorContext.mockResolvedValue(platformAdmin());
    const { PATCH } = await import("../route");
    const res = await PATCH(patchReq({}));
    expect(res.status).toBe(200);
    expect(writeSkillAutosaveConfig).not.toHaveBeenCalled();
    expect(writeSkillAutosaveUserPref).not.toHaveBeenCalled();
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });
});

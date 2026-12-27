import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Page from "../page";
import { approveConnectAction, denyConnectAction } from "../actions";
import {
  issueAuthorizationCode, issueConsentCsrfToken, mintInstallCode, validateAuthorizeParams,
} from "@/lib/connect-provisioning";

const session = {
  user: { id: "test-user", role: "user" },
  session: { id: "test-session", activeOrganizationId: "test-org" },
};
let orgRole = "member";
const storedAdmin = vi.fn();
const insert = vi.fn();
const audit = vi.fn();
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => session,
  resolveOrgRoleForSession: async () => orgRole,
  isPlatformAdmin: () => session.user.role === "admin",
}));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: (id: string) => storedAdmin(id),
}));
vi.mock("@/lib/connect-sites-store", () => ({
  sweepExpiredAuthorizationCodes: () => 0,
  insertAuthorizationCode: (row: unknown) => insert(row),
}));
vi.mock("@/lib/instance-identity-store", () => ({}));
vi.mock("@/lib/webhook-secret-service", () => ({}));
vi.mock("@/lib/connect-audit", () => ({
  emitConnectAudit: (...args: unknown[]) => audit(...args),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(url); },
}));
vi.mock("@/components/layout/main", () => ({ Main: "main" }));
vi.mock("@/components/page-header", () => ({ PageHeader: "header" }));
vi.mock("@/components/page-content", () => ({ PageContent: "section" }));

const request = {
  client: "wordpress",
  widget_origin: "https://site.test",
  redirect_uri: "https://site.test/wp-admin/admin-post.php?action=cinatra_connect_callback",
  state: "test-state",
  scope: "connector:provision",
  code_challenge: "x".repeat(43),
  code_challenge_method: "S256",
};
const refusal = "Only a workspace administrator can connect WordPress to this Cinatra instance. Ask an administrator to complete the connection.";
const page = (over: Partial<typeof request> = {}) => Page({ searchParams: Promise.resolve({ ...request, ...over }) });
const install = () => mintInstallCode({
  adminUserId: session.user.id, client: "wordpress", widgetOrigin: request.widget_origin,
});

function grant() {
  const validated = validateAuthorizeParams(request);
  if (!validated.ok) throw new Error(validated.reason);
  const form = new FormData();
  for (const [key, value] of Object.entries(request)) form.set(key, value);
  form.set("consent_csrf", issueConsentCsrfToken({
    sessionId: session.session.id, requestId: validated.params.requestId,
  }));
  return { form, params: validated.params };
}

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "test-placeholder");
  vi.clearAllMocks();
  insert.mockReturnValue("not_authorized");
  session.user.role = "user";
  orgRole = "member";
  storedAdmin.mockResolvedValue(false);
});
afterEach(() => { vi.unstubAllEnvs(); });

it.each(["member", "org_admin", "org_owner"])("refuses %s even with valid consent", async (role) => {
  orgRole = role;
  expect((await page()).props).toMatchObject({ message: refusal });
  const { form, params } = grant();
  await expect(approveConnectAction(form)).rejects.toThrow("/not-authorized");
  await expect(denyConnectAction(form)).rejects.toThrow("/not-authorized");
  expect(await issueAuthorizationCode({ params, adminUserId: session.user.id })).toEqual({
    ok: false, reason: "not_authorized",
  });
  expect(await install()).toEqual({ ok: false, reason: "not_authorized" });
  // The page and the action refuse before the store; the two functions pass on its refusal.
  expect(insert).toHaveBeenCalledTimes(2);
  expect(audit).toHaveBeenCalledWith("authorize_denied", expect.objectContaining({ actor: session.user.id }));
});

it("names no application while the request is not checked", async () => {
  expect((await page({ client: "unknown" })).props.message).toBe(
    "This connection request is invalid. Open the settings of the application you came from and click Connect again.",
  );
});

it("names the application in the warning before Approve", async () => {
  storedAdmin.mockResolvedValue(true);
  const text = (node: unknown): string => Array.isArray(node) ? node.map(text).join("")
    : typeof node === "string" ? node
    : text((node as { props?: { children?: unknown } } | null)?.props?.children ?? "");
  expect(text(await page()).replace(/\s+/g, " ")).toContain(
    "Only approve if you just clicked Connect in your own WordPress. Approving sends WordPress a credential for this Cinatra instance.",
  );
});

it("allows a stored workspace administrator even before the session refreshes", async () => {
  storedAdmin.mockResolvedValue(true);
  insert.mockReturnValue("stored");
  await page();
  expect(audit).toHaveBeenCalledWith("authorize_viewed", expect.anything());
  await expect(approveConnectAction(grant().form)).rejects.toThrow(/code=/);
  expect((await install()).ok).toBe(true);
  expect(insert).toHaveBeenCalledTimes(2);
  expect(storedAdmin).toHaveBeenCalledWith(session.user.id);
});

it.each([false, true])("rechecks demotion after the page, including at the write (passed action gate %s)", async (late) => {
  session.user.role = "admin";
  storedAdmin.mockResolvedValueOnce(true);
  await page();
  expect(audit).toHaveBeenCalledWith("authorize_viewed", expect.anything());
  if (late) storedAdmin.mockResolvedValueOnce(true);
  await expect(approveConnectAction(grant().form)).rejects.toThrow("/not-authorized");
  expect(audit).toHaveBeenCalledWith("authorize_denied", expect.objectContaining({ reason: "not_authorized" }));
  expect(insert).toHaveBeenCalledTimes(late ? 1 : 0);
});

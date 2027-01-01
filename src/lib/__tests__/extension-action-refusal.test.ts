// What the route of the named UI actions answers when the host's guard refuses inside a
// handler. The guard and the redirect are the real ones; the session and the policy's
// decision are stand-ins.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redirect } from "next/navigation";
import { requireExtensionAction, type ExtensionActionMode } from "@cinatra-ai/sdk-extensions";
import { enforceConnectorActionPolicy } from "@/lib/connector-policy";
import { dispatchExtensionUiAction } from "@/lib/extension-action-dispatch";

const { session } = vi.hoisted(() => ({ session: { actor: null as unknown } }));
vi.mock("@/lib/auth-session", () => ({
  getActorContext: async () => session.actor,
  signInRedirectTarget: async () => "/sign-in?next=%2Fconnectors",
}));
vi.mock("@/lib/connector-policy", () => ({ enforceConnectorActionPolicy: vi.fn() }));
await import("@/lib/register-extension-action-guard");

const PACKAGE = "@example-org/made-up-connector";
const PERSON = { principalId: "made-up-person" };
const after = vi.fn();

beforeEach(() => {
  session.actor = PERSON;
  after.mockClear();
  vi.mocked(enforceConnectorActionPolicy).mockReset();
});

const refuses = () => vi.mocked(enforceConnectorActionPolicy).mockReturnValue({ allowed: false, reason: "manage_requires_admin" } as ReturnType<typeof enforceConnectorActionPolicy>);
const allows = () => vi.mocked(enforceConnectorActionPolicy).mockReturnValue({ allowed: true, visibility: "admin" } as ReturnType<typeof enforceConnectorActionPolicy>);

const guarded = (mode?: ExtensionActionMode) => async () => {
  await requireExtensionAction(PACKAGE, mode);
  after();
  return "done";
};

type Dispatch = typeof dispatchExtensionUiAction;
const answer = (handler: () => Promise<unknown>, dispatch: Dispatch = dispatchExtensionUiAction, isDefault = true) =>
  dispatch({ installId: "i", actionId: "save", input: {}, actor: PERSON }, {
    resolveInstall: async () => ({ packageName: PACKAGE, status: "active", isDefault, version: "1.0.0" }),
    authorize: async () => true,
    resolveAction: () => (isDefault ? { packageName: PACKAGE, id: "save", handler } : null),
    resolveVersionedAction: () => ({ kind: "serve", handler }),
  });

const CHANGE = { status: 403, error: "You do not have permission to change this connector." };

describe("the guard refuses inside a named UI action", () => {
  it("answers 403 for a person who may not change the connector, and nothing after the refusal runs", async () => {
    refuses();
    expect(await answer(guarded("manage"))).toEqual(CHANGE);
    expect(await answer(guarded())).toEqual(CHANGE);
    expect(await answer(guarded("manage"), dispatchExtensionUiAction, false)).toEqual(CHANGE);
    expect(after).not.toHaveBeenCalled();
  });

  it("says use where the refused mode is not manage", async () => {
    refuses();
    expect(await answer(guarded("read"))).toEqual({ status: 403, error: "You do not have permission to use this connector." });
    expect(after).not.toHaveBeenCalled();
  });

  it("answers 401 where the guard finds nobody signed in", async () => {
    session.actor = null;
    expect(await answer(guarded("manage"))).toEqual({ status: 401, error: "Authentication required." });
    expect(after).not.toHaveBeenCalled();
  });

  it("answers the same where the route is another instance of the module than the guard", async () => {
    refuses();
    vi.resetModules();
    const { dispatchExtensionUiAction: other } = await import("@/lib/extension-action-dispatch");
    expect(other).not.toBe(dispatchExtensionUiAction);
    expect(await answer(guarded("manage"), other)).toEqual(CHANGE);
  });

  // red-first-pin: a redirect of the handler's own is no refusal, wherever it leads
  it("a redirect of the handler's own is no refusal, wherever it leads", async () => {
    allows();
    for (const target of ["/not-authorized", "/sign-in?next=%2Fconnectors", "/connectors"]) {
      expect(await answer(async () => { await requireExtensionAction(PACKAGE); redirect(target); }), target).toEqual({ status: 500, error: "NEXT_REDIRECT" });
    }
  });

  // red-first-pin: runs the handler to its end where the guard allows it
  it("runs the handler to its end where the guard allows it", async () => {
    allows();
    expect(await answer(guarded("manage"))).toEqual({ status: 200, result: "done" });
    expect(after).toHaveBeenCalledTimes(1);
  });
});

// A server action has no route around it: Next.js follows what the guard throws.
describe("the guard refuses in a server action", () => {
  const thrownBy = async () => guarded("manage")().then(() => "nothing", (error: { digest?: string }) => error.digest);

  // red-first-pin: redirects as before
  it("redirects as before", async () => {
    refuses();
    expect(await thrownBy()).toMatch(/^NEXT_REDIRECT;[a-z]+;\/not-authorized;307;$/);
    session.actor = null;
    expect(await thrownBy()).toMatch(/^NEXT_REDIRECT;[a-z]+;\/sign-in\?next=%2Fconnectors;307;$/);
  });
});

// @vitest-environment jsdom
//
// cinatra#2752 — the schema-config shell's ACTION-RESULT verdict.
//
// A named action's HTTP 200 says only that the handler RAN. A handler that
// reports failure by RETURNING `{ banner: "error", message }` instead of
// throwing (the google-appointment-schedules `addSchedule` shape, evidence
// E10/E11 of #2370 S4) used to land on `toast.success("Done.")` with its
// message discarded — every failed Add read as success.
//
// The shell now decides the verdict itself: a declared banner variant owns its
// tone (and yields to the server's own message on the non-success tones), a
// banner name the surface never declared FAILS SAFE to the error path, and only
// a result with no banner name at all is the plain "Done." confirmation. The
// fix is in the GENERIC shell, so every schema-config connector is covered.

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSchemaConfig } from "@/lib/extension-schema-config";
import { SchemaConfigConnectorForm } from "@/components/extensions/schema-config-connector-form";
import { toast } from "@/lib/cinatra-toast";

// The renderer reads the app router so a successful action can refresh the
// page's SERVER half (the Sharing tab node the host composes from the live
// connection identity rows). jsdom mounts the form outside any app-router
// context, where `useRouter` throws its invariant, so it is stubbed here — with
// a spy, because one test below asserts the refresh actually happens.
const routerStub = vi.hoisted(() => ({
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => routerStub }));


vi.mock("@/lib/cinatra-toast", () => {
  const base = vi.fn();
  const t = Object.assign(base, {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    message: vi.fn(),
    promise: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  });
  return { toast: t, cinatraToast: t };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.warning).mockClear();
  vi.mocked(toast.info).mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function surfaceOf(raw: unknown) {
  const parsed = parseSchemaConfig(raw);
  if (!parsed.ok) throw new Error(`fixture invalid: ${parsed.errors.join("; ")}`);
  return parsed.surface;
}

/** The appointment-schedules shape: a text field + an "Add schedule" named
 *  action, and NO banner field — the surface declares no banner vocabulary at
 *  all, which is exactly why the error banner used to be swallowed. */
const NO_BANNER_SURFACE = {
  fields: [
    { kind: "text", key: "bookingPageUrl", label: "Booking page URL" },
    { kind: "named-action", label: "Add schedule", actionId: "addSchedule" },
  ],
} as const;

/** A surface that DOES declare a banner vocabulary (the openai/apify shape). */
const DECLARED_BANNER_SURFACE = {
  fields: [
    {
      kind: "banner",
      label: "Result",
      variants: [
        { name: "saved", tone: "success", message: "Saved!" },
        { name: "error", tone: "destructive", message: "Couldn't save the settings." },
      ],
    },
    { kind: "named-action", label: "Save", actionId: "save" },
  ],
} as const;

/** Stub the action endpoint with one canned JSON body + status. */
function stubAction(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
  return fetchMock;
}

async function renderForm(surface: ReturnType<typeof surfaceOf>) {
  await act(async () => {
    root.render(
      <SchemaConfigConnectorForm installId="i1" packageName="@x/y" surface={surface} />,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function clickAction(label: string) {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(btn).toBeTruthy();
  await act(async () => {
    btn!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("schema-config action results — the error-banner verdict (#2752)", () => {
  it("E10 repro: a `{banner:'error'}` result toasts the SERVER's message as an error, never Done.", async () => {
    stubAction({
      result: {
        banner: "error",
        message: "Use a public Google Calendar appointment schedule link from calendar.app.google.",
      },
    });
    await renderForm(surfaceOf(NO_BANNER_SURFACE));
    await clickAction("Add schedule");

    expect(toast.error).toHaveBeenCalledWith(
      "Use a public Google Calendar appointment schedule link from calendar.app.google.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("E11 repro: the 404 add-failure message reaches the user as an error too", async () => {
    stubAction({
      result: { banner: "error", message: "Unable to load the appointment schedule page (404)." },
    });
    await renderForm(surfaceOf(NO_BANNER_SURFACE));
    await clickAction("Add schedule");

    expect(toast.error).toHaveBeenCalledWith("Unable to load the appointment schedule page (404).");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("an UNKNOWN banner name fails safe to the error path — never toast.success", async () => {
    // The surface declares "saved" and "error"; the handler answers with a name
    // it never declared. The shell cannot interpret that outcome, so it refuses
    // to call it a success.
    stubAction({ result: { banner: "somethingNobodyDeclared" } });
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    // With no server message it falls back to the declared "error" variant's
    // static text rather than inventing one.
    expect(toast.error).toHaveBeenCalledWith("Couldn't save the settings.");
  });

  it("an unknown banner name on a surface with NO banner vocabulary also fails safe", async () => {
    stubAction({ result: { banner: "somethingNobodyDeclared" } });
    await renderForm(surfaceOf(NO_BANNER_SURFACE));
    await clickAction("Add schedule");

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Action failed.");
  });

  it("a DECLARED error variant yields its static text to the server's own message", async () => {
    stubAction({ result: { banner: "error", message: "401 invalid_api_key" } });
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.error).toHaveBeenCalledWith("401 invalid_api_key");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a declared error variant with no server message keeps toasting its static text", async () => {
    stubAction({ result: { banner: "error" } });
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.error).toHaveBeenCalledWith("Couldn't save the settings.");
    expect(toast.success).not.toHaveBeenCalled();
  });

  // An action may have completed although its answer never came or cannot be read.
  // Catches: "Done." for such an answer, and an error text the connector declares in place of the advice.
  const UNREADABLE = /^The answer to this action could not be read\./;
  const IN_TIME = /^This action did not respond in time/;
  const timedOut = () => Promise.reject(new DOMException("signal timed out", "TimeoutError"));
  const UNCERTAIN: Array<[string, () => Response | Promise<Response>, RegExp]> = [
    ["an OK answer that is no JSON", () => new Response("<!DOCTYPE html><title>Sign in</title>", { status: 200 }), UNREADABLE],
    ["an OK answer that stops in the middle", () => new Response('{"result":{"ban', { status: 200 }), UNREADABLE],
    ["an error page from in front of the server", () => new Response("<html>Bad gateway</html>", { status: 502 }), UNREADABLE],
    ["a connection that breaks", () => Promise.reject(new TypeError("Failed to fetch")), UNREADABLE],
    ["no answer within the time limit", timedOut, IN_TIME],
    ["an OK answer whose text runs into the time limit", () => Object.assign(new Response("{}", { status: 200 }), { json: timedOut }), IN_TIME],
    // The status says that the outcome is open. The text that comes with it is never shown.
    ["the server's own give-up", () => Response.json({ error: "We stopped waiting for it." }, { status: 504 }), IN_TIME],
    ["a gateway that waited too long", () => Response.json({ error: "Gateway Timeout" }, { status: 504 }), IN_TIME],
    ["a request that took too long", () => Response.json({ error: "Request Timeout" }, { status: 408 }), IN_TIME],
    ["a gateway that cannot do it", () => Response.json({ error: "Not Implemented" }, { status: 501 }), UNREADABLE],
    ["a gateway that lost the server", () => Response.json({ error: "Bad Gateway" }, { status: 502 }), UNREADABLE],
    ["a server that is not available", () => Response.json({ error: "Service Unavailable" }, { status: 503 }), UNREADABLE],
    ["a gateway with a status of its own", () => Response.json({ error: "A timeout occurred" }, { status: 524 }), UNREADABLE],
  ];
  const SURFACES = [
    ["no error text", NO_BANNER_SURFACE, "Add schedule"],
    ["its own error text", DECLARED_BANNER_SURFACE, "Save"],
  ] as const;
  describe.each(SURFACES)("a connector that declares %s", (_which, surface, label) => {
    it.each(UNCERTAIN)("%s: the message says to reload before the next try", async (_what, answer, message) => {
      vi.stubGlobal("fetch", vi.fn(async () => answer()) as unknown as typeof fetch);
      await renderForm(surfaceOf(surface));
      await clickAction(label);
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(message));
      expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/reload the page before you try again\.$/);
    });
  });

  // Catches: the reload advice for an action that the server refused.
  it.each([
    ["the handler's error", () => Response.json({ error: "Upstream said no." }, { status: 500 })],
    ["a refusal", () => Response.json({ error: "Authentication required." }, { status: 401 })],
    ["a refusal without a readable text", () => new Response("<html>Forbidden</html>", { status: 403 })],
    ["a refusal that says null", () => Response.json(null, { status: 403 })],
  ])("%s keeps the error text the connector declares", async (_what, answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()) as unknown as typeof fetch);
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(vi.mocked(toast.error).mock.calls).toEqual([["Couldn't save the settings."]]);
  });

  it("a declared SUCCESS variant is unchanged — its static message toasts as success", async () => {
    stubAction({ result: { banner: "saved" } });
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.success).toHaveBeenCalledWith("Saved!");
    expect(toast.error).not.toHaveBeenCalled();
  });

  // --- converge round 2, finding 1: the SERVER half is refreshed on success --
  //
  // The Sharing tab (design §II) is rendered on the SERVER from the live
  // connection identity rows and handed to this client shell as a ready node.
  // A successful action here can create the very connection that tab lists (a
  // connector's own save road registers the identity row, cinatra#3460), so a
  // shell that refreshes only its own client-side record lists leaves the
  // Sharing tab answering "no connection saved here yet" until the person
  // reloads the page by hand.
  it("a SUCCESSFUL action refreshes the page's server half, so the Sharing tab sees the new connection", async () => {
    routerStub.refresh.mockClear();
    stubAction({ result: { banner: "saved" } });
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.success).toHaveBeenCalledWith("Saved!");
    expect(routerStub.refresh).toHaveBeenCalledTimes(1);
  });

  it("a TRANSPORT failure claims no server refresh — the action never reached the handler", async () => {
    // The action never landed, so there is no new server answer to fetch. (An
    // `ok` result carrying a declared error banner is a different case: the
    // handler RAN and may have changed rows, so that path keeps refreshing.)
    routerStub.refresh.mockClear();
    stubAction({ error: "Upstream is unavailable." }, 500);
    await renderForm(surfaceOf(DECLARED_BANNER_SURFACE));
    await clickAction("Save");

    expect(toast.success).not.toHaveBeenCalled();
    expect(routerStub.refresh).not.toHaveBeenCalled();
  });

  it("a result carrying NO banner name is still the plain confirmation", async () => {
    stubAction({ result: {} });
    await renderForm(surfaceOf(NO_BANNER_SURFACE));
    await clickAction("Add schedule");

    expect(toast.success).toHaveBeenCalledWith("Done.");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a transport failure still toasts the action's own error text", async () => {
    stubAction({ error: "Request failed (500)." }, 500);
    await renderForm(surfaceOf(NO_BANNER_SURFACE));
    await clickAction("Add schedule");

    expect(toast.error).toHaveBeenCalledWith("Request failed (500).");
    expect(toast.success).not.toHaveBeenCalled();
  });
});

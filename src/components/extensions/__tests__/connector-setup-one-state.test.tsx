// @vitest-environment jsdom
//
// The box "Connection status" and the buttons of a connector's setup page show
// one state (cinatra#8417). Every test reads both together, on the page that
// the application draws.

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSchemaConfig } from "@/lib/extension-schema-config";
import { ACTION_RESPONSE_TIMEOUT_MS } from "../connector-connection-state";
import { SchemaConfigConnectorSetup } from "@/components/extensions/schema-config-connector-setup";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));
vi.mock("@/lib/cinatra-toast", () => {
  const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn() };
  return { toast, cinatraToast: toast };
});

const ACTIONS = [
  { kind: "text", key: "projectId", label: "Project" },
  { kind: "named-action", label: "Connect", actionId: "save", role: "connect" },
  { kind: "named-action", label: "Disconnect", actionId: "clear", role: "disconnect" },
];
/** A connector with a check of its own, and one without. */
const OWN_CHECK = { fields: [{ kind: "status-probe", label: "Connection", actionId: "check" }, ...ACTIONS] };
const NO_CHECK = { fields: ACTIONS };

const CONNECTED = { box: "Connected", buttons: ["Disconnect", "Save"] };
const NOT_CONNECTED = { box: "Disconnected", buttons: ["Connect"] };

type Answer = () => Response | Promise<Response>;
const ok = () => Response.json({ result: {} });
const failed = () => Response.json({ error: "No." }, { status: 500 });
/** The action may have run: no answer came, or none that can be read. */
const UNKNOWN: Array<[string, Answer]> = [
  ["breaks off", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["runs into the time limit", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ["is the server's own give-up", () => Response.json({ error: "Reload the page." }, { status: 504 })],
  ["cannot be read", () => new Response("<!DOCTYPE html>", { status: 200 })],
];

type SetupProps = React.ComponentProps<typeof SchemaConfigConnectorSetup>;
let container: HTMLDivElement;
let root: Root;
let answers: Record<string, Answer>;
let calls: string[];

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  answers = { save: ok, clear: ok, check: ok };
  calls = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const action = url.split("/").pop()!;
    calls.push(action);
    return answers[action]();
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** Draws the page. A second call is what a refresh does: the same page with what the server reads now. */
async function draw(props: Partial<SetupProps>, surface: object = OWN_CHECK, Mode: React.ElementType = React.Fragment) {
  const parsed = parseSchemaConfig(surface);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  await act(async () => {
    root.render(
      <Mode>
        <SchemaConfigConnectorSetup
          displayName="Fixture"
          installId="i1"
          packageName="@x/y"
          surface={parsed.surface}
          isAdmin
          initialValues={{}}
          crumbTrail={null}
          {...(surface === OWN_CHECK ? { statusProbeActionId: "check" } : {})}
          {...props}
        />
      </Mode>,
    );
  });
  await settle();
}

const box = () => container.querySelector('[data-slot="connection-status-badge"]')?.textContent?.trim();
const page = () => ({
  box: box(),
  buttons: [...container.querySelectorAll('[data-testid="connection-actions"] button')].map((b) => b.textContent?.trim()),
});
const checkButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Check")!;
async function press(button: Element | null) {
  await act(async () => (button as HTMLButtonElement).click());
  await settle();
}
const connect = () => press(container.querySelector('[data-testid="connector-connect"]'));
async function disconnect() {
  await press(container.querySelector('[data-testid="connector-disconnect"]'));
  await press(document.querySelector('[data-testid="connector-disconnect-confirm"]'));
}

describe("a connect and a disconnect", () => {
  it("a connect changes the box with the buttons", async () => {
    await draw({ reading: { connected: false } });
    expect(page()).toEqual(NOT_CONNECTED);
    await connect();
    expect(page()).toEqual(CONNECTED);
  });

  it("a disconnect changes the box with the buttons, and the count is gone", async () => {
    await draw({ reading: { connected: true, connectedLabel: "2" } });
    expect(page()).toEqual({ ...CONNECTED, box: "2" });
    await disconnect();
    expect(page()).toEqual(NOT_CONNECTED);
    await connect();
    expect(page()).toEqual(CONNECTED);
  });

  it.each([["failed", failed] as [string, Answer], ...UNKNOWN])("an answer that %s changes neither", async (_what, answer) => {
    answers = { ...answers, save: answer, clear: answer };
    await draw({ reading: { connected: false } });
    await connect();
    expect(page()).toEqual(NOT_CONNECTED);
    await draw({ reading: { connected: true } });
    await disconnect();
    expect(page()).toEqual(CONNECTED);
    expect(calls).toEqual(["save", "clear"]);
  });
});

describe("Check", () => {
  it("shows Checking… until the answer, then changes the buttons with the box", async () => {
    let answer!: (r: Response) => void;
    answers.check = () => new Promise((resolve) => (answer = resolve));
    await draw({ reading: { connected: false } });
    await press(checkButton());
    expect(page()).toEqual({ ...NOT_CONNECTED, box: "Checking…" });
    expect(checkButton().disabled).toBe(true);
    await act(async () => answer(ok()));
    await settle();
    expect(page()).toEqual(CONNECTED);
    expect(checkButton().disabled).toBe(false);

    answers.check = failed;
    await press(checkButton());
    expect(page()).toEqual(NOT_CONNECTED);
  });

  it.each(UNKNOWN)("an answer that %s changes neither", async (_what, answer) => {
    answers.check = answer;
    for (const [reading, shown] of [[{ connected: true }, CONNECTED], [{ connected: false }, NOT_CONNECTED]] as const) {
      await draw({ reading });
      await press(checkButton());
      expect(page()).toEqual(shown);
    }
    expect(calls).toEqual(["check", "check"]);
  });

  it("the reading of the host changes both, and its count is the new one", async () => {
    const recheck = vi.fn().mockResolvedValueOnce({ connected: true, connectedLabel: "3" }).mockResolvedValueOnce({ connected: false });
    await draw({ reading: { connected: false }, recheck }, NO_CHECK);
    await press(checkButton());
    expect(page()).toEqual({ ...CONNECTED, box: "3" });
    await press(checkButton());
    expect(page()).toEqual(NOT_CONNECTED);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("no"))],
    ["is unknown", async () => ({ connected: false, unknown: true as const })],
  ])("a reading of the host that %s changes neither", async (_what, recheck) => {
    await draw({ reading: { connected: true, connectedLabel: "2" }, recheck }, NO_CHECK);
    await press(checkButton());
    expect(page()).toEqual({ ...CONNECTED, box: "2" });
  });

  // The check is also what an advisory reads, which hears a no in an OK answer.
  it.each([
    ["ready: true", { ready: true }, CONNECTED],
    ["ready: false", { ready: false }, NOT_CONNECTED],
    ["connected: false", { connected: false }, NOT_CONNECTED],
    ["no verdict", { detail: "Saved." }, CONNECTED],
    ["nothing", null, CONNECTED],
  ])("reads an OK answer with %s by what it says", async (_what, result, shown) => {
    answers.check = () => Response.json({ result });
    await draw({ reading: { connected: shown === NOT_CONNECTED } });
    await press(checkButton());
    expect(page()).toEqual(shown);
  });

  it.each([
    ["the host", NO_CHECK],
    ["the connector", OWN_CHECK],
  ])("a check of %s that never answers ends at the time limit and can be asked again", async (_who, surface) => {
    let late!: (r: { connected: boolean }) => void;
    const recheck = vi.fn(() => new Promise<{ connected: boolean }>((resolve) => (late = resolve)));
    answers.check = () => new Promise(() => {});
    await draw({ reading: { connected: true, connectedLabel: "2" }, recheck }, surface);
    vi.useFakeTimers();
    try {
      await act(async () => checkButton().click());
      await act(() => vi.advanceTimersByTimeAsync(ACTION_RESPONSE_TIMEOUT_MS - 1));
      expect(page()).toEqual({ ...CONNECTED, box: "Checking…" });
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(page()).toEqual({ ...CONNECTED, box: "2" });
      expect(checkButton().disabled).toBe(false);
      await act(async () => late?.({ connected: false }));
      expect(page()).toEqual({ ...CONNECTED, box: "2" });
    } finally {
      vi.useRealTimers();
    }
  });

  // Catches: the late answer of a check that began before the connect or the reading.
  it.each([
    ["a connect", () => connect()],
    ["a new reading", () => draw({ reading: { connected: true } })],
  ])("an answer that comes after %s does not count", async (_what, newer) => {
    let answer!: (r: Response) => void;
    answers.check = () => new Promise((resolve) => (answer = resolve));
    await draw({ reading: { connected: false } });
    await press(checkButton());
    await newer();
    expect(page()).toEqual(CONNECTED);
    expect(checkButton().disabled).toBe(false);
    await act(async () => answer(failed()));
    await settle();
    expect(page()).toEqual(CONNECTED);
  });
});

describe("a new reading of the server", () => {
  it("counts also when it is the same as the one before the connect", async () => {
    await draw({ reading: { connected: false } });
    await connect();
    await draw({ reading: { connected: false } });
    expect(page()).toEqual(NOT_CONNECTED);
  });

  it("brings its count into the box", async () => {
    await draw({ reading: { connected: true, connectedLabel: "1" } });
    await draw({ reading: { connected: true, connectedLabel: "2" } });
    expect(page()).toEqual({ ...CONNECTED, box: "2" });
  });

  it.each([
    ["is unknown", { reading: { connected: false, unknown: true as const } }],
    ["does not exist", {}],
  ])("changes nothing when it %s", async (_what, props) => {
    await draw({ reading: { connected: false } });
    await connect();
    await draw(props);
    expect(page()).toEqual(CONNECTED);
  });
});

describe("a page that is loaded without a reading of the host", () => {
  it.each([
    ["connected", ok, CONNECTED],
    ["not connected", failed, NOT_CONNECTED],
  ])("asks the check of the connector once and shows %s", async (_what, answer, shown) => {
    answers.check = answer;
    await draw({});
    await draw({});
    expect(page()).toEqual(shown);
    expect(calls).toEqual(["check"]);
  });

  it("asks once under Strict Mode, which runs every effect twice", async () => {
    await draw({}, OWN_CHECK, React.StrictMode);
    expect(page()).toEqual(CONNECTED);
    expect(calls).toEqual(["check"]);
  });

  it("asks nothing when the host has a reading", async () => {
    await draw({ reading: { connected: false } });
    expect(page()).toEqual(NOT_CONNECTED);
    expect(calls).toEqual([]);
  });

  it("asks nothing when the connector has no check", async () => {
    await draw({}, NO_CHECK);
    expect(page()).toEqual(NOT_CONNECTED);
    expect(calls).toEqual([]);
  });
});

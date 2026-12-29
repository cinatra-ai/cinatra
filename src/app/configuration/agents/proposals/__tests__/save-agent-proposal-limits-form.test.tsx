// @vitest-environment jsdom
// cinatra#6427 — the form of the proposal limits keeps what was typed, whatever the save answers.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const h = vi.hoisted(() => ({ save: vi.fn(), notify: vi.fn() }));
vi.mock("@/app/configuration/agents/proposals/actions", () => ({ saveAgentProposalLimitsAction: h.save }));
vi.mock("@/context/notification-context", () => ({ useNotify: () => ({ addNotification: h.notify }) }));

// Read with a guarded import, so that this file loads where there is no such form yet.
const FORM = "../save-agent-proposal-limits-form";
const loadForm = async () =>
  ((await import(/* @vite-ignore */ FORM).catch(() => ({}))) as Partial<typeof import("../save-agent-proposal-limits-form")>)
    .SaveAgentProposalLimitsForm;

describe("the form of the proposal limits", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.save.mockReset();
    h.notify.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it.each([
    ["is refused", async () => ({ ok: false, error: "Nothing was saved: a reason." }), "Proposal limits not saved"],
    ["has no known end", async () => ({ ok: false, unknown: true }), "Not known whether the proposal limits were saved"],
    ["gets no answer", async () => Promise.reject(new Error("network")), "Not known whether the proposal limits were saved"],
    ["is kept", async () => ({ ok: true }), "Proposal limits saved"],
  ])("a save that %s leaves the typed values in the fields", async (_what, answer, title) => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    h.save.mockImplementation(answer);
    await act(async () =>
      root.render(
        <Form>
          <Input name="first" defaultValue="5" />
          <Input name="second" defaultValue="60" />
          <Button type="submit">Save limits</Button>
        </Form>,
      ),
    );
    const [first, second] = [...host.querySelectorAll("input")];
    first!.value = "9";
    second!.value = "90";
    await act(async () => host.querySelector("button")!.click());

    expect(h.save).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(h.save.mock.calls[0]![0] as FormData)).toEqual({ first: "9", second: "90" });
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect([first!.value, second!.value]).toEqual(["9", "90"]);
  });
});

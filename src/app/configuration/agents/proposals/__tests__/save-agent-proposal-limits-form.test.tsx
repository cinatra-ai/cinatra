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

  type Form = NonNullable<Awaited<ReturnType<typeof loadForm>>>;
  /** The page as it stands with these stored values, or with none that can be read. */
  const show = (Form: Form, stored: [number, number] | null) =>
    act(async () =>
      root.render(
        <Form notRead={<p>not read</p>}>
          {stored ? (
            <div>
              <Input name="first" defaultValue={stored[0]} />
              <Input name="second" defaultValue={stored[1]} />
              <Button type="submit">Save limits</Button>
            </div>
          ) : null}
        </Form>,
      ),
    );
  /** The fields that stand in the form on the page now, read again each time. */
  const onPage = () => [...document.querySelectorAll<HTMLInputElement>("form input")].map((field) => field.value);

  it.each([
    ["is refused", async () => ({ ok: false, error: "Nothing was saved: a reason." }), "Proposal limits not saved"],
    ["has no known end", async () => ({ ok: false, unknown: true }), "Not known whether the proposal limits were saved"],
    ["gets no answer", async () => Promise.reject(new Error("network")), "Not known whether the proposal limits were saved"],
    ["is kept", async () => ({ ok: true }), "Proposal limits saved"],
  ])("a save that %s leaves the form on the page with the typed values", async (_what, answer, title) => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    h.save.mockImplementation(answer);
    await show(Form, [5, 60]);
    const [first, second] = document.querySelectorAll<HTMLInputElement>("form input");
    first!.value = "9";
    second!.value = "90";
    await act(async () => host.querySelector("button")!.click());

    expect(h.save).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(h.save.mock.calls[0]![0] as FormData)).toEqual({ first: "9", second: "90" });
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(onPage()).toEqual(["9", "90"]);

    // The page is refreshed all the same: the limits cannot be read, and later they can again.
    await show(Form, null);
    expect(onPage()).toEqual(["9", "90"]);
    expect(host.textContent).not.toContain("not read");
    await show(Form, [6, 70]);
    expect(onPage()).toEqual(["9", "90"]);
  });

  it("without limits that could be read there is no form; it comes when they can be read", async () => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    await show(Form, null);
    expect(host.innerHTML).toBe("<p>not read</p>");
    await show(Form, [5, 60]);
    expect(onPage()).toEqual(["5", "60"]);
    expect(host.textContent).not.toContain("not read");
  });
});

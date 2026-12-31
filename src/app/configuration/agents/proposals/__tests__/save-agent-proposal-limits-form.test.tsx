// @vitest-environment jsdom
// cinatra#6427 — the form of the proposal limits shows the saved values after a kept save, and keeps what was typed after any other.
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
              <Input name="first" type="number" defaultValue={stored[0]} />
              <Input name="second" type="number" defaultValue={stored[1]} />
              <Button type="submit">Save limits</Button>
            </div>
          ) : null}
        </Form>,
      ),
    );
  /** The fields that stand in the form on the page now, read again each time. */
  const onPage = () => [...document.querySelectorAll<HTMLInputElement>("form input")].map((field) => field.value);

  const type = (...values: string[]) =>
    document.querySelectorAll<HTMLInputElement>("form input").forEach((field, i) => {
      field.value = values[i]!;
    });
  const submit = () => act(async () => host.querySelector("button")!.click());

  const REFUSED = { ok: false, error: "Nothing was saved: a reason." };
  const ENDS = [
    ["is refused", async () => REFUSED, "Proposal limits not saved", false],
    ["has no known end", async () => ({ ok: false, unknown: true }), "Not known whether the proposal limits were saved", false],
    ["gets no answer", async () => Promise.reject(new Error("network")), "Not known whether the proposal limits were saved", false],
    ["is kept", async () => ({ ok: true }), "Proposal limits saved", true],
  ] as const;

  it.each(ENDS)("a save that %s leaves the form on the page with the typed values", async (_what, answer, title, kept) => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    h.save.mockImplementation(answer);
    await show(Form, [5, 60]);
    type("9", "90");
    await submit();

    expect(h.save).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(h.save.mock.calls[0]![0] as FormData)).toEqual({ first: "9", second: "90" });
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(onPage()).toEqual(["9", "90"]);

    // The page is refreshed all the same: the limits cannot be read, and later they can again.
    await show(Form, null);
    expect(onPage()).toEqual(["9", "90"]);
    expect(host.textContent).not.toContain("not read");
    // After a kept save nothing on the page is unsaved, so it follows what is stored.
    await show(Form, [6, 70]);
    expect(onPage()).toEqual(kept ? ["6", "70"] : ["9", "90"]);
  });

  it.each(ENDS)("a value typed while a save runs that %s: the fields show it only when nothing was confirmed", async (_what, answer, title, kept) => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    let end = () => {};
    h.save.mockImplementation(() => new Promise<void>((resolve) => (end = resolve)).then(answer));
    await show(Form, [5, 60]);
    type("9", "90");
    await submit();
    type("12", "90");
    expect(h.notify).not.toHaveBeenCalled();
    await act(async () => end());

    expect(Object.fromEntries(h.save.mock.calls[0]![0] as FormData)).toEqual({ first: "9", second: "90" });
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(onPage()).toEqual(kept ? ["9", "90"] : ["12", "90"]);
  });

  it("a refused save names the reason the server gave", async () => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    h.save.mockResolvedValue(REFUSED);
    await show(Form, [5, 60]);
    await submit();
    expect(h.notify.mock.calls).toEqual([[{ title: "Proposal limits not saved", body: REFUSED.error, kind: "error" }]]);
  });

  it("a redirect that answers a save is given on to the router, without a notice", async () => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    const redirect = Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/sign-in;307;" });
    h.save.mockRejectedValue(redirect);
    // The router follows a redirect that reaches the window as an error.
    const reported: unknown[] = [];
    const listen = (event: ErrorEvent) => {
      event.preventDefault();
      reported.push(event.error);
    };
    window.addEventListener("error", listen);
    try {
      await show(Form, [5, 60]);
      await submit();
    } finally {
      window.removeEventListener("error", listen);
    }
    expect(reported).toEqual([redirect]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("a kept save leaves the fields alone while a later save runs, so its refusal keeps what was typed", async () => {
    const Form = await loadForm();
    expect(Form, "the form exists").toBeTypeOf("function");
    if (!Form) return;
    const ends: Array<(answer: unknown) => void> = [];
    h.save.mockImplementation(() => new Promise((resolve) => ends.push(resolve)));
    await show(Form, [5, 60]);
    type("9", "90");
    await submit();
    type("12", "120");
    await submit();
    expect(ends).toHaveLength(2);
    await act(async () => ends[0]!({ ok: true }));
    expect(onPage()).toEqual(["12", "120"]);
    await act(async () => ends[1]!(REFUSED));
    expect(onPage()).toEqual(["12", "120"]);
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

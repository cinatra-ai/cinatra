// @vitest-environment jsdom
// The edit form of a fixed cost keeps the provider the entry has, also when the
// list of connected providers does not hold it (cinatra#5066).
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const actions = vi.hoisted(() => ({ update: vi.fn<(form: FormData) => Promise<void>>(async () => {}) }));
vi.mock("../../../packages/metric-cost-api/src/actions", () => ({
  saveLegacyCost: vi.fn(),
  updateLegacyCostAction: actions.update,
  deleteLegacyCostAction: vi.fn(),
}));

import { LegacyCostList } from "../../../packages/metric-cost-api/src/components/legacy-cost-list";

const entry = (provider: string) =>
  ({
    id: "cost-1", provider, description: "January usage", costUsd: "10.00",
    frequency: "once", costType: "legacy", startDate: null, endDate: null,
  }) as never;

const connected = [{ value: "acme", label: "Acme API" }];

/** Opens the edit form of the one entry. The add form comes first on the card. */
function edit(provider: string) {
  const { container } = render(<LegacyCostList legacyCosts={[entry(provider)]} connectedProviders={connected} />);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const [add, form] = [...container.querySelectorAll("form")];
  return { add: add!, form: form! };
}
const offered = (form: HTMLFormElement) =>
  [...form.querySelector<HTMLSelectElement>('select[name="provider"]')!.options].map((o) => [o.value, o.text]);

afterEach(() => {
  cleanup();
  actions.update.mockClear();
});

it("saves another amount and leaves a provider that is not in the list unchanged", async () => {
  const { form } = edit("gone-models");
  fireEvent.change(form.querySelector('input[name="costUsd"]')!, { target: { value: "12.50" } });
  expect(form.checkValidity()).toBe(true);
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(actions.update).toHaveBeenCalledTimes(1));
  const sent = actions.update.mock.calls[0]![0];
  expect([sent.get("id"), sent.get("costUsd"), sent.get("provider")]).toEqual(["cost-1", "12.50", "gone-models"]);
});

it("offers the entry's own provider in its edit form only, under the stored value", () => {
  const { add, form } = edit("gone-models");
  expect(offered(form)).toEqual([["", "Select..."], ["acme", "Acme API"], ["gone-models", "gone-models"]]);
  expect(offered(add)).toEqual([["", "Select..."], ["acme", "Acme API"]]);
});

it("offers a listed provider once", () => {
  expect(offered(edit("acme").form)).toEqual([["", "Select..."], ["acme", "Acme API"]]);
});

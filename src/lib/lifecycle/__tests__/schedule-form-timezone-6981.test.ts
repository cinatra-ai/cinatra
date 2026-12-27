/**
 * The zones the assistant may place in the scheduling form are the ones the
 * form's own Timezone field offers: one list, read in one place.
 */
import { expect, it } from "vitest";

import { selectDrawnFillValues } from "../bound-screen-controls";
import { scheduleFormSchema } from "../schedule-form-screen";

const fill = (timezone: string) =>
  selectDrawnFillValues({ schema: scheduleFormSchema(), values: {} }, { timezone });

it.each(["UTC", "Asia/Kolkata", "Europe/Kyiv"])("places %s in the scheduling form (#6981)", (timezone) => {
  expect(fill(timezone)).toEqual({ timezone });
});

// red-first-pin: still refuses a word that is no zone (#6981)
it("still refuses a word that is no zone (#6981)", () => {
  expect(fill("Nowhere/Nowhen")).toEqual({});
});

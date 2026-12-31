/**
 * The assistant may place a time zone in the scheduling form when the form's own
 * Timezone field takes it: one question, asked in one place, also when the
 * platform gives no list of zones.
 */
import { afterEach, expect, it, vi } from "vitest";

import { scheduleFormSchema } from "../schedule-form-screen";

const ZONES = [
  "UTC", "Asia/Kolkata", "Europe/Kyiv", "Europe/Berlin", "America/Port-au-Prince", "America/Argentina/Buenos_Aires",
  "Africa/Dar_es_Salaam",
];
// The platform itself takes all but the first and the last: BST as Dhaka, for one.
const NO_ZONES = [
  "Nowhere/Nowhen", "+01:00", "BST", "EST", "europe/berlin", "EUROPE/BERLIN", "Europe/kyiv", "ASIA/KOLKATA", "",
];

const listing = (supportedValuesOf: unknown) =>
  vi.stubGlobal("Intl", Object.create(Intl, { supportedValuesOf: { value: supportedValuesOf } }));

afterEach(() => void vi.unstubAllGlobals());

it.each([
  ["gives its list", () => undefined],
  ["gives an empty list", () => listing(() => [])],
  ["gives no list", () => listing(undefined)],
])("places the names of zones and no other word when the platform %s (#6981)", async (_name, platform) => {
  const listed = Intl.supportedValuesOf("timeZone");
  platform();
  vi.resetModules();
  const { selectDrawnFillValues } = await import("../bound-screen-controls");
  const places = (timezone: string) =>
    selectDrawnFillValues({ schema: scheduleFormSchema(), values: {} }, { timezone }).timezone === timezone;
  expect([...ZONES, ...NO_ZONES].filter(places)).toEqual(ZONES);
  expect(listed.filter((name) => !places(name))).toEqual([]);
});

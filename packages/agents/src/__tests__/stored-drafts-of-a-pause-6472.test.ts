/** cinatra#6472: the drafts a paused run could file, in the stored record of the pause. */
import { expect, it } from "vitest";
import { restoreGateSchema, storedPauseSchema } from "../gate-keys-not-from-run-inputs";

const KEY = "x-gate-drafts-to-file";
const inputSchema = { type: "object", properties: { decision: { type: "string" } } };
const draftsToFile = { attempt: "attempt-1", steps: { propose: { digest: "d1", field: "decision", value: "send" } } };

it("the stored record holds the drafts the host passes", () => {
  expect(storedPauseSchema({ inputSchema, draftsToFile })).toMatchObject({ ...inputSchema, [KEY]: draftsToFile });
});

it("a schema that brings drafts itself loses them", () => {
  expect(storedPauseSchema({ inputSchema: { ...inputSchema, [KEY]: draftsToFile } })).not.toHaveProperty(KEY);
});

it("a stored schema is read back without the drafts", () => {
  expect(restoreGateSchema({ ...inputSchema, [KEY]: draftsToFile })).toEqual(inputSchema);
});

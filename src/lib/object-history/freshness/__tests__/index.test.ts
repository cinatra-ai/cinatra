import { expect, it } from "vitest";

import {
  listFreshnessAdapters,
  resolveEventFreshness,
  resolveExternalFreshness,
} from "..";
import type { LoadedChangeSet } from "../../eligibility";

it("registers no adapters on import and reports unsupported for an unregistered connector", async () => {
  expect(listFreshnessAdapters()).toEqual([]);

  const event = {
    id: "evt_1",
    objectId: "obj_1",
    remoteRevisionRef: { connector: "example", kind: "post", remoteId: "1" },
  };
  const loaded = { changeSet: { id: "cs_1" }, events: [event] } as LoadedChangeSet;

  await expect(resolveEventFreshness(event)).resolves.toEqual({ state: "unsupported" });
  const verdicts = await resolveExternalFreshness(loaded);
  expect(verdicts.get(event.objectId)).toEqual({ state: "unsupported" });
});

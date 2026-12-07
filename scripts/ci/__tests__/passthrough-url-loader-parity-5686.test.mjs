// cinatra#5686: the flow service gives the passthrough token and headers only to a step whose
// written `url` is the exact passthrough form. The service keeps its own copy of that form
// (HOST_PASSTHROUGH_URL in docker/wayflow/agent_loader.py); this file pins the copy to core's
// form (HOST_PASSTHROUGH_URL in scripts/ci/lib/passthrough-steps.mjs).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HOST_PASSTHROUGH_URL } from "../lib/passthrough-steps.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOADER = resolve(HERE, "..", "..", "..", "docker", "wayflow", "agent_loader.py");

describe("the flow service's passthrough url (cinatra#5686)", () => {
  it("is core's exact passthrough form, assigned once", () => {
    const assignments = [...readFileSync(LOADER, "utf8").matchAll(/^HOST_PASSTHROUGH_URL = "([^"\n]*)"$/gm)];
    expect(assignments.map((m) => m[1])).toEqual([HOST_PASSTHROUGH_URL]);
    expect(HOST_PASSTHROUGH_URL).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
  });
});

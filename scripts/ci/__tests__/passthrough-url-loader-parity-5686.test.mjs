// cinatra#5686: the flow service gives the passthrough token and headers only to a step whose
// written `url` is the exact passthrough form. The service keeps its own copy of that form
// (HOST_PASSTHROUGH_URL in docker/wayflow/agent_loader.py); this file pins the copy to core's
// form (HOST_PASSTHROUGH_URL in scripts/ci/lib/passthrough-steps.mjs) and checks that the
// service's credential decision reads that copy. It is a plain reading of the Python source.
// Stated limit: a deliberately disguised alias or reassignment of the constant is not detected.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HOST_PASSTHROUGH_URL } from "../lib/passthrough-steps.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOADER = resolve(HERE, "..", "..", "..", "docker", "wayflow", "agent_loader.py");
const SOURCE = readFileSync(LOADER, "utf8");

/** The text of a top-level `def` or assignment: from its first line to the next top-level line. */
function topLevelBlock(startPattern) {
  const lines = SOURCE.split("\n");
  const start = lines.findIndex((line) => startPattern.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end] === "" || /^[\s)\]}]/.test(lines[end]))) end += 1;
  return lines.slice(start, end).join("\n");
}

describe("the flow service's passthrough url (cinatra#5686)", () => {
  it("is core's exact passthrough form, assigned once (either quote, optional annotation)", () => {
    const assignments = [
      ...SOURCE.matchAll(/^HOST_PASSTHROUGH_URL[ \t]*(?::[^=\n]+)?=[ \t]*(["'])([^"'\n]*)\1[ \t]*(?:#.*)?$/gm),
    ];
    expect(assignments.map((m) => m[2])).toEqual([HOST_PASSTHROUGH_URL]);
    expect(HOST_PASSTHROUGH_URL).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
  });

  it("is the key the credential decision reads for the passthrough route", () => {
    const routes = topLevelBlock(/^_HOST_ROUTE_WRITTEN_URLS\b/);
    expect(routes).not.toBeNull();
    expect(routes).toMatch(/^\s+HOST_PASSTHROUGH_URL:\s*["']passthrough["'],$/m);

    const decision = topLevelBlock(/^def _step_host_route\(/);
    expect(decision).not.toBeNull();
    expect(decision).toMatch(/\b_HOST_ROUTE_WRITTEN_URLS\.get\(/);

    const patch = topLevelBlock(/^def _patch_api_call_step_bridge_token\(/);
    expect(patch).not.toBeNull();
    expect(patch).toMatch(/\b_route = _step_host_route\(/);
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { compileOasAgentJson } from "../oas-compiler";
import { scanOasForRuntimeInvariantFindings } from "../validate-oas-runtime-invariants";

// red-first-pin: accepts the mounted Vellith MapNode claim flow at install (#5571)
it("accepts the mounted Vellith MapNode claim flow at install (#5571)", async () => {
  const oasSourcePath = fileURLToPath(
    new URL("../../../../docker/wayflow/tests/vellith-map.json", import.meta.url),
  );
  const oasSource = readFileSync(oasSourcePath);
  expect(scanOasForRuntimeInvariantFindings(JSON.parse(oasSource.toString("utf8")))).toEqual([]);
  const compiled = await compileOasAgentJson({
    packageName: "@example-org/vellith-worker",
    oasSourcePath,
    oasSource,
  });
  expect(compiled).toMatchObject({ ok: true });
});

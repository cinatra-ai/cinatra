// cinatra#7704: the import of an agent file (detectSpdxLicense) refuses a folder exactly
// where the check reports the license of an agent with the same files.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { LICENSE_CASES } from "../../../../scripts/extensions/__tests__/agent-license-cases.mjs";
import { checkExtensionFiles } from "../../check/src/index.mjs";
import { detectSpdxLicense } from "../license-detection";

const root = mkdtempSync(join(tmpdir(), "license-check-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The import reads an SPDX header when package.json names no license at all; the check asks
// for the entry there, as it did before. A stated limit, not a case of the table.
describe.each(LICENSE_CASES)("%s", (_case, license, more) => {
  it("is refused by the import where the check reports it", async () => {
    const files: Record<string, string> = { "package.json": JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", ...license, cinatra: { kind: "agent" } }), ...more };
    const folder = mkdtempSync(join(root, "agent-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), content);
    }
    const reported = checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.some((f: { rule: string }) => f.rule.startsWith("manifest.license-") && !f.rule.startsWith("manifest.license-text"));
    expect((await detectSpdxLicense(folder)).tier === "reject").toBe(reported);
  });
});

// cinatra#7019: the import of an agent file refuses nothing by the rules that refuse only in the check of a
// repository and at a submission, so its answer gives them as warnings, not as errors.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageNames: async () => new Map() }));

import { checkExtensionFiles } from "../../../extensions/check/src/index.mjs";
import { checkImportedArchive } from "../import-check";
import { createZipBuffer } from "../zip-helpers";

const FILES = [
  {
    name: "package.json",
    content: JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", llmRequirements: "example-a" } }),
  },
  { name: "cinatra/oas.json", content: JSON.stringify({ component_type: "Flow" }) },
];
const RULES = ["flow.compile-refused", "manifest.agent-llm-requirements-malformed"];

describe("the check of an imported archive", () => {
  it("warns of what the check of the repository refuses and an installation does not", async () => {
    const raw = checkExtensionFiles(FILES.map(({ name, content }) => ({ path: name, bytes: Buffer.from(content) }))).findings as Array<{ rule: string; severity?: string }>;
    expect(raw.filter((f) => RULES.includes(f.rule)).map((f) => f.severity ?? "error")).not.toContain("advisory");

    const answer = await checkImportedArchive(createZipBuffer(FILES).toString("base64"));
    expect(answer.state, answer.reason).toBe("checked");
    const told = (answer.findings ?? []).filter((f) => RULES.includes(f.rule));
    expect([...new Set(told.map((f) => f.rule))].sort()).toEqual(RULES);
    expect(new Set(told.map((f) => f.severity))).toEqual(new Set(["warning"]));
  });
});

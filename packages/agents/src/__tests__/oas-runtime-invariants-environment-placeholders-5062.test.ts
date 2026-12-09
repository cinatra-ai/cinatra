/**
 * cinatra#5062: a flow may carry `{{CINATRA_BASE_URL}}` and no other
 * environment placeholder (`{{UPPER_CASE}}`, no spaces).
 *
 * The flow service fills only the base URL placeholder and refuses a flow that
 * carries another name (docker/wayflow/agent_loader.py, `_substitute_placeholders`).
 * The host refuses the same flow first: in the review and lint
 * (`scanOasForRuntimeInvariantFindings`, OAS-RUNTIME-017), at install
 * (`scanOasForInstallFindings`) and in the compile that the ZIP import, the
 * registry install and the publish run (`compileOasAgentJson`).
 *
 * The fleet sweep over every pinned pack (no finding of any code) is
 * `oas-runtime-invariants.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  scanOasForInstallFindings,
  scanOasForRuntimeInvariantFindings,
} from "../validate-oas-runtime-invariants";
import { compileOasAgentJson } from "../oas-compiler";

type Node = Record<string, unknown>;

function flow(url: string, prompt = "Hello {{ cinatra_run_id }}"): Node {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "example-org-fixture",
    name: "Fixture",
    metadata: { cinatra: { packageName: "@example-org/fixture", type: "leaf" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "call" }, { $component_ref: "end" }],
    control_flow_connections: [],
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "start", inputs: [] },
      call: {
        component_type: "ApiNode",
        id: "call",
        name: "call",
        url,
        http_method: "POST",
        data: { note: prompt },
        inputs: [],
        outputs: [],
      },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    },
  };
}

const refusals = (doc: Node) =>
  scanOasForRuntimeInvariantFindings(doc).filter((f) => f.code === "OAS-RUNTIME-017");

describe("OAS-RUNTIME-017: only the base URL placeholder (cinatra#5062)", () => {
  it("refuses another environment placeholder and names it and the flow", () => {
    const doc = flow("{{CINATRA_BASE_URL}}/api/x", "key {{SOME_SERVICE_SECRET}}");
    const findings = refusals(doc);
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe("blocker");
    expect(findings[0].message).toContain("@example-org/fixture");
    expect(findings[0].message).toContain("{{SOME_SERVICE_SECRET}}");
    expect(findings[0].message).toContain("{{CINATRA_BASE_URL}}");
  });

  it("refuses a placeholder in an object key, and lists each name once", () => {
    const doc = flow("{{OTHER_HOST}}/api");
    (doc.$referenced_components as Record<string, Node>).call.headers = {
      "{{KEY_NAME}}": "{{OTHER_HOST}}",
    };
    const [finding] = refusals(doc);
    expect(finding.message).toContain("{{OTHER_HOST}}");
    expect(finding.message).toContain("{{KEY_NAME}}");
    expect(finding.message.split("{{OTHER_HOST}}")).toHaveLength(2);
  });

  it("lists at most ten names, then the count of the rest", () => {
    const many = Array.from({ length: 25 }, (_, i) => `{{NAME_${String(i).padStart(2, "0")}}}`);
    const [finding] = refusals(flow("{{CINATRA_BASE_URL}}/api/x", many.join(" ")));
    expect(finding.message.match(/\{\{NAME_/g)).toHaveLength(10);
    expect(finding.message).toContain("{{NAME_09}}");
    expect(finding.message).not.toContain("{{NAME_10}}");
    expect(finding.message).toContain("and 15 more");
  });

  it("accepts the base URL placeholder and the engine's own template inputs", () => {
    for (const prompt of [
      "{{ cinatra_run_id }}",
      "{{cinatra_run_id}}",
      "{{ NAME }}",
      "{{ x | tojson }}",
      "{{1ABC}}",
      "{{}}",
      "${SOME_ENV}",
    ]) {
      expect(refusals(flow("{{CINATRA_BASE_URL}}/api/x", prompt))).toEqual([]);
    }
  });

  it("refuses the flow at install", () => {
    const findings = scanOasForInstallFindings(
      flow("{{SOME_SERVICE_SECRET}}/api"),
      "@example-org/installed",
    );
    const refusal = findings.find((f) => f.code === "OAS-RUNTIME-017");
    expect(refusal?.message).toContain("@example-org/installed");
    expect(refusal?.message).toContain("{{SOME_SERVICE_SECRET}}");
    expect(
      scanOasForInstallFindings(flow("{{CINATRA_BASE_URL}}/api"), "@example-org/installed")
        .filter((f) => f.code === "OAS-RUNTIME-017"),
    ).toEqual([]);
  });
});

describe("compileOasAgentJson refuses another environment placeholder (cinatra#5062)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "oas-env-placeholder-5062-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const compile = (doc: Node) =>
    compileOasAgentJson({
      packageName: "@example-org/fixture",
      oasSourcePath: path.join(dir, "cinatra", "oas.json"),
      oasSource: Buffer.from(JSON.stringify(doc), "utf8"),
    });

  it("refuses the compile and names the placeholder and the package", async () => {
    const result = await compile(flow("{{CINATRA_BASE_URL}}/x", "{{SOME_SERVICE_SECRET}}"));
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain("ENV_PLACEHOLDER_REFUSED");
    expect(error).toContain("{{SOME_SERVICE_SECRET}}");
    expect(error).toContain("@example-org/fixture");
  });

  it("does not refuse a flow that carries only the base URL placeholder", async () => {
    const result = await compile(flow("{{CINATRA_BASE_URL}}/x"));
    if (!result.ok) expect(result.error).not.toContain("ENV_PLACEHOLDER_REFUSED");
  });
});

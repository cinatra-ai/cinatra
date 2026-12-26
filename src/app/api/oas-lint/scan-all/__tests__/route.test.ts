/**
 * /api/oas-lint/scan-all route tests.
 *
 * The endpoint is dispatched by `@cinatra-ai/lint-policy-agent`'s single ApiNode
 * inside the WayFlow runtime. Auth is bridge-token only (matching the
 * /api/llm-bridge pattern). Response shape:
 *
 *   { ok: true, source: "agent-lint-policy", rulesRun: string[], findings: ReviewFinding[] }
 *
 * Tests cover: bridge-token auth (401 on missing/wrong token, 200 on
 * valid), body validation (400 on malformed OAS or missing oasJson),
 * source stamping (every finding gets `source: "agent-lint-policy"`),
 * and the rulesRun manifest.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: vi.fn(),
}));

// The route runs ONE shared function, `runLintPolicyScan` (cinatra#6323); its
// scanners are tested where they live (packages/agents). The per-scanner
// exports the route called before stay mocked as empty so this file also runs
// against that earlier route.
vi.mock("@cinatra-ai/agents/mcp-handlers", () => ({
  runLintPolicyScan: vi.fn(() => []),
  LINT_POLICY_RULES_RUN: ["made_up_rule_one", "made_up_rule_two"],
  scanOasForLiteralSecrets: vi.fn(() => []),
  scanOasForUntrustedUrls: vi.fn(() => []),
  scanOasForLlmBridgeWiring: vi.fn(() => []),
  scanOasForLlmMetadata: vi.fn(() => []),
  scanOasForStartNodeInputsWithoutRequired: vi.fn(() => []),
  scanOasForPackageVersionSync: vi.fn(() => []),
  scanAgentForRequiredLicense: vi.fn(() => []),
  scanOasForArtifactParityFindings: vi.fn(() => []),
}));

import { POST } from "../route";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";
import type { ReviewFinding } from "@cinatra-ai/agents";
import { runLintPolicyScan } from "@cinatra-ai/agents/mcp-handlers";

const isAuthorizedBridgeRequestMock = vi.mocked(isAuthorizedBridgeRequest);
const runLintPolicyScanMock = vi.mocked(runLintPolicyScan);

function makeReq(body: unknown): Request {
  return new Request("http://localhost:3000/api/oas-lint/scan-all", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  isAuthorizedBridgeRequestMock.mockReturnValue(true);
  runLintPolicyScanMock.mockReturnValue([]);
});

describe("POST /api/oas-lint/scan-all — auth", () => {
  it("returns 401 when bridge token check fails", async () => {
    isAuthorizedBridgeRequestMock.mockReturnValue(false);
    const res = await POST(makeReq({ oasJson: "{}" }));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("bridge token");
  });

  it("returns 200 when bridge token check passes", async () => {
    const res = await POST(makeReq({ oasJson: "{}" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});

describe("POST /api/oas-lint/scan-all — request validation", () => {
  it("returns 400 when oasJson is missing", async () => {
    const res = await POST(makeReq({}));
    expect(res.status).toBe(400);
  });

  it("returns 400 when oasJson is a non-JSON string", async () => {
    const res = await POST(makeReq({ oasJson: "{ malformed" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("JSON object");
  });

  it("accepts a JSON-stringified OAS body", async () => {
    const res = await POST(
      makeReq({ oasJson: JSON.stringify({ component_type: "Flow", id: "x" }) }),
    );
    expect(res.status).toBe(200);
  });

  it("accepts a parsed-object OAS body", async () => {
    const res = await POST(
      makeReq({ oasJson: { component_type: "Flow", id: "x" } }),
    );
    expect(res.status).toBe(200);
  });
});

describe("POST /api/oas-lint/scan-all — response shape", () => {
  it("returns { ok: true, source: 'agent-lint-policy', rulesRun, findings: '[]' } for a clean OAS", async () => {
    const res = await POST(makeReq({ oasJson: "{}" }));
    const body = (await res.json()) as {
      ok: boolean;
      source: string;
      rulesRun: string[];
      findings: string;
    };
    expect(body.ok).toBe(true);
    expect(body.source).toBe("agent-lint-policy");
    // The rule list is the shared check's own list.
    expect(body.rulesRun).toEqual(["made_up_rule_one", "made_up_rule_two"]);
    // findings is JSON-stringified to match the ApiNode's declared
    // `findings: string` output type (downstream OutputMessageNode
    // renders it into conversation history for A2A consumption).
    expect(typeof body.findings).toBe("string");
    expect(JSON.parse(body.findings)).toEqual([]);
  });

  it("runs the shared rule check once, on the parsed OAS and the parsed package.json", async () => {
    const pkg = { name: "@example-org/made-up-agent", version: "0.0.1", license: "Apache-2.0" };
    await POST(makeReq({ oasJson: JSON.stringify({ id: "made-up" }), packageJson: JSON.stringify(pkg) }));
    expect(runLintPolicyScanMock).toHaveBeenCalledTimes(1);
    expect(runLintPolicyScanMock).toHaveBeenCalledWith({ id: "made-up" }, pkg);
  });

  it("passes no package.json when none is given or it is not a JSON object", async () => {
    await POST(makeReq({ oasJson: "{}" }));
    await POST(makeReq({ oasJson: "{}", packageJson: "" }));
    expect(runLintPolicyScanMock.mock.calls.map((c) => c[1])).toEqual([null, null]);
  });

  it("returns every finding of the shared check, stamped with the policy source", async () => {
    runLintPolicyScanMock.mockReturnValue([
      { code: "made_up_blocker", severity: "blocker", message: "m1", source: "deterministic" },
      { code: "OAS-RUNTIME-009", severity: "warning", message: "m2", source: "deterministic" },
    ]);
    const res = await POST(makeReq({ oasJson: "{}" }));
    const body = (await res.json()) as { findings: string };
    const findings = JSON.parse(body.findings) as ReviewFinding[];
    expect(findings.map((f) => [f.code, f.severity, f.source])).toEqual([
      ["made_up_blocker", "blocker", "agent-lint-policy"],
      ["OAS-RUNTIME-009", "warning", "agent-lint-policy"],
    ]);
  });
});

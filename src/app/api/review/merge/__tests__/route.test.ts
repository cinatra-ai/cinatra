/**
 * /api/review/merge route tests.
 *
 * Tests the canonical aggregation boundary used by
 * `@cinatra/agent-creation-finalizer`'s merge_review ApiNode. The advisory
 * lanes are the lanes that reviewer agents declare in their manifests
 * (cinatra#5378); the declared list is replaced here by made-up agents of
 * scope example-org, so core names none of them. Verifies:
 *
 *   - bridge-token auth (401 on missing/wrong)
 *   - empty / missing inputs handled gracefully (no crash)
 *   - normalizeReviewFindings is applied (LLM blockers downgraded)
 *   - bucket partitioning (blockers / warnings / suggestions)
 *   - response shape: { ok: true, merged: string (JSON) }
 *   - malformed JSON in any lane → synthetic `review_parse_error` warning, no crash
 *   - lanes merge in declared order; an undeclared or repeated lane and an
 *     old per-reviewer field get a 400 with a plain message
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/wayflow-bridge-auth", () => ({
  isAuthorizedBridgeRequest: vi.fn(),
}));

const generated = vi.hoisted(() => ({
  reviewers: [] as Array<{ lane: string; packageName: string; skipOneStepFlow: boolean }>,
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get GENERATED_NEW_AGENT_REVIEWERS() {
    return generated.reviewers;
  },
}));

// The package index pulls workspace packages that the host-app vitest runtime
// cannot load, so the index is replaced by the real modules behind the three
// names the route uses.
vi.mock("@cinatra-ai/agents", async () => {
  const { mergeReviewLanes, restampLaneSource } = await import(
    "../../../../../../packages/agents/src/review-merge"
  );
  const { BLOCKER_AUTHORIZED_SOURCES } = await import(
    "../../../../../../packages/agents/src/validate-agent-json"
  );
  return { BLOCKER_AUTHORIZED_SOURCES, mergeReviewLanes, restampLaneSource };
});

import { POST } from "../route";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

// Local type alias — avoids pulling the heavy @cinatra-ai/agents barrel into
// the host-app test runtime.
type ReviewFinding = {
  code: string;
  severity: "blocker" | "warning" | "suggestion";
  message: string;
  source: string;
};

type Merged = {
  blockers: ReviewFinding[];
  warnings: ReviewFinding[];
  suggestions: ReviewFinding[];
  findings: ReviewFinding[];
};

const isAuthMock = vi.mocked(isAuthorizedBridgeRequest);

function makeReq(body: unknown): Request {
  return new Request("http://localhost:3000/api/review/merge", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
    body: JSON.stringify(body),
  });
}

function lane(name: string, findings: string): { lane: string; findings: string } {
  return { lane: name, findings };
}

async function mergedOf(res: Response): Promise<Merged> {
  const body = (await res.json()) as { merged: string };
  return JSON.parse(body.merged) as Merged;
}

function finding(
  code: string,
  severity: ReviewFinding["severity"],
  source: string,
): ReviewFinding {
  return { code, severity, message: `message ${code}`, source };
}

beforeEach(() => {
  vi.clearAllMocks();
  isAuthMock.mockReturnValue(true);
  generated.reviewers = [
    { lane: "example-alpha", packageName: "@example-org/alpha-agent", skipOneStepFlow: false },
    { lane: "example-beta", packageName: "@example-org/beta-agent", skipOneStepFlow: true },
    { lane: "example-gamma", packageName: "@example-org/gamma-agent", skipOneStepFlow: false },
  ];
});

describe("POST /api/review/merge — auth", () => {
  it("returns 401 when bridge token check fails", async () => {
    isAuthMock.mockReturnValue(false);
    const res = await POST(makeReq({}));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/review/merge — happy path", () => {
  it("returns ok=true + empty bucketed merged for all-empty inputs", async () => {
    const res = await POST(
      makeReq({
        lintFindings: "[]",
        advisoryFindings: [
          lane("example-alpha", "[]"),
          lane("example-beta", "[]"),
          lane("example-gamma", "[]"),
        ],
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; merged: string };
    expect(body.ok).toBe(true);
    const merged = JSON.parse(body.merged) as Merged;
    expect(merged.blockers).toEqual([]);
    expect(merged.warnings).toEqual([]);
    expect(merged.suggestions).toEqual([]);
    expect(merged.findings).toEqual([]);
  });

  // red-first-expect: expected [] to deeply equal [ { code: 'alpha_x', …(3) } ]
  it("partitions findings into blockers/warnings/suggestions buckets", async () => {
    const lintFinding = finding("literal_secrets_in_oas", "blocker", "rule-check");
    const alphaWarning = finding("alpha_x", "warning", "agent-example-alpha");
    const betaSuggestion = finding("beta_x", "suggestion", "agent-example-beta");

    const res = await POST(
      makeReq({
        lintFindings: JSON.stringify([lintFinding]),
        advisoryFindings: [
          lane("example-alpha", JSON.stringify([alphaWarning])),
          lane("example-beta", JSON.stringify([betaSuggestion])),
        ],
      }),
    );
    const merged = await mergedOf(res);
    expect(merged.blockers).toEqual([lintFinding]);
    expect(merged.warnings).toEqual([alphaWarning]);
    expect(merged.suggestions).toEqual([betaSuggestion]);
  });
});

describe("POST /api/review/merge — blocker-authority enforcement", () => {
  // red-first-expect: expected [] to deeply equal [ { code: 'llm_x', …(3) } ]
  it("downgrades a `blocker` from a declared lane to `warning`", async () => {
    const llmBlocker = finding("llm_x", "blocker", "agent-example-beta");
    const res = await POST(
      makeReq({
        advisoryFindings: [lane("example-beta", JSON.stringify([llmBlocker]))],
      }),
    );
    const merged = await mergedOf(res);
    expect(merged.blockers).toEqual([]);
    expect(merged.warnings).toEqual([{ ...llmBlocker, severity: "warning" }]);
  });

  it("preserves a `blocker` from the lint lane", async () => {
    const lintBlocker = finding("lint_x", "blocker", "rule-check");
    const res = await POST(
      makeReq({
        lintFindings: JSON.stringify([lintBlocker]),
        advisoryFindings: [],
      }),
    );
    const merged = await mergedOf(res);
    expect(merged.blockers).toEqual([lintBlocker]);
  });

  // red-first-expect: expected [] to deeply equal [ { code: 'spoof_x', …(3) } ]
  it("re-stamps a spoofed lint source from a declared lane (cannot escape the downgrade)", async () => {
    const spoofed = finding("spoof_x", "blocker", "rule-check");
    const res = await POST(
      makeReq({
        advisoryFindings: [lane("example-alpha", JSON.stringify([spoofed]))],
      }),
    );
    const merged = await mergedOf(res);
    expect(merged.blockers).toEqual([]);
    expect(merged.warnings).toEqual([
      { ...spoofed, source: "agent-example-alpha", severity: "warning" },
    ]);
  });
});

describe("POST /api/review/merge — malformed input handling", () => {
  it("emits a synthetic `review_parse_error` warning when a lane returns non-JSON", async () => {
    const res = await POST(
      makeReq({
        lintFindings: "{ broken json",
        advisoryFindings: [lane("example-alpha", "[]")],
      }),
    );
    expect(res.status).toBe(200);
    const merged = await mergedOf(res);
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings[0].code).toBe("review_parse_error");
    expect(merged.warnings[0].source).toBe("rule-check");
  });

  // red-first-expect: expected false to be true // Object.is equality
  it("emits a synthetic `review_parse_error` warning when a lane returns a non-array JSON", async () => {
    const res = await POST(
      makeReq({
        lintFindings: "[]",
        advisoryFindings: [lane("example-alpha", '{"not":"an array"}')],
      }),
    );
    const merged = await mergedOf(res);
    expect(
      merged.warnings.some(
        (f) => f.code === "review_parse_error" && f.source === "agent-example-alpha",
      ),
    ).toBe(true);
  });

  it("treats missing lane inputs as empty arrays", async () => {
    // No fields supplied at all — should not crash; merged is fully empty.
    const res = await POST(makeReq({}));
    expect(res.status).toBe(200);
    const merged = await mergedOf(res);
    expect(merged.findings).toEqual([]);
  });

  it("answers 400 with a plain message for a body that is not JSON", async () => {
    const res = await POST(
      new Request("http://localhost:3000/api/review/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
        body: "{ not json",
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error.length).toBeGreaterThan(0);
  });

  // red-first-expect: expected 200 to be 400 // Object.is equality
  it("answers 400 when advisoryFindings is not a list of { lane, findings }", async () => {
    const res = await POST(makeReq({ advisoryFindings: { "example-alpha": "[]" } }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/^invalid request body: advisoryFindings/);
  });

  // red-first-expect: expected 200 to be 400 // Object.is equality
  it("answers 400 for a lane that no agent declares, naming the declared lanes", async () => {
    const res = await POST(
      makeReq({ advisoryFindings: [lane("example-delta", "[]")] }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toContain('"example-delta"');
    expect(body.error).toContain("example-alpha, example-beta, example-gamma");
  });

  // red-first-expect: expected 200 to be 400 // Object.is equality
  it("answers 400 for a lane named twice", async () => {
    const res = await POST(
      makeReq({
        advisoryFindings: [lane("example-alpha", "[]"), lane("example-alpha", "[]")],
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("more than once");
  });

  // red-first-expect: expected 200 to be 400 // Object.is equality
  it("answers 400 for a per-reviewer `<name>Findings` field instead of dropping its findings", async () => {
    const res = await POST(
      makeReq({
        lintFindings: "[]",
        alphaFindings: JSON.stringify([finding("a", "warning", "agent-example-alpha")]),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('"alphaFindings"');
    expect(body.error).toContain("advisoryFindings");
  });

  it("gives a declared lane named like the rule check no right to block", async () => {
    const blocker = finding("made_up", "blocker", "rule-check");
    for (const name of ["lint-policy", "rule-check"]) {
      generated.reviewers = [{ lane: name, packageName: "@example-org/policy-agent", skipOneStepFlow: false }];
      const res = await POST(makeReq({ advisoryFindings: [lane(name, JSON.stringify([blocker]))] }));
      const merged = await mergedOf(res);
      expect(merged.blockers).toEqual([]);
      expect(merged.warnings).toEqual([{ ...blocker, source: `agent-${name}`, severity: "warning" }]);
    }
  });
});

describe("POST /api/review/merge — ordering", () => {
  // red-first-expect: expected [ { code: 'a', …(3) } ] to deeply equal [ { code: 'a', …(3) }, …(3) ]
  it("merges the lanes in the declared order, whatever the order of the body", async () => {
    const lint = finding("a", "suggestion", "rule-check");
    const alpha = finding("b", "suggestion", "agent-example-alpha");
    const beta = finding("c", "suggestion", "agent-example-beta");
    const gamma = finding("d", "suggestion", "agent-example-gamma");
    const res = await POST(
      makeReq({
        lintFindings: JSON.stringify([lint]),
        advisoryFindings: [
          lane("example-gamma", JSON.stringify([gamma])),
          lane("example-alpha", JSON.stringify([alpha])),
          lane("example-beta", JSON.stringify([beta])),
        ],
      }),
    );
    const merged = await mergedOf(res);
    expect(merged.findings).toEqual([lint, alpha, beta, gamma]);
  });

  // red-first-expect: expected [] to deeply equal [ { code: 'o', …(3) } ]
  it("takes a reviewer that appears in the declared list with no change in the route", async () => {
    generated.reviewers = [
      { lane: "example-omega", packageName: "@example-org/omega-agent", skipOneStepFlow: false },
    ];
    const omega = finding("o", "blocker", "agent-example-omega");
    const res = await POST(
      makeReq({ advisoryFindings: [lane("example-omega", JSON.stringify([omega]))] }),
    );
    expect(res.status).toBe(200);
    const merged = await mergedOf(res);
    expect(merged.blockers).toEqual([]);
    expect(merged.warnings).toEqual([{ ...omega, severity: "warning" }]);
  });
});

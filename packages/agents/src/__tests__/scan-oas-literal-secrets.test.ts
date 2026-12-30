/**
 * Regression coverage for scanOasForLiteralSecrets.
 *
 * Locks the scanner contract:
 *   - Walks the scanned OAS field set (body, config, headers, params,
 *     system_prompt, prompt_template, message) for high-entropy literal
 *     credential patterns (sk-*, gho_*, ya29.*, xoxb-*, AKIA*, JWT).
 *   - Ignores Jinja `{{var}}`, env-style `${VAR}`, angle-bracket placeholders,
 *     explicit redaction markers, low-entropy strings, top-level package
 *     description, and Markdown documentation examples in description fields.
 *
 * The implementation must report deterministic blocker findings for literal
 * credentials in scanned fields while allowing placeholder and redacted examples.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/scan-oas-literal-secrets.test.ts
 */
import { describe, expect, it } from "vitest";

import { detectCredentialPattern, scanOasForLiteralSecrets } from "../validate-agent-json";

// ---------------------------------------------------------------------------
// Minimal OAS Flow 26.1.0 fixture builders. Each helper hosts a single
// scanned field on a referenced component so the scan has a concrete path.
// ---------------------------------------------------------------------------

type OasFixture = Record<string, unknown>;

function buildOasWithApiNodeBody(body: Record<string, unknown>): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Test fixture",
    metadata: { cinatra: { type: "node" } },
    nodes: [{ $component_ref: "start" }, { $component_ref: "api_step" }, { $component_ref: "end" }],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start" },
      end: { component_type: "EndNode", id: "end" },
      api_step: {
        component_type: "ApiNode",
        id: "api_step",
        url: "{{CINATRA_BASE_URL}}/api/echo",
        method: "POST",
        body,
      },
    },
  };
}

function buildOasWithApiNodeHeaders(headers: Record<string, string>): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Test fixture",
    metadata: { cinatra: { type: "node" } },
    nodes: [],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      api_step: {
        component_type: "ApiNode",
        id: "api_step",
        url: "https://example.com",
        method: "GET",
        headers,
      },
    },
  };
}

function buildOasWithApiNodeData(data: Record<string, unknown>): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Test fixture",
    metadata: { cinatra: { type: "node" } },
    nodes: [],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      api_step: {
        component_type: "ApiNode",
        id: "api_step",
        url: "{{CINATRA_BASE_URL}}/api/echo",
        method: "POST",
        data,
      },
    },
  };
}

function buildOasWithAgentSystemPrompt(systemPrompt: string): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Test fixture",
    metadata: { cinatra: { type: "node" } },
    nodes: [],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      agent_one: {
        component_type: "Agent",
        id: "agent_one",
        system_prompt: systemPrompt,
      },
    },
  };
}

function buildOasWithMcpToolboxConfig(config: Record<string, unknown>): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Test fixture",
    metadata: { cinatra: { type: "node" } },
    nodes: [],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      mcp_box: {
        component_type: "MCPToolBox",
        id: "mcp_box",
        url: "{{CINATRA_BASE_URL}}/api/mcp",
        config,
      },
    },
  };
}

function buildOasWithApiNodeDescription(description: string): OasFixture {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "test-flow",
    name: "Test Flow",
    description: "Reviews generated email drafts for quality, tone, and accuracy.",
    metadata: { cinatra: { type: "node" } },
    nodes: [],
    start_node: { $component_ref: "start" },
    control_flow_connections: [],
    $referenced_components: {
      api_step: {
        component_type: "ApiNode",
        id: "api_step",
        description,
        url: "{{CINATRA_BASE_URL}}/api/echo",
        method: "POST",
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Positive fixtures — each MUST yield at least one ReviewFinding.
// ---------------------------------------------------------------------------

const POSITIVE_FIXTURES: Array<{ name: string; oas: OasFixture }> = [
  {
    name: "OpenAI sk- prefix in ApiNode body Authorization",
    oas: buildOasWithApiNodeBody({
      Authorization: "Bearer sk-1234567890abcdef1234567890abcdef",
    }),
  },
  {
    name: "GitHub ghp_ PAT in ApiNode headers",
    oas: buildOasWithApiNodeHeaders({
      "x-github-token": "ghp_1234567890abcdef1234567890abcdef1234567890",
    }),
  },
  {
    name: "AWS AKIA prefix in ApiNode data",
    oas: buildOasWithApiNodeData({
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    }),
  },
  {
    name: "Google OAuth ya29. token in Agent system_prompt",
    oas: buildOasWithAgentSystemPrompt(
      "Use this token to call the API: ya29.A0AVA9y1aABcDeFgHiJkLmNoPqRsTuVwXyZ1234567890abcdefg",
    ),
  },
  {
    name: "Slack xoxb- bot token in MCPToolBox config",
    oas: buildOasWithMcpToolboxConfig({
      slack_token: "xoxb-1234-5678-abcdefghijklmnopqrstuvwxyz",
    }),
  },
  {
    name: "JWT-shaped credential in ApiNode body",
    oas: buildOasWithApiNodeBody({
      Authorization:
        "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signature",
    }),
  },
];

// ---------------------------------------------------------------------------
// Negative fixtures — each MUST yield zero findings.
// ---------------------------------------------------------------------------

const NEGATIVE_FIXTURES: Array<{ name: string; oas: OasFixture }> = [
  {
    name: "Jinja placeholder Bearer {{token}}",
    oas: buildOasWithApiNodeBody({ Authorization: "Bearer {{token}}" }),
  },
  {
    name: "Env-style placeholder Bearer ${TOKEN}",
    oas: buildOasWithApiNodeBody({ Authorization: "Bearer ${TOKEN}" }),
  },
  {
    name: "Bare env-style placeholder ${TOKEN} in headers",
    oas: buildOasWithApiNodeHeaders({ "x-api-token": "${TOKEN}" }),
  },
  {
    name: "Angle-bracket placeholder Bearer <API_KEY>",
    oas: buildOasWithApiNodeBody({ Authorization: "Bearer <API_KEY>" }),
  },
  {
    name: "Angle-bracket placeholder <SECRET> in data",
    oas: buildOasWithApiNodeData({ secret: "<SECRET>" }),
  },
  {
    name: 'Explicit redaction marker "***"',
    oas: buildOasWithApiNodeHeaders({ Authorization: "***" }),
  },
  {
    name: 'Explicit redaction marker "REDACTED"',
    oas: buildOasWithApiNodeHeaders({ Authorization: "REDACTED" }),
  },
  {
    name: "Explicit example marker sk-EXAMPLE",
    oas: buildOasWithApiNodeBody({ Authorization: "Bearer sk-EXAMPLE" }),
  },
  {
    name: "Short low-entropy strings (true, v1, 1.0.0, GET, POST)",
    oas: buildOasWithApiNodeBody({
      enabled: "true",
      version: "v1",
      semver: "1.0.0",
      verb1: "GET",
      verb2: "POST",
    }),
  },
  {
    name: "Top-level package description is NOT scanned",
    oas: {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "test-flow",
      name: "Test Flow",
      description:
        "This package handles sk-1234567890abcdef1234567890abcdef key rotation logic.",
      metadata: { cinatra: { type: "node" } },
      nodes: [],
      start_node: { $component_ref: "start" },
      control_flow_connections: [],
      $referenced_components: {},
    },
  },
  {
    name: "Markdown doc example in description field is NOT scanned",
    oas: buildOasWithApiNodeDescription(
      "Use `sk-1234567890abcdef1234567890abcdef` as your API key",
    ),
  },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("scanOasForLiteralSecrets — positive fixtures yield findings", () => {
  it.each(POSITIVE_FIXTURES)("$name", ({ oas }) => {
    const findings = scanOasForLiteralSecrets(oas);
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding).toMatchObject({
        code: expect.any(String),
        severity: "blocker",
        message: expect.any(String),
        source: "deterministic",
      });
    }
  });

  it("at least one positive fixture emits a 'literal credential' or 'literal secret' message", () => {
    const allMessages = POSITIVE_FIXTURES.flatMap(({ oas }) =>
      scanOasForLiteralSecrets(oas).map((f: { message: string }) => f.message),
    );
    const matched = allMessages.some((m) =>
      /literal credential|literal secret/i.test(m),
    );
    expect(matched).toBe(true);
  });
});

describe("scanOasForLiteralSecrets — negative fixtures yield zero findings", () => {
  it.each(NEGATIVE_FIXTURES)("$name", ({ oas }) => {
    const findings = scanOasForLiteralSecrets(oas);
    expect(findings).toEqual([]);
  });
});

// cinatra#8339: a reference excuses a value only when nothing stands beside it, and
// behind Bearer a sample or a mask does so too.
describe("a value with a placeholder in it (cinatra#8339)", () => {
  const tail = "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
  const keys: Array<[string, string]> = [
    ["openai-sk", ["s", "k-"].join("") + tail],
    ["github-pat", ["gh", "p_"].join("") + tail],
    ["google-oauth", ["ya", "29."].join("") + tail],
    ["slack-token", ["xo", "xb-"].join("") + tail],
    ["aws-access-key", ["AK", "IA"].join("") + "QZ7LANTERN2COURI"],
    ["jwt", ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "bGFudGVybi1zaWduZWQ"].join(".")],
    ["high-entropy-token", tail],
  ];

  it.each<[string, (text: string, ref: string) => string]>([
    ["behind it", (text, ref) => `${ref} ${text}`],
    ["before it", (text, ref) => `${text} ${ref}`],
    ["between two", (text, ref) => `${ref} ${text} ${ref}`],
    ["behind three", (text, ref) => `${ref} ${ref} ${ref} ${text}`],
    ["in a JSON file of one line", (text, ref) => `{"url":"${ref}","auth":{"token":"${text}"}}`],
    ["in a header", (text, ref) => `curl -H "Authorization: Bearer ${text}" ${ref}/v1`],
    ["behind Bearer", (text, ref) => `Bearer ${text} ${ref}`],
  ])("finds a key %s, and nothing where a word stands instead", (_where, write) => {
    for (const ref of ["${HOST}", "<API_URL>", "$HOST"]) {
      for (const [pattern, key] of keys) {
        expect([ref, pattern, detectCredentialPattern(write(key, ref))]).toEqual([ref, pattern, pattern]);
      }
      for (const word of ["lantern", "sk-EXAMPLE"]) {
        expect([ref, word, detectCredentialPattern(write(word, ref))]).toEqual([ref, word, null]);
      }
    }
  });

  // Too few different characters for the measure of randomness: only the pattern finds them.
  const plain: Array<[string, string]> = [
    ["openai-sk", ["s", "k-"].join("") + "1234567890abcdef".repeat(2)],
    ["github-pat", ["gh", "p_"].join("") + "QQ77".repeat(6)],
    ["google-oauth", ["ya", "29."].join("") + "QQ77".repeat(6)],
    ["slack-token", ["xo", "xb-"].join("") + "QQ77".repeat(6)],
    ["aws-access-key", ["AK", "IA"].join("") + "QQ77".repeat(4)],
  ];

  it("the plain keys of the next test are found by their pattern alone", () => {
    for (const [pattern, key] of plain) {
      expect([pattern, detectCredentialPattern(key)]).toEqual([pattern, pattern]);
      expect([pattern, detectCredentialPattern(`x${key}`)]).toEqual([pattern, null]);
    }
  });

  it.each(["", "_", "-", ".", "/", "=", ":", " ", "@", "__"])("the place of a finding masks a name with a key joined by %j, on both sides", (sign) => {
    const inner = plain[0][1];
    const long = "notes-for-the-whole-team-about-the-lantern-and-the-tea-that-the-team-has-at-noon";
    const token = ["eyJ" + "QQ77".repeat(3), "eyJ" + "QQ77".repeat(3), "QQ77".repeat(3)].join(".");
    const withSigns: Array<[string, string]> = [["jwt", token], ["high-entropy-token", `${tail.slice(0, 11)}-${tail.slice(11, 22)}_${tail.slice(22)}`]];
    for (const [pattern, key] of [...keys, ...plain, ...withSigns]) {
      for (const word of ["prod", "example", "Notes", "TEAM", "2026", long, `b2b-${long}-b2b`]) {
        for (const name of [`${word}${sign}${key}`, `${key}${sign}${word}`, `${word}${sign}${key}${sign}${word}`, `${word}${sign}${key}.old.md`]) {
          const findings = scanOasForLiteralSecrets({ body: { [name]: { inner } } });
          expect([pattern, name, findings.map((f: { location?: string }) => f.location)]).toEqual([pattern, name, ["body.[masked].inner"]]);
        }
      }
    }
  });

  it("the place of a finding shows every other name", () => {
    const low = plain[0][1];
    const longest = "a-".repeat(100);
    expect(scanOasForLiteralSecrets({ body: { [longest]: low, [`${longest}a`]: low } }).map((f: { location?: string }) => f.location)).toEqual([`body.${longest}`, "body.[masked]"]);
    for (const name of [
      "Authorization", "$referenced_components", "contentMarketingStrategyDocumentId", "sk-EXAMPLE", "notes.md", "über uns", "ya29.md",
      "task-management-overview-notes.md", "risk-assessment-2026-q3-report.md", "help-desk-0.1.24.md", "agent-source-publish-claim-preflight.integration.test.ts",
    ]) {
      expect(scanOasForLiteralSecrets({ body: { [name]: low } }).map((f: { location?: string }) => f.location)).toEqual([`body.${name}`]);
    }
  });

  it("finds a key joined to a reference by a sign that separates words, also behind Bearer", () => {
    for (const ref of ["${HOST}", "<API_URL>", "${EXAMPLE}", "<PLACEHOLDER>"]) {
      for (const [pattern, key] of keys) {
        for (const joint of [",", ":", ";", "|"]) {
          for (const text of [ref + joint + key, key + joint + ref, ref + joint + key + joint + ref]) {
            for (const value of [text, `Bearer ${text}`, ` Bearer ${text}\n`]) {
              expect([value, detectCredentialPattern(value)]).toEqual([value, pattern]);
            }
          }
        }
      }
    }
  });

  it("finds a key behind Bearer beside a sample or a mask, in both orders", () => {
    const joints = [" ", "\n", ",", ";", ":", "|", "(", ")", "[", "]", "<", ">", "{", "}", '"', "'", "`", ", "];
    for (const [pattern, key] of keys) {
      for (const sample of ["REDACTED", "sk-EXAMPLE", "placeholder", "***"]) {
        for (const joint of joints) {
          for (const value of [`Bearer ${sample}${joint}${key}`, `Bearer ${key}${joint}${sample}`]) {
            expect([value, detectCredentialPattern(value)]).toEqual([value, pattern]);
          }
        }
      }
    }
  });

  // This name has the form of a key, so only the placeholder around it excuses it.
  const name = ["AS", "IA"].join("") + "PACIFICREGIONKEY";
  const sample = ["sk", "example", "0123456789abcdef"].join("-");

  it("reports the name and the sample of the next tests when no placeholder excuses them", () => {
    expect(detectCredentialPattern(name)).not.toBeNull();
    expect(detectCredentialPattern(sample)).toBe("openai-sk");
  });

  it.each([
    `{{${name}}}`,
    `{{ ${name} | default("<API_KEY>") }}`,
    `\${${name}}`,
    `<${name}>`,
    `$${name}`,
    "***",
    "REDACTED",
  ])("accepts %s when it is the whole value, white space aside", (placeholder) => {
    for (const value of [placeholder, ` ${placeholder}\n`]) {
      expect([value, detectCredentialPattern(value)]).toEqual([value, null]);
    }
  });

  it.each([
    `{{${name}}}`,
    `\${${name}}`,
    `<${name}>`,
    `$${name}`,
    "***",
    "REDACTED",
    sample,
    ["sk", "your", "openai", "key", "placeholder"].join("-"),
    ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "redacted"].join("."),
  ])("accepts %s when nothing else stands behind Bearer", (placeholder) => {
    for (const value of [`Bearer ${placeholder}`, ` bearer  ${placeholder} \n`]) {
      expect([value, detectCredentialPattern(value)]).toEqual([value, null]);
    }
  });

  // The decision: text beside a placeholder is judged like any other text, so a sample
  // in the form of a key is reported there.
  it("reports a sample in the form of a key when other text stands beside it", () => {
    for (const value of [`Bearer ${sample} \${HOST}`, `Bearer \${HOST},${sample}`, `Send ${sample} to \${HOST}`]) {
      expect([value, detectCredentialPattern(value)]).toEqual([value, "openai-sk"]);
    }
  });
});

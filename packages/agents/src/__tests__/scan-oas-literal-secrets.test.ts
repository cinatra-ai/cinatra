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


// cinatra#8339: a placeholder excuses only itself. Every key here is made up
// and put together at run time.
describe("a key of a known shape beside a placeholder (cinatra#8339)", () => {
  const tail = "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
  const keys: Array<[string, string]> = [
    ["openai-sk", ["s", "k-"].join("") + tail],
    ["github-pat", ["gh", "p_"].join("") + tail],
    ["google-oauth", ["ya", "29."].join("") + tail],
    ["slack-token", ["xo", "xb-"].join("") + tail],
    ["aws-access-key", ["AK", "IA"].join("") + "QZ7LANTERN2COURI"],
    ["jwt", ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "bGFudGVybi1zaWduZWQ"].join(".")],
  ];

  const beside: Array<[string, (key: string) => string]> = [
    ["a text of its own", (key) => key],
    ["a command line", (key) => `curl -H "Authorization: Bearer ${key}" \${BASE_URL}/v1`],
    ["a JSON file of one line", (key) => `{"url":"\${BASE_URL}","auth":{"token":"${key}"}}`],
    ["a system prompt", (key) => `Call <API_URL> with the key ${key}. Never print {{secret}}.`],
    ["a text in braces at both ends", (key) => `{{first}} ${key} {{last}}`],
    ["an assignment", (key) => `API_KEY=${key} HOST=\${HOST}`],
    ["an address", (key) => `\${BASE_URL}/in?token=${key}&mode=1`],
    ["a path", (key) => `<BASE_URL>/v1/keys/${key}/use`],
    ["the end of a sentence", (key) => `Use {{name}}. The key is ${key}.`],
    ["an exclamation", (key) => `Use {{name}}, never share ${key}!`],
    ["bold text", (key) => `Set \${HOST} and **${key}**.`],
    ["a bold sentence", (key) => `Set \${HOST}. **The key is ${key}.**`],
    ["a bold word with its full stop", (key) => `Set \${HOST} and **${key}.**`],
    ["a text with escaped quotes", (key) => `{"text":"\${TITLE} \\u0022${key}\\u0022"}`],
    ["a text with an escaped line break", (key) => `{"text":"\${TITLE}\\n${key}"}`],
  ];

  it.each(beside)("is found in %s", (_where, write) => {
    for (const [pattern, key] of keys) {
      expect([pattern, detectCredentialPattern(write(key))]).toEqual([pattern, pattern]);
    }
  });

  // A sample of the same shape before the key: every match is judged by itself,
  // and a sample excuses only itself.
  const samples: Record<string, string> = {
    "openai-sk": ["s", "k-"].join("") + "redacted" + tail,
    "github-pat": ["gh", "p_"].join("") + "redacted" + tail,
    "google-oauth": ["ya", "29."].join("") + "redacted" + tail,
    "slack-token": ["xo", "xb-"].join("") + "redacted-" + tail,
    "aws-access-key": ["AK", "IA"].join("") + "IOSFODNN7EXAMPLE",
    jwt: ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJ4In0", "redacted"].join("."),
  };

  // The AWS sample is reported by itself where no placeholder stands (a positive
  // fixture above), so it can prove nothing there.
  const withoutAws = keys.filter(([pattern]) => pattern !== "aws-access-key");
  it.each<[string, typeof keys, (sample: string, key: string) => string]>([
    ["beside it", withoutAws, (sample, key) => `${sample} ${key}`],
    ["in a text", withoutAws, (sample, key) => `Replace ${sample} with ${key} today.`],
    ["in a text with a placeholder", keys, (sample, key) => `Set \${HOST}, not ${sample} but ${key}.`],
  ])("is found after a sample of its shape %s, and the sample alone is not reported", (_where, shapes, write) => {
    for (const [pattern, key] of shapes) {
      expect([pattern, detectCredentialPattern(write(samples[pattern], key))]).toEqual([pattern, pattern]);
      expect([pattern, detectCredentialPattern(write(samples[pattern], "the key"))]).toEqual([pattern, null]);
    }
  });

  // A name in braces beside other words is a placeholder like any other.
  it.each([
    "Set {{ASIAPACIFICREGIONKEY}} first.",
    "{{ASIAPACIFICREGIONKEY}}",
    "Set <ASIAPACIFICREGIONKEY> first.",
    "Set ${ASIAPACIFICREGIONKEY} first.",
    "Set {{ ASIAPACIFICREGION001 | upper }} first.",
    "Set {{" + ["gh", "p_"].join("") + "yourPersonalAccessTokenHere}} first.",
    ...withoutAws.map(([pattern]) => `Set {{ ${samples[pattern]} }} first.`),
  ])("reports no placeholder in %s", (value) => {
    expect(detectCredentialPattern(value)).toBeNull();
  });

  it("is found as a literal in an expression", () => {
    const letters: [string, string] = ["aws-access-key", ["AK", "IA"].join("") + "QZLANTERNCOURTYA"];
    expect(detectCredentialPattern(`Send {{ token | default("${letters[1]}") }} now.`)).toBe(letters[0]);
    for (const [pattern, key] of keys) {
      const expression = `{{ token | default("${key}") }}`;
      for (const value of [
        `Send ${expression} now.`,
        `Send {{${key}}} now.`,
        `Call \${BASE_URL} with ${expression} now.`,
        `Call <API_URL> with ${expression} now.`,
        `{{first}} and ${expression}`,
        expression,
      ]) {
        expect([value, detectCredentialPattern(value)]).toEqual([value, pattern]);
      }
    }
  });

  it.each([
    (jwt: string) => `the ${"ey" + "J"} prefix marks a token: ${jwt}`,
    (jwt: string) => `\${HOST} takes ${"ey" + "J"}-tokens such as ${jwt}`,
    (jwt: string) => `session=${"ey" + "J"}old,${jwt}`,
  ])("finds a JSON web token after other words that start like one (%#)", (write) => {
    expect(detectCredentialPattern(write(keys[5][1]))).toBe("jwt");
  });

  // Its numbered groups make a Slack token whole, also with letters alone.
  it("finds a Slack token by its numbered groups", () => {
    const token = ["xo", "xb-"].join("") + "1234-5678-abcdefghijklmnopqrstuvwxyz";
    expect(detectCredentialPattern(token)).toBe("slack-token");
    expect(detectCredentialPattern(`\${HOST} ${token}`)).toBe("slack-token");
  });

  it.each([
    "2024-annual-conference",
    "2024-05-17-annual-conference",
    "2024-05-internationalconference",
    "2024-2025-annual-conference",
    "2024-internationalconference",
    "20240517-internationalconference",
    "2024-2025-conference",
    "1234-5678",
  ])("takes no page for a Slack token: %s", (rest) => {
    const page = ["xo", "xb-"].join("") + rest;
    for (const value of [page, `https://acme.io/news/${page}`, `\${BASE_URL}/news/${page}`]) {
      expect([value, detectCredentialPattern(value)]).toEqual([value, null]);
    }
  });

  it.each([
    ["a bot token", "xb-", "2468013579-1357924680246-Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1"],
    ["a bot token with one group", "xb-", "2468013579-Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1"],
    ["a bot token with one group and letters", "xb-", "2468013579-abcdefghijklmnopqrstuvwx"],
    ["a user token", "xp-", "2468013579-1357924680-3692581470-0a1b2c3d4e5f60718293a4b5c6d7e8f9"],
  ])("finds %s", (_kind, end, rest) => {
    const token = "xo" + end + rest;
    for (const value of [token, `\${HOST} ${token}`]) expect(detectCredentialPattern(value)).toBe("slack-token");
  });

  // A short key whose random part is cut into small pieces by "-" and "_".
  it.each([
    ["cut into pieces", "Qz7Lm2X-c9Rv4Tn_8Bw3Ks"],
    ["in the form of a UUID", "3f9a1c2e-7b4d-4e8a-9c1f-5a6b7c8d9e0f"],
    ["of twenty characters", "Qz7Lm2Xc_9Rv4Tn8Bw3K"],
  ])("finds a short key %s", (_how, rest) => {
    const key = ["s", "k-"].join("") + rest;
    for (const value of [key, `"api_key": "${key}",`, `\${HOST} ${key}`]) {
      expect([value, detectCredentialPattern(value)]).toEqual([value, "openai-sk"]);
    }
  });

  it("is found in a field of the definition file", () => {
    const oas = buildOasWithApiNodeBody({ note: `\${BASE_URL} ${keys[1][1]}` });
    const findings = scanOasForLiteralSecrets(oas);
    expect(findings.map((f) => f.code)).toEqual(["literal_credential_detected"]);
    expect(findings[0]!.message).toContain("pattern=github-pat");
    expect(findings[0]!.message).not.toContain(keys[1][1]);
  });

  // A sample and a date are no key, with and without a placeholder.
  it.each([
    "Bearer " + ["s", "k-"].join("") + "example1234567890abcdef",
    "Bearer " + ["s", "k-"].join("") + "redacted-1234567890ab",
    "Use ${OPENAI_API_KEY}, for example " + ["s", "k-"].join("") + "example1234567890abcdef",
    "See https://docs.acme.io/blog/" + ["s", "k-"].join("") + "learn-guide-20240101120000",
    "See ${BASE_URL}/blog/" + ["s", "k-"].join("") + "learn-guide-20240101120000",
    "Read " + ["s", "k-"].join("") + "learn-guide-20240101120000 first.",
    ["s", "k-"].join("") + "learn-guide-20240101120000",
    "See https://docs.acme.io/blog/" + ["s", "k-"].join("") + "learn-guide-20240101T120000Z",
    "https://acme.io/" + ["s", "k-"].join("") + "wirtschaftsforum2025-bratislava",
    "/docs/" + ["s", "k-"].join("") + ["SK", "jahreskonferenz2026"].join("-"),
    ...[
      "backup-2024-01-01T12-00-00Z",
      "backup20240101-notes",
      "release-v20240101",
      ["SK", "1920x1080-banner-image"].join("-"),
      "installGuideForNewBeginners",
      "ticket12345-notes-for-team",
    ].map((name) => "https://acme.io/" + ["s", "k-"].join("") + name),
    "Use \${GITHUB_TOKEN}, e.g. " + ["gh", "p_"].join("") + "yourPersonalAccessTokenHere",
    "Use \${T} like " + ["xo", "xb-"].join("") + "yourSlackBotTokenGoesHere",
  ])("takes no sample or date for a key in %s", (value) => {
    expect(detectCredentialPattern(value)).toBeNull();
  });

  // The text comes from authors, so a long one must not stall the search.
  it("reads a long run of dots at once", () => {
    expect(detectCredentialPattern("${HOST} a" + ".".repeat(300_000) + "b")).toBeNull();
    expect(detectCredentialPattern("${HOST} a" + ".".repeat(300_000))).toBeNull();
  });

  // A name that only starts like a key is no key.
  it.each([
    "{{ASIAPACIFICREGION}}",
    "Set the region to {{ASIAPACIFICREGION}} and the name to {{name}}.",
    "<ASIAPACIFICREGION> and ${ASIAPACIFICREGION}",
    "$ASIAPACIFICREGION",
    "${REGION} is ASIAPACIFICREGION by default",
    "${BASE_URL}/docs/sk-SK-installation-guide-for-beginners",
    "${BASE_URL}/Guides/v2/Quick-Start?lang=EN&topic=API_Keys",
    "Use ${API_KEY} or sk-your-own-key-goes-here",
    "Use ${SLACK_TOKEN}, for example " + ["xo", "xb-"].join("") + "your-bot-token-here",
    "Use <TOKEN>, for example " + ["gh", "p_"].join("") + "x".repeat(24),
    "{{token}}",
    "{{ connection.api_key }}",
    "${TOKEN}",
    "$TOKEN",
    "<API_KEY>",
    "***",
    "REDACTED",
    "Bearer {{token}}",
    "Bearer ${TOKEN}",
    "Bearer <API_KEY>",
    "Bearer sk-EXAMPLE",
    // Names and samples that stand alone.
    "sk-SK-installation-guide-for-beginners",
    "Open the page sk-SK-installation-guide-for-beginners next.",
    "Use sk-your-own-key-goes-here",
    "Set the region to ASIAPACIFICREGION.",
    ["xo", "xb-"].join("") + "your-bot-token-here",
    ["gh", "p_"].join("") + "x".repeat(24),
  ])("is not seen in %s", (value) => {
    expect(detectCredentialPattern(value)).toBeNull();
  });
});

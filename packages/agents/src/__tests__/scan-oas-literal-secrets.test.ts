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

// cinatra#8339: a placeholder excuses only itself. Every key here is made up and
// put together at run time.
describe("a value with a placeholder in it (cinatra#8339)", () => {
  const tail = "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
  const jwt = (signature: string) => ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", signature].join(".");
  const keys: Array<[string, string]> = [
    ["openai-sk", ["s", "k-"].join("") + tail],
    ["github-pat", ["gh", "p_"].join("") + tail],
    ["google-oauth", ["ya", "29."].join("") + tail],
    ["slack-token", ["xo", "xb-"].join("") + tail],
    ["aws-access-key", ["AK", "IA"].join("") + "QZ7LANTERN2COURI"],
    ["jwt", jwt("bGFudGVybi1zaWduZWQ")],
    ["high-entropy-token", tail],
  ];

  it.each<[string, (text: string) => string]>([
    ["after ${NAME}", (text) => `\${HOST} ${text}`],
    ["before ${NAME}", (text) => `${text} \${HOST}`],
    ["directly behind ${NAME}", (text) => `v1\${HOST}${text}`],
    ["after <NAME>", (text) => `<API_URL> ${text}`],
    ["before <NAME>", (text) => `${text} <API_URL>`],
    ["directly behind <NAME>", (text) => `v1<API_URL>${text}`],
    ["between two placeholders of each form", (text) => `\${HOST} \${PORT} <PATH> ${text} <QUERY> \${MODE}`],
    ["between two placeholders in braces", (text) => `{{first}} ${text} {{last}}`],
    ["between two placeholders in braces, on lines of their own", (text) => `{{first}}\n${text}\n{{last}}\n`],
    ["in a JSON file of one line", (text) => `{"url":"\${BASE_URL}","auth":{"token":"${text}"}}`],
    ["in a header", (text) => `curl -H "Authorization: Bearer ${text}" \${BASE_URL}/v1`],
  ])("finds a key %s, and nothing where a word stands instead", (_where, write) => {
    for (const [pattern, key] of keys) {
      expect([pattern, detectCredentialPattern(write(key))]).toEqual([pattern, pattern]);
    }
    expect(detectCredentialPattern(write("lantern"))).toBeNull();
    expect(detectCredentialPattern(write("sk-EXAMPLE"))).toBeNull();
  });

  it("finds a JSON web token behind a sample of one, and the samples alone are none", () => {
    expect(detectCredentialPattern(`${jwt("redacted")} ${keys[5]![1]}`)).toBe("jwt");
    expect(detectCredentialPattern(`${jwt("redacted")} ${jwt("example")}`)).toBeNull();
  });

  // The signature of a sample can hold the header mark too. The second token is
  // short, so nothing but the search for a token finds it.
  const short = ["ey" + "Jh", "ey" + "Jz", "x"].join(".");
  const mark = "ey" + "J";
  it("finds a JSON web token in every row of up to three samples and tokens, whatever stands between them, and reports no row of samples with a border between them", () => {
    const samples = [`${mark}h.${mark}z.redacted`, `${mark}h.${mark}z.${mark}redacted`, `${mark}h.${mark}z.redacted${mark}`, `${mark}redacted.${mark}z.x`, `${mark}h.${mark}redacted.x`];
    const tokens = [short, `${mark}h.${mark}z.${mark}q`];
    const wrong: string[] = [];
    let rows = 0;
    const add = (text: string, length: number, token: boolean, bordered: boolean) => {
      rows += 1;
      const found = detectCredentialPattern(text);
      if (token ? found !== "jwt" : bordered && found !== null) wrong.push(text);
      if (length === 3) return;
      for (const between of ["", "-", "_", ".", " ", "/"]) {
        for (const next of [...samples, ...tokens]) {
          add(text + between + next, length + 1, token || tokens.includes(next), bordered && (between === " " || between === "/"));
        }
      }
    };
    for (const first of [...samples, ...tokens]) add(first, 1, tokens.includes(first), true);
    expect(wrong).toEqual([]);
    expect(rows).toBe(7 + 7 * 42 + 7 * 42 * 42);
  });

  it.each([" ", "\n", ", ", '","', ") (", "/", "-", "_", "", "."])("finds a JSON web token behind a sample whose signature holds the header mark, with %j between them", (between) => {
    for (const signature of [`${mark}redacted`, `${mark}example${mark}`, `redacted${mark}`, mark]) {
      expect([signature, detectCredentialPattern(jwt(signature === mark ? `redacted ${mark}` : signature) + between + short)]).toEqual([signature, "jwt"]);
    }
    expect(detectCredentialPattern(jwt(`${mark}redacted`) + between + "lantern")).toBeNull();
    // The header of the second token ends with a mark that has nothing behind it.
    expect(detectCredentialPattern(jwt("redacted") + between + `${mark}h${mark}.${mark}z.x`)).toBe("jwt");
  });

  // One sample, with its word and further header marks in any of its parts.
  it.each([
    `${mark}redacted${mark}h.${mark}z.x`,
    `${mark}hredacted-${mark}h${mark}h.${mark}z.x`,
    `${mark}${mark}example${mark}${mark}h.${mark}z.x`,
    `${mark}h.${mark}redacted${mark}z.x`,
    `${mark}h${mark}h.${mark}z${mark}z.${mark}redacted${mark}x`,
    `${mark}redacted.${mark}z.${mark}s`,
    `${mark}h.${mark}example.${mark}s`,
    `${mark}example${mark}.${mark}z.x`,
    `${mark}h.${mark}z.x${mark}redacted`,
  ])("accepts the sample %s, alone and beside other text, and not a token beside it", (sample) => {
    for (const text of [sample, `Bearer ${sample}`, `see ${sample} here`, `v1/${sample}`, `${sample}.txt`, `See ${sample}.Then go on.`, `${sample} ${sample}`, `{"token":"${sample}"}`]) {
      expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
    }
    for (const text of [`${sample} ${short}`, `${sample}/${short}`, ...["", "-", "_", " ", "/", "\n"].map((between) => short + between + sample), `${mark}h.${mark}z.${mark}q${sample}`]) {
      expect([text, detectCredentialPattern(text)]).toEqual([text, "jwt"]);
    }
  });

  it("accepts a sample whose signature is the header of a second one", () => {
    expect(detectCredentialPattern(`${mark}h.${mark}z.${mark}redacted.${mark}z.x`)).toBeNull();
  });

  it("accepts two samples written together, and finds a token on either side of them", () => {
    const sample = jwt("redacted");
    for (const between of ["", "-", "_"]) {
      expect(detectCredentialPattern(sample + between + sample)).toBeNull();
      expect(detectCredentialPattern(short + between + sample + between + sample)).toBe("jwt");
      expect(detectCredentialPattern(sample + between + sample + between + short)).toBe("jwt");
    }
  });

  it("finds a token behind a header mark that stands alone, and none where a part is missing", () => {
    expect(detectCredentialPattern(`${mark} ${short}`)).toBe("jwt");
    expect(detectCredentialPattern(`${mark}${short}`)).toBe("jwt");
    for (const text of [`${mark}.${mark}h.x`, `a${mark}.${mark}h.x`, `${mark}h.${mark}.x`, `${mark}h.${mark}z`, `${mark}h .${mark}z.x`]) {
      expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
    }
  });

  // Most names here look like a key, so the placeholder itself has to be excused.
  const name = ["AS", "IA"].join("") + "PACIFICREGIONKEY";
  it.each([
    `{{${name}}}`,
    `  {{ ${name} }}\n`,
    `{{\n  ${name} | upper\n}}`,
    `\${${name}}`,
    `$${name}`,
    `$${tail.toUpperCase()}`,
    ...[`${name.slice(0, -3)}2KEY`, `${tail.toUpperCase().slice(0, 12)}_${tail.toUpperCase().slice(12)}`].flatMap((other) => [
      `\${${other}}`,
      `<${other}>`,
      `$${other}`,
      `Send \${${other}} to <${other}>.`,
    ]),
    `{{{${name}}}}`,
    ` {{{ ${name} }}} `,
    `<${name}>`,
    `Bearer {{${name}}}`,
    `Bearer \${${name}}`,
    `Bearer <${name}>`,
    `Set \${${name}} and <${name}>, then \${${name}} and <${name}> again.`,
    `https://\${${name}}.acme.test/<${name}>/v1`,
    "***",
    " **** ",
    "REDACTED",
    " redacted ",
    "{{first}} and {{last}}",
    "{{#if user.name}}Hello {{user.name}}{{/if}}",
    "Use `Bearer {{token}}` or `${TOKEN}`.",
    "Bearer sk-EXAMPLE",
  ])("still accepts the placeholder %s", (value) => {
    expect(detectCredentialPattern(value)).toBeNull();
  });

  it("is judged the same in a field of the definition file, which the finding names", () => {
    const [pattern, key] = keys[1]!;
    const findings = scanOasForLiteralSecrets(buildOasWithApiNodeBody({ url: "${BASE_URL}", note: `\${BASE_URL} ${key}` }));
    expect(findings.map((f) => f.code)).toEqual(["literal_credential_detected"]);
    expect(findings[0]!.location).toMatch(/\.body\.note$/);
    expect(findings[0]!.message).toContain(`pattern=${pattern}`);
    expect(JSON.stringify(findings)).not.toContain(tail);
  });

  // The text comes from authors, so a long one must not stall the search.
  it("reads a long run of header marks, and of letters without an end, at once", () => {
    for (const text of [`${mark.repeat(200_000)}!.x.x`, `${mark}${"a".repeat(600_000)}!.x.x`, `${mark}h.`.repeat(100_000)]) {
      const started = performance.now();
      detectCredentialPattern(text);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
  it("reads a long run of opened placeholders at once", () => {
    for (const open of ["${A", "<A", "{{a", "{{"]) {
      const started = performance.now();
      expect(detectCredentialPattern(open.repeat(200_000))).toBeNull();
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});

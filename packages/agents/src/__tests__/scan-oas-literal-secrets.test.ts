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

// cinatra#8339: ${NAME} and <NAME> excuse only themselves; the text beside them is
// judged like any other text. Every key here is made up and put together at run time.
describe("a value with a reference in it (cinatra#8339)", () => {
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
  const references = ["${HOST}", "<API_URL>", "$HOST"];

  it.each<[string, (text: string, ref: string) => string]>([
    ["behind it", (text, ref) => `${ref} ${text}`],
    ["before it", (text, ref) => `${text} ${ref}`],
    ["between two", (text, ref) => `${ref} ${text} ${ref}`],
    ["behind three", (text, ref) => `${ref} ${ref} ${ref} ${text}`],
    ["in a JSON file of one line", (text, ref) => `{"url":"${ref}","auth":{"token":"${text}"}}`],
    ["in a header", (text, ref) => `curl -H "Authorization: Bearer ${text}" ${ref}/v1`],
    ["behind Bearer", (text, ref) => `Bearer ${text} ${ref}`],
  ])("finds a key %s, and nothing where a word stands instead", (_where, write) => {
    for (const ref of references) {
      for (const [pattern, key] of keys) expect([ref, pattern, detectCredentialPattern(write(key, ref))]).toEqual([ref, pattern, pattern]);
      for (const word of ["lantern", "sk-EXAMPLE"]) expect([ref, word, detectCredentialPattern(write(word, ref))]).toEqual([ref, word, null]);
    }
  });

  it("finds a key that is written together with a reference", () => {
    for (const ref of ["${HOST}", "<API_URL>"]) {
      for (const [pattern, key] of keys) {
        const joined = [",", ":", ";", "|"].flatMap((joint) => [ref + joint + key, key + joint + ref]);
        for (const text of [ref + key, key + ref, ref + key + ref, ...joined, ...joined.map((one) => `Bearer ${one}`)]) expect([text, detectCredentialPattern(text)]).toEqual([text, pattern]);
      }
    }
  });

  // The name is random enough for a key, so a score that includes it is too high.
  const randomName = tail.toUpperCase();
  // The name repeats one letter, so a score that includes it is too low.
  const evenName = "A".repeat(200);
  const forms = [(name: string) => `\${${name}}`, (name: string) => `<${name}>`];

  it("leaves the reference out of the score of the text beside it", () => {
    expect(detectCredentialPattern(randomName)).toBe("high-entropy-token");
    for (const form of forms) {
      for (const text of [`${form(randomName)}/reports/daily/summary`, `reports/daily/${form(randomName)}`, `reports/${form(randomName)}/daily`]) {
        expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
      }
      for (const text of [`${form(randomName)}/${tail}`, `${form(evenName)}/${tail}`, `${tail}/${form(evenName)}`, `reports/${form(evenName)}/${tail}`]) {
        expect([text, detectCredentialPattern(text)]).toEqual([text, "high-entropy-token"]);
      }
    }
    // The whole word is below the limit here: only its last part is a key.
    expect(detectCredentialPattern(`${evenName}/${tail}`)).toBeNull();
  });

  it("does not read the pieces on both sides of a reference as one", () => {
    expect(detectCredentialPattern(tail)).toBe("high-entropy-token");
    for (const form of forms) expect(detectCredentialPattern(tail.slice(0, 16) + form("HOST") + tail.slice(16))).toBeNull();
  });

  // Every order of a real key, a sample, a masked token and a reference, joined by every
  // sign that separates words. Each kind of key has its shortest length and each last
  // sign it can have.
  const shortest: Array<[string, string, number, string[]]> = [
    ["openai-sk", ["s", "k-"].join(""), 16, ["B", "8", "_", "-"]],
    ["github-pat", ["gh", "p_"].join(""), 20, ["B", "8"]],
    ["google-oauth", ["ya", "29."].join(""), 20, ["B", "8", "_", "-"]],
    ["slack-token", ["xo", "xb-"].join(""), 16, ["B", "8", "-"]],
    ["aws-access-key", ["AK", "IA"].join(""), 12, ["B", "8"]],
    ["jwt", ["ey" + "Ja", "ey" + "Jb", ""].join("."), 1, ["B", "8", "_", "-"]],
    ["high-entropy-token", "", 24, ["1", "_", "-"]],
  ];
  const real = shortest.flatMap(([kind, start, length, ends]) =>
    ends.map((end) => [kind, start + (kind === "aws-access-key" ? "QZ7LM2XC9RVT" : tail).slice(0, length - 1) + end] as const),
  );
  const ordersOf = (parts: string[]): string[][] =>
    parts.flatMap((part, i) => [[part], ...ordersOf(parts.filter((_, k) => k !== i)).map((rest) => [part, ...rest])]);
  const masked = [["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "redacted"].join("."), ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "ey" + "Jredacted"].join("."), "***"];

  it.each([
    ["behind Bearer", "Bearer ", ["REDACTED", ["sk", "example", "0123456789abcdef"].join("-"), "ey" + "J-placeholder"], [" ", "\n", ",", ";", ":", "|", "(", ")", "[", "]", "<", ">", "{", "}", '"', "'", "`", ", ", "/", ".", "=", "&", "?", "+", "@", "%", "#", "!", "~", "^", "\\"]],
    ["elsewhere", "", ["REDACTED", "sk-EXAMPLE", "ey" + "J-placeholder"], [" ", "\n", ",", ";", ":", "|", "(", ")", "[", "]", "<", ">", "{", "}", '"', "'", "`", ", "]],
  ])("finds the real key %s in every order and with every separator, and nothing without one", (_where, start, samples, separators) => {
    const wrong: string[] = [];
    for (const sample of samples) {
      for (const mask of masked) {
        for (const ref of references) {
          for (const separator of separators) {
            for (const order of ordersOf(["real", sample, mask, ref])) {
              const write = (key: string) => start + order.map((part) => (part === "real" ? key : part)).join(separator);
              if (!order.includes("real")) {
                if (detectCredentialPattern(write("")) !== null) wrong.push(write(""));
                continue;
              }
              for (const [kind, key] of real) if (detectCredentialPattern(write(key)) !== kind) wrong.push(`${kind}: ${write(key)}`);
              if (detectCredentialPattern(write("lantern")) !== null) wrong.push(write("lantern"));
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 12)).toEqual([]);
  }, 60_000);

  // An opaque key at its shortest length and one sign below it, plain and with two equal
  // separators inside, beside a sample or a reference. The separator between the two is
  // no part of the key: it neither fills up a text that is too short nor hides a key.
  it("counts no separator beside a sample or a reference, and every one inside an opaque key", () => {
    const inside = ["/", ".", "=", "&", "?", "+", "@", "%", "#", "!", "~", "^", "\\"];
    const beside = [...inside, "//", "=/", " ", "\n", ",", ";", ":", "|", "(", ")", "[", "]", "<", ">", "{", "}", '"', "'", "`", ", "];
    const text = (length: number, sign: string) => (sign ? tail.slice(0, 7) + sign + tail.slice(7, 14) + sign + tail.slice(14, length - 2) : tail.slice(0, length));
    const wrong: string[] = [];
    const check = (value: string, expected: string | null) => {
      if (detectCredentialPattern(value) !== expected) wrong.push(`${expected}: ${value}`);
    };
    for (const separator of beside) {
      for (const sign of ["", ...inside]) {
        for (const [length, expected] of [[23, null], [24, "high-entropy-token"]] as const) {
          const key = text(length, sign);
          for (const sample of ["REDACTED", "sk-EXAMPLE", masked[0], "${HOST}", "<API_URL>"]) {
            for (const joined of [[sample, key], [key, sample], [sample, key, sample], [sample, "${HOST}", key], ["<API_URL>", key, sample]]) check(`Bearer ${joined.join(separator)}`, expected);
          }
          for (const ref of ["${HOST}", "<API_URL>"]) {
            for (const joined of [[ref, key], [key, ref], [ref, key, ref]]) check(joined.join(separator), expected);
          }
        }
      }
    }
    expect(wrong.slice(0, 12)).toEqual([]);
  });

  it("finds an opaque key with separators inside beside stars, and random text with stars in its middle as before", () => {
    const [one, two] = [tail.slice(0, 12), tail.slice(12, 24)];
    const inner = `${tail.slice(0, 7)}/${tail.slice(7, 14)}/${tail.slice(14, 22)}`;
    for (const text of [`***/${inner}`, `${inner}/***`, `${one}***${two}`]) expect([text, detectCredentialPattern(`Bearer ${text}`)]).toEqual([text, "high-entropy-token"]);
    for (const text of ["***", "******", `***/${one}`, `${one}/***`]) expect([text, detectCredentialPattern(`Bearer ${text}`)]).toEqual([text, null]);
  });

  it("judges a key whose last sign is a separator as before when it stands alone", () => {
    for (const end of ["=", "+", "/", "."]) {
      for (const start of ["", "Bearer ", "Bearer REDACTED "]) expect(detectCredentialPattern(start + tail.slice(0, 23) + end)).toBe("high-entropy-token");
      expect(detectCredentialPattern(`Bearer REDACTED/${tail.slice(0, 24)}${end}`)).toBe("high-entropy-token");
    }
  });

  it("finds a token of three parts behind a piece that begins like one", () => {
    const token = keys.find(([kind]) => kind === "jwt")![1];
    const [head, body] = token.split(".");
    for (const piece of ["ey" + "J", head, `${head}.${body}`, `${head}.${body}.`, "tokens start with ey" + "J, so"]) {
      for (const joint of [" ", ", ", "/", "=", ": ", "\n"]) {
        for (const text of [piece + joint + token, piece + joint + token + joint + piece, `${piece}${joint}\${HOST}${joint}${token}`]) {
          for (const value of [text, `Bearer ${text}`]) expect([value, detectCredentialPattern(value)]).toEqual([value, "jwt"]);
        }
      }
    }
  });

  it("finds an opaque key behind Bearer with each of ten signs in it", () => {
    for (const sign of ["/", "+", "=", ".", "*", "$", "~", "%", "-", "_"]) {
      const key = `${tail.slice(0, 12)}${sign}${tail.slice(12, 23)}`;
      for (const text of [key, `Bearer ${key}`, `Bearer REDACTED ${key}`, `Bearer ${key} \${HOST}`]) expect([text, detectCredentialPattern(text)]).toEqual([text, "high-entropy-token"]);
    }
  });

  it("lets a reference whose name is a sample word excuse no key it is written together with", () => {
    for (const [pattern, key] of keys) {
      for (const ref of ["${EXAMPLE}", "<PLACEHOLDER>", "${HOST_REDACTED}", "${HOST}"]) {
        for (const joined of [key + ref, ref + key, ref + key + ref, `${key}${ref}sk-EXAMPLE`]) {
          for (const text of [joined, `Bearer ${joined}`, `Bearer ${joined}\n`]) expect([text, detectCredentialPattern(text)]).toEqual([text, pattern]);
        }
      }
    }
    for (const text of ["Bearer ${EXAMPLE}", "Bearer <PLACEHOLDER>", "Bearer lantern${EXAMPLE}", "Bearer sk-EXAMPLE${HOST}"]) {
      expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
    }
  });

  it("answers for a value without ${NAME} and <NAME> as before", () => {
    for (const text of [`reports/$${randomName}/daily`, `$$${randomName}`, `x$${randomName}`, `$HOST_${tail}`]) {
      expect([text, detectCredentialPattern(text)]).toEqual([text, "high-entropy-token"]);
    }
    for (const text of [`$${randomName}`, `see $${randomName} here`, "{{first}} and {{last}}"]) expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
  });

  // Each name looks like a key, so the placeholder itself has to be excused.
  const name = ["AS", "IA"].join("") + "PACIFICREGIONKEY";
  it.each([
    `{{${name}}}`,
    `  {{ ${name} }}\n`,
    `{{\n  ${name} | upper\n}}`,
    `{{{${name}}}}`,
    `{{ ${randomName} | default("<API_KEY>") }}`,
    `{{ ${randomName} | default("\${API_KEY}") }}`,
    `{{ ${randomName} | default({"value":"\${API_KEY}"}) }}`,
    `{{ ${randomName} | default({"value":{"name":"<API_KEY>"}}) }}`,
    `Bearer {{${randomName}|default({"value":"\${API_KEY}"})}}`,
    `\${${name}}`,
    `<${name}>`,
    `$${name}`,
    `Bearer {{${name}}}`,
    `Bearer \${${name}}`,
    `Bearer <${name}>`,
    `Bearer $${name}`,
    `Bearer $${name}\${HOST}`,
    `Bearer $${name}/<API_URL>`,
    `Set \${${name}} and <${name}>, then $${name} and \${${name}} again.`,
    "***",
    " REDACTED ",
    "Bearer sk-EXAMPLE",
    "Bearer sk-example-0123456789abcdef",
    `Bearer ${["sk", "your-openai-api-key-placeholder"].join("-")}`,
    `Bearer ${["sk", "x".repeat(20), "example"].join("-")}`,
    `Bearer ${["xoxb", "your-slack-bot-token-placeholder"].join("-")}`,
    `Bearer ${["ghp", "x".repeat(24), "EXAMPLE"].join("_")}`,
    `Bearer ${["AK", "IA"].join("")}IOSFODNN7EXAMPLE`,
    `Bearer ${["ey" + "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "redacted"].join(".")}`,
    `Bearer ${["ey" + "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "example", "signature"].join(".")}`,
  ])("accepts the placeholder %j", (text) => {
    expect(detectCredentialPattern(text)).toBeNull();
  });

  it("reads a long text in a short time", () => {
    const started = performance.now();
    for (const sign of ["$", "$A", "${", "${A", "<", "<A", "{{", "$A/", "${A}", "A"]) {
      for (const text of [`${" ".repeat(100_000)}${"EXAMPLE ".repeat(20_000)}`, `Bearer EXAMPLE${sign.repeat(100_000)}! x`, sign.repeat(100_000), `\${HOST}${sign.repeat(100_000)} ${keys[4]![1]}`]) detectCredentialPattern(text);
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

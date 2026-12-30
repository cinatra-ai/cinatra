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

  // A sample of a JSON web token, with its word and further header marks in any part.
  const mark = "ey" + "J";
  const short = `${mark}h.${mark}z.x`; // so short that only the search for a token finds it
  const samples = [
    jwt("redacted"),
    jwt("EXAMPLE"),
    `${mark}h.${mark}z.${mark}redacted`,
    `${mark}h.${mark}z.redacted${mark}`,
    `${mark}redacted${mark}h.${mark}z.x`,
    `${mark}h.${mark}placeholder${mark}z.${mark}s`,
  ];
  const wordEnds = [" ", "\n", "\t", ",", ", ", '"', "'", '","', "`", ") (", ";", ":", "|", "[", "]", "{", "}", "<", ">"];
  // As a JSON text writes them, also inside another JSON text.
  const writtenBreaks = ["\\n", "\\t", "\\r", "\\r\\n", "\\u000a", "\\u000A", "\\u000d", "\\u0009", "\\\\n"];
  const separators = [...wordEnds, "/", "=", "&", "\\", ...writtenBreaks, "+", "@", "#", "?", "%", "*", "~", "$", "!", "^", '\\"'];

  it("accepts a sample of a JSON web token that stands alone", () => {
    for (const sample of samples) {
      for (const text of [sample, `Bearer ${sample}`, `see ${sample} here`, `Use ${sample}.`, `Use ${sample}...`, `...${sample}`, `"Token:\\n${sample}\\n"`, `(${sample})`, `v1/${sample}/x`, `{"token":"${sample}"}`]) {
        expect([text, detectCredentialPattern(text)]).toEqual([text, null]);
      }
      for (const between of separators) {
        for (const other of samples) expect([sample, between, other, detectCredentialPattern(sample + between + other)]).toEqual([sample, between, other, null]);
      }
    }
  });

  // Every kind of text that is excused, in every pair, with every separator. An
  // example of an AWS key is a finding unless it is the only word behind Bearer.
  const awsExample = ["AK", "IA"].join("") + "QZ7LANTERNEXAMPLE";
  const others = ["sk-EXAMPLE", "${HOST}", "<API_URL>", "{{first}}"];
  const pieces = [...samples.flatMap((sample) => [sample, `...${sample}`, `${sample}...`]), ...others];

  it("accepts every pair of excused texts with every separator, with and without Bearer", () => {
    const wrong: string[] = [];
    let pairs = 0;
    for (const between of separators) {
      for (const one of pieces) {
        for (const text of [between + one, one + between, `Bearer ${between}${one}`, `Bearer ${one}${between}`]) if (detectCredentialPattern(text) !== null) wrong.push(text);
        for (const other of pieces) {
          pairs += 1;
          for (const text of [one + between + other, `Bearer ${one}${between}${other}`]) if (detectCredentialPattern(text) !== null) wrong.push(text);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(pairs).toBe(separators.length * pieces.length ** 2);
  });

  // What is taken out leaves no sign at its neighbour, so here every separator
  // counts, and beside a placeholder also none and the signs a token can hold. The
  // other excused texts are not taken out: beside them a key has to be a word.
  const beside: Array<[string, string[]]> = [
    ...pieces.filter((piece) => piece.includes(mark)).map((piece): [string, string[]] => [piece, separators]),
    ...["${HOST}", "<API_URL>"].map((piece): [string, string[]] => [piece, [...separators, "", "-", "_", ".", "/=", "\\n\\n", "\\n- "]]),
    ...["sk-EXAMPLE", "{{first}}"].map((piece): [string, string[]] => [piece, wordEnds]),
  ];

  it("finds every key, and an example of an AWS key, on either side of every excused text and between two, with every separator, also behind Bearer", () => {
    const wrong: string[] = [];
    for (const [other, between] of beside) {
      for (const sign of between) {
        for (const [pattern, key] of [...keys, ["jwt", short], ["aws-access-key", awsExample]]) {
          for (const text of [other + sign + key, key + sign + other, other + sign + key + sign + other]) {
            // A name in capital letters behind a `$` is a variable reference.
            const due = sign === "$" && /^[A-Z0-9]+$/.test(key) && !text.startsWith(key) ? null : pattern;
            for (const value of [text, `Bearer ${text}`]) if (detectCredentialPattern(value) !== due) wrong.push(`${pattern}: ${value}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  // The signs on the left and on the right are different ones here.
  const signs = [...separators, "", "-", "_", ".", "/=", "\\n\\n", "\\n- "];
  it("finds every key between two placeholders with every two different signs beside it", () => {
    const wrong: string[] = [];
    for (const left of signs) {
      for (const right of signs) {
        for (const [pattern, key] of [...keys, ["aws-access-key", awsExample]]) {
          for (const text of [`\${HOST}${left}${key}${right}<API_URL>`, `<API_URL>${left}${key}${right}\${HOST}`]) {
            // `<NAME>` is a placeholder itself, and `$NAME` a variable reference.
            const due = /^[A-Z0-9]+$/.test(key) && ((left === "<" && right === ">") || left === "$") ? null : pattern;
            if (detectCredentialPattern(text) !== due) wrong.push(`${pattern}: ${text}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  // Without its own signs the key is too short to be found.
  it("finds a key that begins, ends, or begins and ends with a sign of its own, between every two signs", () => {
    const wrong: string[] = [];
    for (const [bare, open, close] of [[tail.slice(0, 23), "+", ""], [tail.slice(0, 23), "", "/"], [tail.slice(0, 22), "+", "/"]]) {
      expect(detectCredentialPattern(`\${HOST} ${bare} \${PORT}`)).toBeNull();
      for (const left of signs) {
        for (const right of signs) {
          const text = `\${HOST}${left}${open}${bare}${close}${right}\${PORT}`;
          if (detectCredentialPattern(text) !== "high-entropy-token") wrong.push(text);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("judges the words on both sides of a written line break or tab on their own, as at the sign itself", () => {
    const wrong: string[] = [];
    for (const between of ["\n", "\t", ...writtenBreaks]) {
      for (const [pattern, key] of [...keys, ["aws-access-key", awsExample]]) {
        for (const word of ["example", "sk-EXAMPLE", "this-is-a-placeholder", "lantern", "REDACTED", "$HOST"]) {
          for (const text of [word + between + key, key + between + word, `Bearer ${word}${between}${key}`, `Bearer ${key}${between}${word}`, `{"a":"${word}${between}${key}"}`, `{"a":"${word}${between}${key}${between}${word}"}`]) {
            if (detectCredentialPattern(text) !== pattern) wrong.push(`${pattern}: ${text}`);
          }
        }
      }
      // Neither half is a key; together they would be long enough for one.
      const halves = tail.slice(0, 14) + between + tail.slice(14);
      if (detectCredentialPattern(halves) !== null) wrong.push(halves);
    }
    expect(wrong).toEqual([]);
  });

  it("excuses a long sample behind Bearer with signs around it, and not one with a key beside it", () => {
    for (const sample of [["s", "k-"].join("") + "example-key-1234567890", awsExample]) {
      expect(detectCredentialPattern(sample)).not.toBeNull();
      for (const write of [(s: string) => `"${s}".`, (s: string) => `\`${s}\`.`, (s: string) => `(${s})!`, (s: string) => `"${s}"\\`, (s: string) => `'${s}'\\n`, (s: string) => `...(${s})`]) {
        expect([write(sample), detectCredentialPattern(`Bearer ${write(sample)}`)]).toEqual([write(sample), null]);
        for (const [pattern, key] of keys) expect(detectCredentialPattern(`Bearer ${write(sample)}"${key}"`)).not.toBeNull();
      }
    }
  });

  // Without its first letter the key is too short to be found.
  it("takes a backslash before a capital letter for no line break or tab", () => {
    for (const letter of ["N", "R", "T"]) {
      const key = letter + tail.slice(0, 23);
      expect(detectCredentialPattern(tail.slice(0, 23))).toBeNull();
      for (const text of [`\\${key}`, `\${HOST} \\${key}`, `{"a":"\${HOST}\\${key}"}`]) expect([text, detectCredentialPattern(text)]).toEqual([text, "high-entropy-token"]);
    }
    expect(detectCredentialPattern(`\\U000a${tail.slice(0, 20)}`)).toBe("high-entropy-token");
  });

  it("takes braces for a placeholder only when they are the whole value as it is given", () => {
    for (const [pattern, key] of keys) {
      for (const braces of [`{{${key}}}`, `{{{${key}}}}`]) {
        expect(detectCredentialPattern(braces)).toBeNull();
        for (const other of ["${HOST}", "<API_URL>", ...writtenBreaks]) {
          for (const text of [braces + other, other + braces, `${braces} ${other}`, `Bearer ${braces}${other}`, `Bearer ${other}${braces}`]) {
            expect([text, detectCredentialPattern(text)]).toEqual([text, pattern]);
          }
        }
      }
    }
  });

  // Only its first letters show what this key is: its text repeats one letter.
  it("finds a key of the least length before and behind a short variable reference", () => {
    const key = ["s", "k-"].join("") + "a".repeat(16);
    expect(detectCredentialPattern(key.slice(3))).toBeNull();
    for (const placeholder of ["${PORT}", "<API_URL>"]) {
      for (const sign of ["/", "=", ".", "/=", "@", ""]) {
        for (const text of [`$A${sign}${key}`, `/$HOST${sign}${key}/`, `$A/$B_2${sign}${key}`, `${key}/$A`, `${key}$A`, `$A${sign}${key}/$B`]) {
          for (const value of [`${placeholder} ${text}`, `${placeholder}/${text}`, `${text} ${placeholder}`, `Bearer ${text}/${placeholder}`]) {
            expect([value, detectCredentialPattern(value)]).toEqual([value, "openai-sk"]);
          }
        }
        // Two references with a sign between them, and one with a word, hold no key.
        for (const text of [`$A${sign}$B`, `/$HOST${sign}lantern`, `lantern/$HOST${sign}`]) expect([text, detectCredentialPattern(`${placeholder} ${text}`)]).toEqual([text, null]);
      }
    }
  });

  // Only one of the readings of an edge finds each of these.
  it.each<[string, string, string]>([
    ["the shortest key of its kind that ends with a sign, before another sign", `\${HOST}/${["s", "k-"].join("")}${tail.slice(0, 15)}_/\${PORT}`, "openai-sk"],
    ["a sign of its own behind a long run of others", `\${HOST}${"/".repeat(24)}+${tail.slice(0, 23)}\${PORT}`, "high-entropy-token"],
    ["a sign of its own before a long run of others", `\${HOST}${tail.slice(0, 23)}+${"/".repeat(24)}\${PORT}`, "high-entropy-token"],
    ["two signs of its own at the start", `\${HOST}+/${tail.slice(0, 22)}\${PORT}`, "high-entropy-token"],
    ["two signs of its own at the end", `\${HOST}${tail.slice(0, 22)}+/\${PORT}`, "high-entropy-token"],
  ])("finds a key with %s", (_what, text, pattern) => {
    expect(detectCredentialPattern(text)).toBe(pattern);
  });

  // Each name looks like a key: without its `$` it is found. `$$NAME` is no reference.
  it("accepts a variable reference beside a placeholder, with every two signs around it", () => {
    const wrong: string[] = [];
    for (const name of [["AS", "IA"].join("") + "PACIFICREGIONKEY", tail.toUpperCase(), `${tail.toUpperCase().slice(0, 12)}_${tail.toUpperCase().slice(12)}`]) {
      expect(detectCredentialPattern(`\${HOST} ${name}`)).not.toBeNull();
      for (const left of signs.filter((sign) => sign !== "$")) {
        for (const right of signs) {
          for (const text of [`\${HOST}${left}$${name}${right}<API_URL>`, `\${HOST}${left}$${name}`, `$${name}${right}<API_URL>`]) if (detectCredentialPattern(text) !== null) wrong.push(text);
        }
      }
      // Only the reference is excused: a key behind it is found.
      for (const between of wordEnds) expect(detectCredentialPattern(`\${HOST} $${name}${between}${keys[1]![1]}`)).toBe("github-pat");
      expect(detectCredentialPattern(`\${HOST} $${name}/${tail}`)).toBe("high-entropy-token");
    }
    expect(wrong).toEqual([]);
  });

  it("finds a key behind and before a long run of signs at a placeholder in a short time", () => {
    const started = performance.now();
    for (const sign of ["/", "\\n", "\\", "$", " -", "$A/", "${PORT}/"]) {
      for (const text of ["${HOST}" + sign.repeat(100_000) + keys[4]![1], keys[4]![1] + sign.repeat(100_000) + "${HOST}"]) {
        expect([sign, detectCredentialPattern(text)]).toEqual([sign, "aws-access-key"]);
      }
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("finds an example of an AWS key beside a second one, and excuses it alone behind Bearer", () => {
    for (const between of wordEnds) {
      for (const text of [awsExample + between + awsExample, `Bearer ${awsExample}${between}${awsExample}`]) expect([text, detectCredentialPattern(text)]).toEqual([text, "aws-access-key"]);
    }
    expect(detectCredentialPattern(`Bearer ${awsExample}`)).toBeNull();
  });

  it("finds a key beside the sample of another kind behind Bearer, and accepts that sample alone", () => {
    for (const [pattern, key] of keys) expect(detectCredentialPattern(`Bearer sk-EXAMPLE,${key}`)).toBe(pattern);
    const example = ["AK", "IA"].join("") + "QZ7LANTERNEXAMPLE";
    for (const text of [`Bearer ${example}`, `Bearer "${example}"`]) expect(detectCredentialPattern(text)).toBeNull();
    expect(detectCredentialPattern(example)).toBe("aws-access-key");
  });

  // The stated limit: without a separator nobody can tell where a sample ends.
  it("reports a sample that is written together with a second one, a file ending or a letter before it", () => {
    for (const sample of samples) {
      for (const text of [`${sample}.txt`, `v1-${sample}`, `x${sample}`, `n${sample}`]) expect([text, detectCredentialPattern(text)]).toEqual([text, "jwt"]);
      for (const between of ["", "-", "_", "."]) {
        for (const other of [...samples, short]) {
          for (const text of [sample + between + other, other + between + sample]) {
            expect([text, detectCredentialPattern(text)]).toEqual([text, "jwt"]);
          }
        }
      }
    }
  });

  it("finds a token behind a header mark that stands alone, and none where a part is missing", () => {
    expect(detectCredentialPattern(`${mark} ${short}`)).toBe("jwt");
    expect(detectCredentialPattern(`a.b.${mark}${short}.c`)).toBe("jwt");
    for (const text of [`${mark}.${mark}h.x`, `a${mark}.${mark}h.x`, `${mark}h.${mark}.x`, `${mark}h.x.${mark}z`, `${mark}h.a${mark}z.x`, `${mark}h.${mark}z`, `${mark}h.${mark}z.`, `${mark}h.${mark}z. x`, `${mark}h .${mark}z.x`]) {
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

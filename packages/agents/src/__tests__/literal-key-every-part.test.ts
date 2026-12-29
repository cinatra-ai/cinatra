// cinatra#8339: the search for literal keys judges each part of a value, and a
// placeholder excuses only itself. Every key here is made up and put together
// at run time.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { detectCredentialPattern, scanOasForLiteralSecrets } from "../validate-agent-json";
import { scanPackageSiblingFilesForLiteralSecrets } from "../scan-package-siblings";

const tail = "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
const KEYS: Array<[string, string]> = [
  ["openai-sk", ["s", "k-"].join("") + tail],
  ["github-pat", ["gh", "p_"].join("") + tail],
  ["google-oauth", ["ya", "29."].join("") + tail],
  ["slack-token", ["xo", "xb-"].join("") + tail],
  ["aws-access-key", ["AK", "IA"].join("") + "QZ7LANTERN2COURI"],
  ["jwt", ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiJsYW50ZXJuIn0", "bGFudGVybi1zaWduZWQ"].join(".")],
];
const KEY = KEYS[1][1];
/** A random-looking value without a known prefix. */
const OPAQUE = "q7Xk2mZr9LpT4vBn8WcY1sDf6GhJ3aEu";

const PLACEHOLDERS = [
  "{{token}}", "{{ connection.api_key }}", "${TOKEN}", "$TOKEN", "<API_KEY>", "***", "REDACTED",
  "Bearer {{token}}", "Bearer ${TOKEN}", "Bearer <API_KEY>", "Bearer sk-EXAMPLE",
  "sk-EXAMPLE", "your-example-key", "token.example.placeholder-value", "examplePlaceholderValue",
];

describe("a placeholder excuses only itself", () => {
  const beside: Array<[string, (key: string) => string]> = [
    ["a command line", (key) => `curl -H "Authorization: Bearer ${key}" \${BASE_URL}/v1`],
    ["a JSON file of one line", (key) => `{"url":"\${BASE_URL}","auth":{"token":"${key}"}}`],
    ["a system prompt", (key) => `Call <API_URL> with the key ${key}. Never print {{secret}}.`],
    ["a text in braces at both ends", (key) => `{{first}} ${key} {{last}}`],
    ["a text with a placeholder word", (key) => `see https://example.invalid/docs then ${key}`],
    ["an assignment", (key) => `API_KEY=${key}`],
    ["an address", (key) => `https://hooks.invalid/in?token=${key}&mode=1`],
    ["a path", (key) => `/v1/keys/${key}/use`],
    ["the end of a sentence", (key) => `The key is ${key}.`],
    ["an escaped line break", (key) => `{"text":"first\\n${key}"}`],
  ];

  it.each(beside)("finds each known key in %s", (_where, write) => {
    for (const [pattern, key] of KEYS) expect([pattern, detectCredentialPattern(write(key))]).toEqual([pattern, pattern]);
  });

  it("finds a random-looking value beside a placeholder", () => {
    expect(detectCredentialPattern(`\${BASE_URL} ${OPAQUE}`)).toBe("high-entropy-token");
    expect(detectCredentialPattern(`x=\${HOST}&t=${OPAQUE}`)).toBe("high-entropy-token");
  });

  it("does not let a placeholder word excuse a long value it is joined to", () => {
    expect(detectCredentialPattern(`example-${OPAQUE}`)).toBe("high-entropy-token");
    expect(detectCredentialPattern(`Bearer example-${OPAQUE}`)).toBe("high-entropy-token");
  });

  it("judges what follows Bearer part by part", () => {
    const aws = KEYS[4][1];
    for (const value of [`Bearer example,${aws}`, `Bearer {{${KEY}}}`, `Bearer <${aws}>`]) {
      expect(detectCredentialPattern(value)).not.toBeNull();
    }
  });

  it("finds a long value of several parts beside a placeholder part", () => {
    const value = ["q7Xk2mZr9LpT", "4vBn8WcY1sDf", "6GhJ3aEuKo5Ni0Rb"].join("/");
    expect(detectCredentialPattern(`https://example.invalid/in?sig=${value}`)).toBe("high-entropy-token");
  });

  it.each([
    "https://docs.example.com/Guides/v2/Quick-Start?lang=EN&topic=API_Keys",
    "https://github.com/acme/example-repo/blob/main/packages/api/README.md#L10-L42",
  ])("accepts the documentation address %s", (address) => {
    expect(detectCredentialPattern(address)).toBeNull();
  });

  it("finds a short random-looking value that holds a star", () => {
    const value = ["q7Xk2mZr9LpT", "4vBn8WcY1sD"].join("*");
    expect(detectCredentialPattern(value)).toBe("high-entropy-token");
  });

  // A slash, and each other mark at which the search splits a value.
  it.each(["/", "?", "=", "&", "#", "@", "*", "\\", "\\n"])("judges what follows a placeholder part and %j on its own", (mark) => {
    const value = ["q7Xk2mZr9LpT", "4vBn8WcY1sDf", "6GhJ3aEuKo5Ni0Rb"].join("/");
    expect(detectCredentialPattern(`https://host.invalid/example${mark}${value}`)).toBe("high-entropy-token");
    expect(detectCredentialPattern(`${value}${mark}example`)).toBe("high-entropy-token");
  });

  it("finds a key before an at sign and between stars", () => {
    const aws = KEYS[4][1];
    expect(detectCredentialPattern(`https://${aws}@host.invalid/x`)).toBe("aws-access-key");
    expect(detectCredentialPattern(`**${aws}**`)).toBe("aws-access-key");
  });

  it("takes a long run of full stops in its stride", () => {
    const started = Date.now();
    expect(detectCredentialPattern(`${".".repeat(200_000)}x`)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 60_000);

  it.each(PLACEHOLDERS)("accepts %s", (placeholder) => {
    expect(detectCredentialPattern(placeholder)).toBeNull();
    expect(detectCredentialPattern(`run --key ${placeholder} now`)).toBeNull();
  });
});

describe("every road of the search judges each part", () => {
  let root = "";
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "literal-key-"));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("in the definition file of an agent, as one whole value", () => {
    const findings = scanOasForLiteralSecrets({ system_prompt: `Use \${BASE_URL}.\nKey: ${KEY}` });
    expect(findings.map((f) => f.location)).toEqual(["system_prompt"]);
    expect(findings[0].message).not.toContain(tail);
  });

  // The compile and publish roads of the three kinds search the package folder.
  it.each([
    ["an agent", { "package.json": "", "README.md": "" }, "README.md"],
    ["an artifact", { "package.json": "", "skills/lantern/SKILL.md": "" }, "skills/lantern/SKILL.md"],
    ["a skill", { "package.json": "", "skills/lantern/scripts/run.sh": "" }, "skills/lantern/scripts/run.sh"],
  ])("in the package folder of %s", async (_kind, files, at) => {
    const oneLine = JSON.stringify({ name: "@lantern/pkg", description: "Set ${TOKEN}", config: { token: KEY } });
    for (const file of Object.keys(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), file === "package.json" ? oneLine : `deploy <HOST> TOKEN=${KEY}`);
    }
    const findings = await scanPackageSiblingFilesForLiteralSecrets(root);
    expect(findings.map((f) => f.location).sort()).toEqual([`${at}:1`, "package.json:1"].sort());
    for (const finding of findings) expect(finding.message).not.toContain(tail);
  });
});

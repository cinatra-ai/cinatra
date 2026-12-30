import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";

const raw = { rule: "manifest.missing", detail: "No manifest.", file: "package.json" };

describe("the extension check result", () => {
  it("exports the formatter through the package and keeps only result fields", () => {
    const fromPackage = createRequire(new URL("../../../packages/extensions/check/package.json", import.meta.url));
    expect(fromPackage.resolve("@cinatra-ai/extension-check/result")).toMatch(/[/\\]src[/\\]result\.mjs$/);
    const finding = Object.freeze({ ...raw, item: "extra", message: "ignored", fix: "ignored", line: 1 });
    expect(formatFindings(Object.freeze([finding]))).toStrictEqual([{
      rule: raw.rule, severity: "error", file: raw.file, line: 1,
      message: raw.detail, fix: FIXES[raw.rule],
    }]);
  });

  it("maps only warning, advisory and info to warning", () => {
    for (const severity of ["warning", "advisory", "info"]) {
      expect(formatFindings([{ ...raw, severity }])[0].severity).toBe("warning");
    }
    for (const severity of ["error", "blocker", "other", null, undefined, Symbol()]) {
      expect(formatFindings([{ ...raw, severity }])[0].severity).toBe("error");
    }
  });

  it("omits unusable line numbers", () => {
    for (const line of [undefined, null, false, "1", 0, -1, 1.5, NaN, Infinity, 2 ** 53, 1n, {}]) {
      expect(formatFindings([{ ...raw, line }])[0]).not.toHaveProperty("line");
    }
  });

  it("fills missing, malformed and unreadable fields without coercion", () => {
    const bad = { rule: " ", file: Symbol(), detail: Object.create(null), get line() { throw Error(); } };
    for (const result of formatFindings([null, undefined, {}, bad, { detail: "  " }])) {
      expect(result.rule.trim()).not.toBe("");
      expect(result.message.trim()).not.toBe("");
      expect(result.file).toBe("");
      expect(result.fix).toMatch(/\S+\.$/);
      expect(result).not.toHaveProperty("line");
    }
  });

  it("gives unknown and inherited names the same fallback sentence", () => {
    const fallback = formatFindings([{ rule: "new.rule" }])[0].fix;
    expect(fallback).toMatch(/\S+\.$/);
    for (const rule of ["constructor", "__proto__", "toString"]) {
      expect(formatFindings([{ rule }])[0]).toMatchObject({ rule, fix: fallback });
    }
  });

  it("orders by file, numeric line (missing first), rule, message and severity, keeping duplicates", () => {
    const rows = [
      ["", 9, "a", "a", "error"],
      ["Z", undefined, "z", "z", "warning"],
      ["Z", 1, "z", "z", "error"],
      ["Z", 2, "Z", "ä", "error"],
      ["Z", 2, "a", "Z", "error"],
      ["Z", 2, "a", "Z", "error"],
      ["Z", 2, "a", "Z", "warning"],
      ["Z", 2, "a", "a", "error"],
      ["Z", 10, "a", "a", "error"],
      ["a", 1, "a", "a", "error"],
      ["😀", 1, "a", "a", "error"],
      ["\uE000", 1, "a", "a", "error"],
    ];
    const findings = rows.map(([file, line, rule, detail, severity]) => Object.freeze({ file, line, rule, detail, severity }));
    for (const input of [findings, findings.toReversed(), findings.map((_, i) => findings[(5 * i) % findings.length])]) {
      const result = formatFindings(Object.freeze(input));
      expect(result.map(({ file, line, rule, message, severity }) => [file, line, rule, message, severity])).toEqual(rows);
    }
  });

  it("formats findings from both checks on the same bad package", async () => {
    const pkg = { name: "example", cinatra: { kind: "skill" }, scripts: { prepare: "build" } };
    const files = [{ path: "package.json", bytes: Buffer.from(JSON.stringify(pkg)) }];
    const check = async () => formatFindings([
      ...checkExtensionFiles(files).findings, ...(await checkSubmissionFiles(files)).findings,
    ]);
    const result = await check();
    expect(result).toStrictEqual(await check());
    expect(result.map(({ rule, severity }) => [rule, severity])).toEqual([
      ["readme.section-contract", "error"],
      ["install.lifecycle-script", "error"],
      ["manifest.license-missing", "error"],
      ["manifest.sdk-abi-range-missing", "warning"],
    ]);
    for (const { rule, fix, message } of result) {
      expect(fix).toBe(FIXES[rule]);
      expect(message.trim()).not.toBe("");
    }
  });
});

it("never throws on an odd finding and takes no text from Object.prototype", () => {
  const unreadable = { rule: "readme.section-contract", get detail() { throw new Error("no"); } };
  const entries = formatFindings([null, undefined, 7, unreadable, ...["constructor", "__proto__", "toString"].map((rule) => ({ rule }))]);
  expect(entries).toHaveLength(7);
  for (const entry of entries) {
    for (const text of [entry.rule, entry.message, entry.fix]) expect(typeof text === "string" && text.length > 0).toBe(true);
  }
});

it.each(["skill", "workflow", "connector", "artifact"])("removes step screens safely from kind %s", (kind) => {
  const rule = kind === "artifact" ? "roles.step-screen-component-in-artifact" : "roles.step-screen-component-declared";
  const check = (fieldRenderers) => checkExtensionFiles([{
    path: "package.json", bytes: Buffer.from(JSON.stringify({ cinatra: { kind, fieldRenderers } })),
  }]).findings.map((row) => row.rule);
  expect(check([{ component: "./screen.js" }])).toContain(rule);
  expect(check({})).toContain(rule);
  expect(FIXES[rule]).toMatch(/^Remove cinatra\.fieldRenderers from this package\. .*agent\.$/);
  expect(check()).not.toContain(rule);
  expect(check()).not.toContain("roles.hitl-declaration-outside-agent");
});

it.each([{ findings: [raw] }, {}, 42, null, undefined])("rejects non-array input %j", (input) => {
  expect(() => formatFindings(input)).toThrow(TypeError);
  expect(() => formatFindings(input)).toThrow("Expected an array of findings.");
});

describe("fixes that interact with other rules", () => {
  const access = { "cinatra/config.json": '{"formatVersion":1,"access":{"scope":{"default":"user"}}}' };
  const example = (rule) => JSON.parse(FIXES[rule].match(/\{.*\}/)?.[0]);

  function check(cinatra, extra = {}, files = {}) {
    const pkg = { name: "example", license: "MIT", cinatra, ...extra };
    const contents = {
      "package.json": JSON.stringify(pkg),
      "README.md": "# Example\n\n" + "A description of the extension. ".repeat(8) + "\n\n## Capabilities\n\n- Read\n- Write",
      ...files,
    };
    return checkExtensionFiles(Object.entries(contents).map(([path, text]) => ({
      path, bytes: Buffer.from(text),
    }))).findings.map(({ rule }) => rule);
  }

  it("keeps a settings owner and supplies a working schema example", () => {
    const connector = { kind: "connector", sdkAbiRange: "^2", uiSurface: "schema-config" };
    const run = (fields) => check({ ...connector, ...fields }, {}, access);
    expect(run({ settingsOwner: [] })).toContain("manifest.connector-connection-fields");
    expect(run({})).toContain("manifest.connector-settings-owner-advisory");
    expect(FIXES["manifest.connector-connection-fields"]).toContain("settingsOwner");
    expect(run({ settingsOwner: "person", configSchema: example("manifest.config-schema-invalid") })).toEqual([]);
  });

  it("does not move a forbidden package into peer dependencies", () => {
    const skill = { kind: "skill", sdkAbiRange: "^2" };
    const deps = { "@cinatra-ai/mcp-client": "*" };
    expect(check(skill, { dependencies: deps })).toContain("manifest.sdk-copy-in-package");
    expect(check(skill, { peerDependencies: deps })).toContain("manifest.first-party-dependency");
    expect(FIXES["manifest.sdk-copy-in-package"]).not.toContain("peerDependencies");
    expect(check(skill)).toEqual([]);
  });

  it("removes renderer declarations completely when an assistant is also a connector", () => {
    const connector = { kind: "connector", sdkAbiRange: "^2", widgetStream: {} };
    const run = (fieldRenderers) => check({ ...connector, fieldRenderers }, {}, access);
    expect(run([{ component: "./screen.js" }])).toContain("assistant.chat-manifest-field");
    expect(run([{}])).toContain("roles.hitl-declaration-outside-agent");
    expect(FIXES["assistant.chat-manifest-field"]).toContain("cinatra.fieldRenderers");
    expect(run()).toEqual([]);
  });

  it("gives usable examples even when a missing object hides required fields", () => {
    const skill = { kind: "skill", sdkAbiRange: "^2" };
    const agent = { kind: "agent", sdkAbiRange: "^2" };
    const dependency = "manifest.dependencies-malformed";
    const assistant = "manifest.agent-assistant-config-invalid";
    expect(check({ ...skill, dependencies: [false] })).toEqual([dependency]);
    expect(check(agent, {}, { "cinatra/config.json": '{"assistant":true}' })).toEqual([assistant]);
    expect(check({ ...skill, dependencies: [example(dependency)] })).toEqual([]);
    expect(check(agent, {}, { "cinatra/config.json": JSON.stringify(example(assistant)) })).toEqual([]);
  });
});

describe("the advice for an input that setup does not ask for", () => {
  const found = (required, value) => {
    const inputs = [{ title: "topic", type: "string", ...value }];
    const flow = {
      component_type: "Flow",
      inputs,
      start_node: { $component_ref: "start" },
      $referenced_components: { start: { component_type: "StartNode", id: "start", inputs, metadata: { cinatra: { required } } } },
    };
    const files = [["package.json", { name: "@x/y-agent", cinatra: { kind: "agent" } }], ["cinatra/oas.json", flow]]
      .map(([path, json]) => ({ path, bytes: Buffer.from(JSON.stringify(json)) }));
    return checkExtensionFiles(files).findings.map((row) => row.rule).filter((rule) => rule === "flow.visible-input-not-asked");
  };

  it("clears the finding by either way it names", () => {
    const rule = "flow.visible-input-not-asked";
    expect(found([], {})).toEqual([rule]);
    const [, list, key] = FIXES[rule].match(/list the named input in metadata\.cinatra\.(required) on the start step, or give it a (default) /);
    expect(list).toBe("required");
    expect(found(["topic"], {})).toEqual([]);
    expect(found([], { [key]: "a" })).toEqual([]);
  });
});

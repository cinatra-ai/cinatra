import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";

const raw = { rule: "manifest.missing", detail: "No manifest.", file: "package.json" };
const noDetail = "The check reported a problem without details.";
const noText = "Review the reported problem and correct it in the extension.";
const filled = { rule: "unknown", severity: "error", message: noDetail, fix: noText };

describe("the extension check result", () => {
  it("exports the formatter through the package and keeps only result fields", () => {
    const fromPackage = createRequire(new URL("../../../packages/extensions/check/package.json", import.meta.url));
    expect(fromPackage.resolve("@cinatra-ai/extension-check/result")).toBe(
      fileURLToPath(new URL("../../../packages/extensions/check/src/result.mjs", import.meta.url)),
    );
    const finding = Object.freeze({ ...raw, item: "extra", message: "ignored", fix: "ignored", line: 1 });
    expect(formatFindings(Object.freeze([finding]))).toStrictEqual([{
      rule: raw.rule, severity: "error", file: raw.file, line: 1,
      message: raw.detail, fix: FIXES[raw.rule],
    }]);
  });

  it("maps warning, advisory and info to warning and each other value tried to error", () => {
    for (const severity of ["warning", "advisory", "info"]) {
      expect(formatFindings([{ ...raw, severity }])[0].severity).toBe("warning");
    }
    for (const severity of ["error", "blocker", "other", null, undefined, Symbol()]) {
      expect(formatFindings([{ ...raw, severity }])[0].severity).toBe("error");
    }
  });

  it("omits unusable line numbers", () => {
    for (const line of [undefined, null, false, "1", 0, -1, 1.5, NaN, Infinity, 2 ** 53, 1n, {}]) {
      expect(formatFindings([{ ...raw, line }])).toStrictEqual(formatFindings([raw]));
    }
  });

  it("fills missing, malformed and unreadable fields without coercion", () => {
    const text = { toString: () => "text" };
    const unreadable = {};
    for (const key of ["rule", "severity", "file", "line", "detail"]) {
      Object.defineProperty(unreadable, key, { get() { throw Error(key); } });
    }
    const inputs = [
      null, undefined, 7, {}, unreadable,
      { rule: " ", file: Symbol(), detail: Object.create(null) },
      { rule: text, severity: text, file: text, line: "1", detail: text },
      { detail: "  " },
    ];
    expect(formatFindings(inputs)).toStrictEqual(inputs.map(() => filled));
  });

  it("gives unknown and inherited rule names the same fallback text", () => {
    for (const rule of ["new.rule", "constructor", "__proto__", "toString"]) {
      expect(formatFindings([{ rule }])).toStrictEqual([{ ...filled, rule }]);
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

  it("puts a finding without a file before an empty file name, in either input order", () => {
    const findings = [{ ...raw, file: "" }, { rule: raw.rule, detail: raw.detail }];
    const without = { rule: raw.rule, severity: "error", message: raw.detail, fix: FIXES[raw.rule] };
    for (const input of [findings, findings.toReversed()]) {
      expect(formatFindings(input)).toStrictEqual([without, { ...without, file: "" }]);
    }
  });

  it("formats findings from both checks on the same bad package", async () => {
    const pkg = { name: "example", version: "1.0.0", cinatra: { kind: "skill" }, scripts: { prepare: "build" } };
    const files = [{ path: "package.json", bytes: Buffer.from(JSON.stringify(pkg)) }];
    const both = async () => [
      ...checkExtensionFiles(files).findings, ...(await checkSubmissionFiles(files)).findings,
    ];
    const found = await both();
    const result = formatFindings(found);
    expect(result).toStrictEqual(formatFindings(await both()));
    const expected = [
      ["readme.section-contract", "error"],
      ["install.lifecycle-script", "error"],
      ["manifest.license-missing", "error"],
      ["manifest.sdk-abi-range-missing", "warning"],
      ["manifest.skill-not-in-package", "error"],
    ];
    expect(found).toHaveLength(expected.length);
    expect(result).toStrictEqual(expected.map(([rule, severity]) => {
      const { file, detail } = found.find((finding) => finding.rule === rule);
      return { rule, severity, file, message: detail, fix: FIXES[rule] };
    }));
  });
});

it.each(["skill", "workflow", "connector", "artifact"])("gives the step screen declaration of kind %s its rule and whole fix", (kind) => {
  const rule = kind === "artifact" ? "roles.step-screen-component-in-artifact" : "roles.step-screen-component-declared";
  const fixes = (fieldRenderers) => formatFindings(checkExtensionFiles([{
    path: "package.json", bytes: Buffer.from(JSON.stringify({ cinatra: { kind, fieldRenderers } })),
  }]).findings).filter((row) => row.rule === rule).map((row) => row.fix);
  const fix = "Remove cinatra.fieldRenderers from this package. The step belongs to an agent.";
  expect(fixes([{ component: "./screen.js" }])).toStrictEqual([fix]);
  expect(fixes({})).toStrictEqual([fix]);
});

it("gives a sharing panels import its file and line, not the key of path and specifier", () => {
  const path = "src/a -> b.tsx";
  const specifier = "@cinatra-ai/sdk-ui/connector-sharing-panels?label=a -> b";
  const files = Object.entries({
    "package.json": JSON.stringify({ name: "example", cinatra: { kind: "connector" } }),
    [path]: `import "${specifier}";`,
  }).map(([name, text]) => ({ path: name, bytes: Buffer.from(text) }));
  const found = checkExtensionFiles(files).findings.filter((row) => row.rule === "imports.sharing-panels-in-extension");
  const [result, ...more] = formatFindings(found);
  expect(more).toStrictEqual([]);
  expect(result).toStrictEqual({
    rule: "imports.sharing-panels-in-extension", severity: "error",
    file: path, line: 1, message: found[0].detail, fix: FIXES["imports.sharing-panels-in-extension"],
  });
  expect(result.message).toContain(path);
  expect(result.message).toContain(specifier);
});

it.each([{ findings: [raw] }, {}, 42, null, undefined])("rejects non-array input %j", (input) => {
  expect(() => formatFindings(input)).toThrow(TypeError);
  expect(() => formatFindings(input)).toThrow(/^Expected an array of findings\.$/);
});

describe("advice that another rule bears on", () => {
  function check(cinatra, extra = {}) {
    const pkg = { name: "example", version: "1.0.0", license: "MIT", cinatra, ...extra };
    const readme = "# Example\n\n" + "A description of the extension. ".repeat(8) + "\n\n## Capabilities\n\n- Read\n- Write";
    return formatFindings(checkExtensionFiles(Object.entries({ "package.json": JSON.stringify(pkg), "README.md": readme, ...(cinatra.kind === "skill" ? { "skills/sample/SKILL.md": "# Sample\n" } : {}) })
      .map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings);
  }

  it("tells a skill with the MCP client under dependencies to remove it", () => {
    const skill = { kind: "skill", sdkAbiRange: "^2" };
    const deps = { "@cinatra-ai/mcp-client": "*" };
    const found = check(skill, { dependencies: deps });
    expect(found.map(({ rule }) => rule)).toStrictEqual(["manifest.first-party-dependency", "manifest.sdk-copy-in-package"]);
    expect(found[1]).toStrictEqual({
      rule: "manifest.sdk-copy-in-package", severity: "error", file: "package.json",
      message: "dependencies names @cinatra-ai/mcp-client, which the application provides. Remove it; an install refuses it here.",
      fix: "Remove the host package from dependencies and exclude bundled copies. Use a peer declaration only for permitted SDK packages. Agents, skills, workflows and any package with a cinatra/oas.json must omit UI dependencies even as peers.",
    });
    expect(found[0].fix).toBe("Remove the package from dependencies, peerDependencies and optionalDependencies. Declare any extension dependency in cinatra.dependencies.");
    // The peers are no way out: the other rule refuses the package there too.
    expect(check(skill, { peerDependencies: deps }).map(({ rule }) => rule)).toStrictEqual(["manifest.first-party-dependency"]);
  });
});

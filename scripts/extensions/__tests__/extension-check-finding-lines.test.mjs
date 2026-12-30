// A finding in a code file carries the line (cinatra#7011).

import { describe, expect, it } from "vitest";

import {
  assistantChatFindings,
  connectorModelFindings,
  connectorWorkFindings,
  findingKey,
  hostPeerValueImportFindings,
  partitionAgainstBaseline,
  SHARING_PANELS_SPECIFIERS,
  sharingPanelsImportFindings,
  uiImportFindings,
} from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";

const run = (rule, pkg, files, ...more) => rule(pkg, Object.keys(files), (rel) => files[rel], ...more);
const lines = (found) => found.map((f) => [f.file, f.item, f.line]);
const of = (kind, more = {}) => ({ name: "@example-org/sample", cinatra: { kind, ...more } });

const UI = "@cinatra-ai/sdk-ui";
const SHARING = SHARING_PANELS_SPECIFIERS[0];
const PEER = "@cinatra-ai/sdk-extensions";

describe("the line of the first crossing", () => {
  it("of a UI import, for each specifier of its own", () => {
    const files = { "src/a.ts": `const a = 1;\n\nexport * from "${UI}/two";\nimport x from "${UI}";\nimport y from "${UI}/two";\nimport z from "${UI}";\n` };
    expect(lines(run(uiImportFindings, of("agent"), files))).toEqual([
      ["src/a.ts", `imports["${UI}"]`, 4],
      ["src/a.ts", `imports["${UI}/two"]`, 3],
    ]);
  });

  it.each([
    ["a byte order mark", `\uFEFF// about this file\r\n\r\nimport x from "${UI}";\r\n`],
    ["a shebang", `#!/usr/bin/env node\r\n// about this file\r\nimport x from "${UI}";\r\n`],
  ])("counts CRLF, a first comment line and %s", (_what, text) => {
    expect(lines(run(uiImportFindings, of("skill"), { "src/a.mjs": text }))).toEqual([["src/a.mjs", `imports["${UI}"]`, 3]]);
  });

  it("of an import written over several lines is the line of the specifier", () => {
    const files = { "src/a.ts": `import {\n  one,\n} from "${UI}";\n` };
    expect(run(uiImportFindings, of("agent"), files)[0].line).toBe(3);
  });

  it("of each rule of a connector's work", () => {
    const files = {
      "src/a.ts": [
        "// contentEditorDispatch in a comment is no crossing",
        'fetch("/api/chat");',
        "const a = contentEditorDispatch;",
        'const b = "@cinatra-ai/host:content-editor-dispatch";',
        'fetch("/api/assistants/chat");',
      ].join("\r\n"),
    };
    expect(run(connectorWorkFindings, of("connector"), files).map((f) => [f.rule, f.line])).toEqual([
      ["connector.calls-chat-route", 2],
      ["connector.starts-agent", 3],
    ]);
  });

  it("of a chat call is the earlier one in the file, also when the walk meets the later one first", () => {
    const files = { "src/a.ts": '(await fetch("/api/chat"))\n  .x.fetch(\n    "/api/chat");\n' };
    expect(run(connectorWorkFindings, of("connector"), files).map((f) => f.line)).toEqual([1]);
  });

  it("of each use of a model, and none for a declared library", () => {
    const facts = { libraries: ["sample-model"], hosts: ["api.example.com"] };
    const pkg = { ...of("connector"), dependencies: { "sample-model": "1.0.0" } };
    const files = {
      "src/a.ts": [
        "// one",
        'const other = 1;',
        'const url = "https://api.example.com/v1";',
        'import a from "sample-model/sub";',
        'const b = await import("sample-model");',
        'const again = "https://api.example.com/v2";',
      ].join("\n"),
    };
    const found = lines(run(connectorModelFindings, pkg, files, facts));
    expect(found).toEqual([
      ["package.json", "dependencies sample-model", undefined],
      ["src/a.ts", "host api.example.com", 3],
      ["src/a.ts", "library sample-model", 4],
    ]);
  });

  it("of a library that is loaded by more specifiers than a call takes arguments", () => {
    const facts = { libraries: ["sample-model"], hosts: [] };
    const imports = Array.from({ length: 200_000 }, (_, at) => `import "sample-model/${at}";`);
    const files = { "src/a.ts": ["// one", "", ...imports].join("\n") };
    expect(lines(run(connectorModelFindings, of("connector"), files, facts))).toEqual([["src/a.ts", "library sample-model", 3]]);
  }, 60_000);

  it("of a host is the first line that writes it, as an address or as its name", () => {
    const facts = { libraries: [], hosts: ["api.example.com"] };
    const at = (...written) => run(connectorModelFindings, of("connector"), { "src/a.ts": written.join("\n") }, facts).map((f) => f.line);
    const [name, address] = ['const h = "api.example.com";', 'const u = "https://api.example.com/v1";'];
    expect([at("", name, address), at("", address, name), at("", "", name)]).toEqual([[2], [2], [3]]);
  });

  it("of a use of a model service of the host", () => {
    const files = { "src/a.ts": '\n\nconst a = "llm-provider-adapter";\nconst b = "llm-provider-adapter";\n' };
    expect(run(connectorModelFindings, of("connector"), files).map((f) => [f.item, f.line])).toEqual([["service llm-provider-adapter", 3]]);
  });

  it("of a registration of an assistant, and none for its manifest", () => {
    const pkg = of("connector", { widgetStream: {}, views: {} });
    const files = { "src/a.ts": '\n\nctx.registerProvider("chat-user-context", one);\nctx.registerProvider("chat-user-context", two);\n' };
    expect(lines(run(assistantChatFindings, pkg, files))).toEqual([
      ["package.json", "cinatra.views", undefined],
      ["src/a.ts", "chat-user-context", 3],
    ]);
    // Where the rule only knows the file, the finding has no line at all.
    expect(Object.keys(run(assistantChatFindings, pkg, files)[0]).sort()).toEqual(["detail", "file", "item", "rule"]);
  });

  it("of the sharing panels, with the path beside the key", () => {
    const files = { "src/a.ts": `\nconst a = require("${SHARING}");\nimport b from "${SHARING}";\n` };
    const [found] = run(sharingPanelsImportFindings, of("connector"), files, SHARING_PANELS_SPECIFIERS);
    expect(found).toMatchObject({ file: `src/a.ts -> ${SHARING}`, sourceFile: "src/a.ts", line: 2 });
    expect(formatFindings([found])[0]).toMatchObject({ file: "src/a.ts", line: 2 });
  });

  it("of a value import of a host peer, not of the type import above it", () => {
    const files = {
      "src/register.ts": 'import "./other";\n',
      "src/other.ts": `import type { A } from "${PEER}";\n\nimport { b } from "${PEER}";\nimport { c } from "${PEER}";\n`,
    };
    const pkg = of("connector", { serverEntry: "./src/register.ts" });
    expect(lines(run(hostPeerValueImportFindings, pkg, files))).toEqual([["src/other.ts", PEER, 3]]);
  });
});

describe("a code file that does not parse", () => {
  const packed = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));

  it("is named with its line", async () => {
    const found = await findingsOf({ files: packed({
      "package.json": JSON.stringify(of("agent")),
      "src/broken.ts": "const a = 1;\r\nconst = ;\r\n",
    }) });
    const broken = formatFindings(found).filter((f) => f.rule === "check.package-unreadable");
    expect(broken.map((f) => [f.file, f.line])).toEqual([["src/broken.ts", 2]]);
  });

  const unreadable = async (files) => {
    const [found] = (await findingsOf({ files: packed(files) })).filter((f) => f.rule === "check.package-unreadable");
    return [found.file, found.line, found.detail];
  };
  const good = JSON.stringify(of("agent"));

  it.each([
    ["the package.json", { "package.json": '{\r\n"a": 1,\r\n}' }, ["package.json", 3, "package.json does not parse as JSON at line 3."]],
    ["a nested package.json", { "package.json": good, "vendor/package.json": '{\n\n"a": 1,}' }, ["vendor/package.json", 3, "vendor/package.json is no valid JSON."]],
    ["a nested package.json of which the parser names no line", { "package.json": good, "vendor/package.json": '{\n"a": x}' }, ["vendor/package.json", undefined, "vendor/package.json is no valid JSON."]],
    ["a package.json of which the parser names no line", { "package.json": '{\n"a": x}' }, ["package.json", undefined, "package.json does not parse as JSON."]],
  ])("%s is named, with its line where known", async (_what, files, expected) => {
    expect(await unreadable(files)).toEqual(expected);
  });

  it("while a package without a package.json names no file", async () => {
    const [found] = await findingsOf({ files: packed({ "a.md": "" }) });
    expect(Object.keys(found).sort()).toEqual(["detail", "rule", "severity"]);
  });
});

describe("the key of a known finding holds no line", () => {
  const at = (before) => run(uiImportFindings, of("agent"), { "src/a.ts": `${before}import x from "${UI}";\n` })[0];

  it("is the same for the same crossing on another line", () => {
    const key = `roles.ui-import-in-agent-skill-or-workflow::src/a.ts::imports["${UI}"]`;
    expect([at("").line, at("\n\n").line]).toEqual([1, 3]);
    expect([findingKey(at("")), findingKey(at("\n\n"))]).toEqual([key, key]);
    const { blocking, known } = partitionAgainstBaseline("p", [at("\n\n")], { p: { [key]: "x#1" } }, false, "list.json");
    expect([blocking.length, known.length]).toEqual([0, 1]);
  });

  it("is the path and specifier for the sharing panels", () => {
    const files = { "src/a.ts": `\n\nimport b from "${SHARING}";\n` };
    const [found] = run(sharingPanelsImportFindings, of("connector"), files, SHARING_PANELS_SPECIFIERS);
    expect(findingKey(found)).toBe(`${found.rule}::src/a.ts -> ${SHARING}`);
  });
});

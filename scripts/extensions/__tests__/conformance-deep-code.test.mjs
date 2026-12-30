// A packed code file can be one long chain, for example thousands of calls joined with commas. Its syntax
// tree is then deeper than the call stack. The check reads such a file as it reads any other.
// red-first-expect: Maximum call stack size exceeded
import { describe, expect, it } from "vitest";
import * as rules from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const calls = Array.from({ length: 20_000 }, (_, i) => `f(${i})`);
/** The chain with `expression` as its first part, which stands deepest in the tree, and as its last. */
const inChain = (expression) => [[expression, ...calls], [...calls, expression]].map((parts) => `${parts.join(",\n")};\n`);
/** The chain with a statement before it and behind it. */
const besideChain = (statement) => inChain("f()").flatMap((chain) => [`${statement}\n${chain}`, `${chain}${statement}\n`]);
const [FIRST, LAST] = [1, calls.length + 1];
/** A request that is built before the chain and handed over behind it, on the line WRITE. The chain holds `expression`. */
const requestAround = (expression) => inChain(expression).map((chain) => `const req = {};\n${chain}ctx.saveObject(req);\n`);
const WRITE = calls.length + 3;

/** The findings of a reader of one package over one code file. */
const over = (read, cinatra, name = "src/a.ts") => (code) => {
  const files = { "package.json": "{}", [name]: code };
  return read({ name: "@example-org/made-up", cinatra }, Object.keys(files), (rel) => files[rel]).map((f) => f.item ?? f.rule ?? f);
};
const connector = over(rules.connectorWorkFindings, { kind: "connector" });
const assistant = over(rules.assistantChatFindings, { kind: "connector", llmProvider: { abiVersion: 2, provider: "openai" } });
/** What the code loads at run time. Answers with a text where the reader is missing, so a test fails at what it asks. */
const loads = (code) => rules.runtimeLoads?.("a.ts", code) ?? "the reader is missing";
const shipped = (code) => {
  const files = { "cinatra/a.mjs": code, "lib/b.mjs": "" };
  return rules.agentFilesShippedFromTree({ name: "@example-org/made-up", files: ["cinatra"] }, Object.keys(files), (rel) => files[rel]);
};

describe("reads a code file that is one long chain", () => {
  it.each([
    ["a write with a type", (code) => rules.objectWriteLines("a.ts", code), inChain("ctx.saveObject({ typeHint: 1 })"), [[FIRST], [LAST]]],
    ["a write whose request gets its type", (code) => rules.objectWriteLines("a.ts", code), requestAround("req.typeHint = 1"), [[WRITE], [WRITE]]],
    ["no write whose request gets no type", (code) => rules.objectWriteLines("a.ts", code), requestAround("req.label = 1"), [[], []]],
    ["a text for the knowledge graph", (code) => rules.episodeWriteLines("a.ts", code), inChain("ctx.addGraphitiEpisodeForObject(x)"), [[FIRST], [LAST]]],
    ["an import of the UI package", (code) => rules.uiImportSpecifiers("a.ts", code), besideChain('import { Button } from "@cinatra-ai/sdk-ui";'), Array(4).fill(["@cinatra-ai/sdk-ui"])],
    ["an import", (code) => rules.moduleSpecifiers("a.ts", code), inChain('import("made-up")'), Array(2).fill(["made-up"])],
    ["an import at run time", loads, inChain('import("made-up")'), Array(2).fill([{ spec: "made-up", form: "import" }])],
    ["a require() at run time", loads, inChain('require("made-up")'), Array(2).fill([{ spec: "made-up", form: "require" }])],
    ["a require() beside a chain of calls on one value", loads, [`require("made-up");\nq${".a()".repeat(20_000)};\nexport class A { m() { return require("other"); } }\n`], [[{ spec: "made-up", form: "require" }, { spec: "other", form: "require" }]]],
    ["the name of a rule", (code) => [...rules.ruleNamesInCode("a.ts", code)], inChain('({ rule: "made.up" })'), Array(2).fill(["made.up"])],
    ["a call of a chat route", connector, inChain('fetch("/api/chat")'), Array(2).fill(["connector.calls-chat-route"])],
    ["a provider that an assistant may not register", assistant, inChain('ctx.capabilities.registerProvider("chat-user-context", {})'), Array(2).fill(["chat-user-context"])],
    ["a file that the code names", shipped, inChain('import("../lib/b.mjs")'), Array(2).fill(["cinatra/a.mjs", "lib/b.mjs"])],
  ])("and finds %s in it", (_what, read, codes, due) => {
    expect(codes.map(read)).toEqual(due);
  });

  it.each(["agent", "skill", "connector", "artifact"])("in a package of kind %s, with the findings it has for a short file", async (kind) => {
    const check = (code) => {
      const files = {
        "package.json": JSON.stringify({ name: `@example-org/made-up-${kind}`, version: "0.1.0", license: "MIT", files: ["src", "cinatra"], cinatra: { kind, apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2" } }),
        "README.md": "# Made up\n",
        "src/big.ts": code,
      };
      return checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));
    };
    expect(await check(inChain("f()")[0])).toEqual(await check("f();\n"));
  });
});

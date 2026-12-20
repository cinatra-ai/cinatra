/**
 * Hermetic regression gate for the web-scrape-agent OAS.
 *
 * Loads `extensions/cinatra-ai/web-scrape-agent/cinatra/oas.json` from disk and
 * asserts that the authored OAS validates clean against:
 *   - validateOasAgentJson (L1 validator)
 *   - scanOasForLlmMetadata (LLM metadata scanner)
 *   - scanOasForStartNodeInputsWithoutRequired (StartNode required-input invariant)
 *
 * Additionally enforces: agentspec_version, component_type, packageName,
 * the OpenAI/gpt-5 LLM pair, the web_search-only toolbox declaration, the
 * bridge ApiNode targeting templated /api/llm-bridge with its instructions
 * inline in `data.system` (the package ships no skill and the step sets no
 * skill_source_path), the step's declared tool list, correct
 * StartNode required+hidden coverage, and EndNode shape.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/web-scrape-agent-validates.test.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import {
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  validateOasAgentJson,
} from "../validate-agent-json";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/web-scrape-agent/cinatra/oas.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;

describe("web-scrape-agent OAS validates against L1, LLM-metadata, and StartNode input scans", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    expect(validateOasAgentJson(oas)).toEqual([]);
  });

  it("scanOasForLlmMetadata returns [] (no OAS-LLM-001..004 findings)", () => {
    expect(scanOasForLlmMetadata(oas)).toEqual([]);
  });

  it("scanOasForStartNodeInputsWithoutRequired returns [] (invariant covered by required+hidden)", () => {
    expect(scanOasForStartNodeInputsWithoutRequired(oas)).toEqual([]);
  });

  it("declares agentspec_version 26.1.0 + component_type Flow", () => {
    expect(oas.agentspec_version).toBe("26.1.0");
    expect(oas.component_type).toBe("Flow");
  });

  it("declares metadata.cinatra.packageName matching the package.json name", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.packageName).toBe("@cinatra-ai/web-scrape-agent");
  });

  it("declares metadata.cinatra.llm = { preferredProvider: 'openai', preferredModel: 'gpt-5.5' } with no extra keys", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    const llm = cinatra.llm as Record<string, unknown>;
    expect(llm).toEqual({
      preferredProvider: "openai",
      preferredModel: "gpt-5.5",
    });
  });

  it("declares metadata.cinatra.toolboxes = ['web_search'] (exactly one entry, no MCP server ids)", () => {
    const metadata = oas.metadata as Record<string, unknown>;
    const cinatra = metadata.cinatra as Record<string, unknown>;
    expect(cinatra.toolboxes).toEqual(["web_search"]);
  });

  it("has exactly two ApiNodes, the bridge node targeting templated /api/llm-bridge with inline instructions (no skill_source_path)", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const apiNodes = Object.values(refs).filter((c) => c.component_type === "ApiNode");
    expect(apiNodes).toHaveLength(2);
    const apiNode = apiNodes.find((c) => c.id === "extract")!;
    expect(apiNode.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    expect(apiNode.http_method).toBe("POST");
    const data = apiNode.data as Record<string, unknown>;
    expect(data.agent_id).toBe("web-scrape-agent");
    // skill_source_path is omitted, and the package ships no skill of its own:
    // the bridge's own-skill probe (discoverBridgeSkillPath() in
    // src/app/api/llm-bridge/route.ts) looks for
    //   <installDir>/cinatra-ai/<agent_id>/skills/<agent_id>/SKILL.md
    // and finds no file. The step's instructions are inline in `data.system`
    // (see the next test, which pins that).
    expect(data.skill_source_path).toBeUndefined();
  });

  it("the extract step declares its tool list [web_search] (an exact list, not the whole toolbox)", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const step = Object.values(refs).find((c) => c.component_type === "ApiNode" && c.id === "extract")!;
    const meta = (step.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.tools).toEqual(["web_search"]);
  });

  it("the package carries no skill: no skills folder, no SKILL.md, no skill dependency, no skill_source_path, and the step's instructions are inline", () => {
    // The tool list [web_search] drops no skill, because the agent has none: its
    // own SKILL.md was folded into the step's `data.system`, and the package
    // ships only its `cinatra` folder. No skill reaches the step by another way
    // either (no dependency edge of kind skill, no skill_source_path).
    const packageRoot = path.resolve(path.dirname(oasPath), "..");
    expect(fs.existsSync(path.join(packageRoot, "skills"))).toBe(false);
    const skillFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.toLowerCase() === "skill.md") skillFiles.push(path.relative(packageRoot, full));
      }
    };
    walk(packageRoot);
    expect(skillFiles).toEqual([]);

    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      cinatra?: { dependencies?: Array<{ kind?: string }> };
    };
    const dependencies = pkg.cinatra?.dependencies ?? [];
    expect(dependencies.filter((d) => d.kind === "skill")).toEqual([]);

    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const step = Object.values(refs).find((c) => c.component_type === "ApiNode" && c.id === "extract")!;
    const data = step.data as Record<string, unknown>;
    expect(data.skill_source_path).toBeUndefined();
    expect(typeof data.system).toBe("string");
    expect((data.system as string).trim().length).toBeGreaterThan(0);
  });

  it("StartNode declares required=[seedUrls,outputSchemaSource,instructions] + hidden=[maxUrls,followLinks,maxDepth,outputSchema,cinatra_run_id]", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = refs.start;
    expect(start).toBeDefined();
    const meta = (start!.metadata as Record<string, unknown> | undefined)?.cinatra as
      | Record<string, unknown>
      | undefined;
    expect(meta?.required).toEqual(["seedUrls", "outputSchemaSource", "instructions"]);
    expect(meta?.hidden).toEqual(["maxUrls", "followLinks", "maxDepth", "outputSchema", "cinatra_run_id"]);
  });

  it("every array-typed field in the OAS carries an item schema (json_schema.items with a type)", () => {
    const offenders: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((entry, index) => walk(entry, path + "[" + index + "]"));
        return;
      }
      if (node === null || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (record.type === "array") {
        const jsonSchema = record.json_schema as Record<string, unknown> | undefined;
        const items = jsonSchema?.items as Record<string, unknown> | undefined;
        if (!items || typeof items.type !== "string") {
          offenders.push(path + " (" + String(record.title ?? "untitled") + ")");
        }
      }
      for (const key of Object.keys(record)) walk(record[key], path + "." + key);
    };
    walk(oas, "");
    expect(offenders).toEqual([]);
  });

  it("EndNode declares the 4 expected outputs (items, sourceUrls, extractionNotes, failures) with correct types", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const end = refs.end;
    expect(end).toBeDefined();
    const outputs = end!.outputs as Array<Record<string, unknown>>;
    const byTitle = new Map(outputs.map((o) => [o.title as string, o.type as string]));
    expect(byTitle.get("items")).toBe("array");
    expect(byTitle.get("sourceUrls")).toBe("array");
    expect(byTitle.get("extractionNotes")).toBe("string");
    expect(byTitle.get("failures")).toBe("array");
  });
});

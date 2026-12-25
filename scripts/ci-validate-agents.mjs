#!/usr/bin/env node
// scripts/ci-validate-agents.mjs
// Validates the cinatra/oas.json of every kind "agent" extension under
// extensions/cinatra-ai/: it must be an OAS Flow document.
// Usage: node scripts/ci-validate-agents.mjs
// Exit 0: all files valid. Exit 1: one or more files failed validation.
//
// Canonical layout is extensions/cinatra-ai/<slug>/cinatra/oas.json, the only
// definition file the product reads (#4920). An agent that ships only the old
// cinatra/agent.json fails with a message naming the file to move.
// Limits: only a folder whose package.json declares cinatra.kind "agent" is
// checked. The check reads the accepted agentspec_version and the keys the
// compiler's flow schema requires (validateOasDefinition); it is not a compile,
// so a definition that passes can still be refused for what its nodes hold.

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assertExtensionsPresent } from "./audit/lib/assert-extensions-cloned.mjs";
// Shared assistant-declaration predicates (the SAME pinned mirror the manifest
// generator's validateAgentAssistantDeclaration reuses) so this validator and
// the fail-closed BLOCKING generator step never drift on what a config.json
// assistant declaration is.
import {
  hasAssistantBlock,
  validateAssistantConfig,
} from "./audit/connector-access-config-gate.mjs";
// The values the compiler itself reads. A .ts file with node: imports only, which
// node loads with nothing installed.
import { OAS_AGENTSPEC_VERSION, OAS_CINATRA_TYPES } from "../packages/agents/src/agent-definition-order.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, "..");
// Agents live under extensions/cinatra-ai/<slug>/
const agentsDir = join(projectRoot, "extensions", "cinatra-ai");

const NOT_A_FLOW_MESSAGE =
  'cinatra/oas.json must be an OAS Flow document (component_type "Flow" with an agentspec_version string)';

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isReference = (value) => isObject(value) && typeof value.$component_ref === "string";
const isPort = (value) => isObject(value) && typeof value.title === "string" && typeof value.type === "string";
const isControlFlowEdge = (value) =>
  isObject(value)
  && value.component_type === "ControlFlowEdge"
  && typeof value.name === "string"
  && isReference(value.from_node)
  && isReference(value.to_node);

/** The lists the compiler's flow schema requires, and what it requires of each entry. */
const REQUIRED_LISTS = [
  ["inputs", isPort, "an object with a string title and a string type"],
  ["outputs", isPort, "an object with a string title and a string type"],
  ["nodes", isReference, 'a component reference ({"$component_ref": "<id>"})'],
  ["control_flow_connections", isControlFlowEdge, "a ControlFlowEdge with a string name and the references from_node and to_node"],
];

/**
 * Check one parsed cinatra/oas.json. It must be an OAS Flow with the version and
 * the required keys the compiler takes; any other document fails. Pure +
 * exported for unit testing.
 *
 * @param {unknown} content the parsed JSON of cinatra/oas.json
 * @returns {string[]} the errors; empty when the document passes
 */
export function validateOasDefinition(content) {
  const isOas = typeof content?.agentspec_version === "string"
    && content.component_type === "Flow";
  if (!isOas) return [NOT_A_FLOW_MESSAGE];

  const errors = [];

  // What the compiler's flow schema (packages/agents/src/oas-compiler.ts) requires.
  // The test of this script compares the two at every position of a small Flow.
  if (content.agentspec_version !== OAS_AGENTSPEC_VERSION) {
    errors.push(
      `agentspec_version must be "${OAS_AGENTSPEC_VERSION}", the one version the compiler accepts (found ${JSON.stringify(content.agentspec_version)})`,
    );
  }
  if (!content.id || typeof content.id !== "string") {
    errors.push("id is required and must be a non-empty string");
  }
  if (!content.name || typeof content.name !== "string") {
    errors.push("name is required and must be a non-empty string");
  }
  const cinatra = content.metadata?.cinatra ?? null;
  if (!cinatra || typeof cinatra !== "object" || Array.isArray(cinatra)) {
    errors.push("metadata.cinatra object is required for OAS-format agents");
  } else {
    if (!OAS_CINATRA_TYPES.includes(cinatra.type)) {
      const accepted = OAS_CINATRA_TYPES.map((type) => `"${type}"`).join(", ");
      errors.push(`metadata.cinatra.type is required and must be one of ${accepted}`);
    }
    // packageName/packageVersion in metadata.cinatra are
    // optional — they live in the sibling package.json by convention.
    // When present in metadata.cinatra, validate type only.
    if (cinatra.packageName !== undefined && typeof cinatra.packageName !== "string") {
      errors.push("metadata.cinatra.packageName must be a string when present");
    }
    if (cinatra.packageVersion !== undefined && typeof cinatra.packageVersion !== "string") {
      errors.push("metadata.cinatra.packageVersion must be a string when present");
    }
  }
  for (const [field, isEntry, entry] of REQUIRED_LISTS) {
    const list = content[field];
    if (!Array.isArray(list)) {
      errors.push(`${field} is required and must be an array`);
      continue;
    }
    const bad = list.findIndex((value) => !isEntry(value));
    if (bad !== -1) errors.push(`${field}[${bad}] must be ${entry}`);
  }
  if (!isReference(content.start_node)) {
    errors.push('start_node is required and must be a component reference ({"$component_ref": "<id>"})');
  }
  if (!isObject(content.$referenced_components)) {
    errors.push("$referenced_components is required and must be an object");
  }

  return errors;
}

const OLD_LAYOUT_MESSAGE =
  "move cinatra/agent.json to cinatra/oas.json: the product reads only cinatra/oas.json and does not load cinatra/agent.json";

/**
 * Decide how ci-validate-agents should treat a `kind:"agent"` package, given
 * which definition files exist. Pure + exported for unit testing. Fail-closed:
 * a config.json assistant SKIP requires no oas.json AND no old agent.json AND a
 * VALID assistant declaration (the SAME pinned mirror — hasAssistantBlock +
 * validateAssistantConfig — that the manifest generator's
 * validateAgentAssistantDeclaration reuses, so the two never drift).
 *
 * @param {{ hasOas: boolean, hasLegacy: boolean, config: unknown, packageName: string }} input
 *   `config` is the parsed cinatra/config.json object, or null when absent.
 * @returns {{ verdict: "oas" | "old-layout" | "assistant" | "assistant-invalid" | "missing", errors?: string[] }}
 *   oas → validate cinatra/oas.json; old-layout → only the old cinatra/agent.json
 *   (`hasLegacy`), which the product does not load, FAIL; assistant → config.json-declared
 *   assistant, defer/skip; assistant-invalid → malformed assistant block, FAIL;
 *   missing → no definition at all, FAIL.
 */
export function classifyAgentDefinition({ hasOas, hasLegacy, config, packageName }) {
  if (hasOas) return { verdict: "oas" };
  if (hasLegacy) return { verdict: "old-layout", errors: [OLD_LAYOUT_MESSAGE] };
  if (config && hasAssistantBlock(config)) {
    const errors = validateAssistantConfig(config, packageName);
    return errors.length > 0
      ? { verdict: "assistant-invalid", errors }
      : { verdict: "assistant" };
  }
  return { verdict: "missing" };
}

async function main() {
  // Fail-closed: the agent source is cloned back before this gate
  // in CI. If the extension tree is absent/under-populated the gate must NOT
  // greenwash by finding "nothing to validate".
  assertExtensionsPresent(projectRoot, "ci-validate-agents");
  let entries;
  try {
    entries = await readdir(agentsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") {
      console.log("agents/ directory not found — nothing to validate.");
      process.exit(0);
    }
    throw err;
  }

  let failCount = 0;
  let passCount = 0;
  let skippedNonAgents = 0;
  let skippedAssistantDecl = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Validate AGENTS only. extensions/cinatra-ai/ holds all five kinds; the
    // non-agent kinds (connector/artifact/skill/workflow) have no
    // cinatra/oas.json by design, so validating them here flags 40+ false
    // "oas.json not found" failures. Read the extension's declared
    // cinatra.kind from package.json and skip anything that isn't an agent.
    let kind;
    let packageName;
    try {
      const pkg = JSON.parse(await readFile(join(agentsDir, entry.name, "package.json"), "utf8"));
      kind = pkg?.cinatra?.kind;
      packageName = typeof pkg?.name === "string" ? pkg.name : `@cinatra-ai/${entry.name}`;
    } catch {
      kind = undefined;
      packageName = `@cinatra-ai/${entry.name}`;
    }
    if (kind !== "agent") {
      skippedNonAgents++;
      continue;
    }
    // extensions/cinatra-ai/<slug>/cinatra/oas.json is the definition; the old
    // cinatra/agent.json is only probed to fail it with the file to move.
    const oasPath = join(agentsDir, entry.name, "cinatra", "oas.json");
    const legacyPath = join(agentsDir, entry.name, "cinatra", "agent.json");
    const configPath = join(agentsDir, entry.name, "cinatra", "config.json");
    const hasOas = existsSync(oasPath);
    const hasLegacy = existsSync(legacyPath);

    // Third agent form (epic #1873 W6/W7): an ASSISTANT-kind agent declares via
    // cinatra/config.json's `assistant` block instead of a compiled-plan
    // oas.json. Read config.json ONLY when there is no oas.json and no old
    // agent.json; malformed JSON is an honest FAIL (not a
    // silent skip). `config` stays null otherwise.
    let config = null;
    if (!hasOas && !hasLegacy && existsSync(configPath)) {
      try {
        config = JSON.parse(await readFile(configPath, "utf8"));
      } catch (parseErr) {
        console.error(`FAIL ${configPath}: invalid JSON — ${parseErr.message}`);
        failCount++;
        continue;
      }
    }

    const classification = classifyAgentDefinition({ hasOas, hasLegacy, config, packageName });
    if (classification.verdict === "assistant") {
      // config.json-declared assistant — its declaration is owned + fully
      // validated by the manifest generator's validateAgentAssistantDeclaration
      // (a fail-closed BLOCKING build step) + the assistant-declaration gate.
      // This OAS validator defers to them.
      console.log(`SKIP ${configPath} (config.json-declared assistant — validated by the assistant-declaration gate)`);
      skippedAssistantDecl++;
      continue;
    }
    if (classification.verdict === "assistant-invalid") {
      // A malformed assistant block still FAILS here (fail-closed; same pinned
      // mirror the generator uses) rather than being green-washed as a skip.
      console.error(`FAIL ${configPath}: assistant declaration invalid:`);
      for (const e of classification.errors) console.error(`  - ${e}`);
      failCount++;
      continue;
    }
    if (classification.verdict === "old-layout") {
      console.error(`FAIL ${legacyPath}: ${classification.errors.join("; ")}`);
      failCount++;
      continue;
    }
    if (classification.verdict === "missing") {
      // No oas.json, no old agent.json, no assistant declaration → genuinely broken.
      console.error(`FAIL ${oasPath}: cinatra/oas.json not found`);
      failCount++;
      continue;
    }
    let raw;
    try {
      raw = await readFile(oasPath, "utf8");
    } catch {
      console.error(`FAIL ${oasPath}: cinatra/oas.json is unreadable`);
      failCount++;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      console.error(`FAIL ${oasPath}: invalid JSON — ${parseErr.message}`);
      failCount++;
      continue;
    }
    const errors = validateOasDefinition(parsed);
    if (errors.length > 0) {
      console.error(`FAIL ${oasPath}:`);
      for (const err of errors) {
        console.error(`  - ${err}`);
      }
      failCount++;
    } else {
      console.log(`PASS ${oasPath}`);
      passCount++;
    }
  }

  console.log(`\nResults: ${passCount} passed, ${failCount} failed, ${skippedNonAgents} skipped (non-agent kinds), ${skippedAssistantDecl} skipped (config.json-declared assistants)`);
  if (failCount > 0) {
    process.exit(1);
  }
  process.exit(0);
}

// Run main() ONLY when invoked directly (node scripts/ci-validate-agents.mjs),
// so unit tests can import the pure `classifyAgentDefinition` helper without
// triggering the filesystem walk / process.exit.
const isDirectRun = (() => {
  try {
    return (
      import.meta.url === new URL(`file://${process.argv[1]}`).href ||
      Boolean(process.argv[1]?.endsWith("ci-validate-agents.mjs"))
    );
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error("Unexpected error:", err);
    process.exit(1);
  });
}

/**
 * Standalone OAS definition (cinatra/oas.json) validator — no server imports, safe to use in tests.
 *
 * The compact OAS Flow format (agentspec_version 26.1.0) is authoritative;
 * legacy fields such as
 * componentType, formatVersion, executionMode, approvalPolicy (as authored),
 * inputSchema (as authored), outputSchema (as authored), prompt, taskSpec, and
 * compiledPlan are rejected.
 *
 * Used by agent_source_write and agent_source_validate MCP handlers.
 *
 * Returns array of human-readable error strings (empty = valid).
 *
 * Deterministic scan functions (literal secrets, untrusted URLs,
 * llm-bridge wiring) share a common `ReviewFinding` shape. The scans are
 * wired into `validateOasAgentJson` so existing callers
 * (agent_source_validate, agent_source_compile) inherit the rejections
 * automatically.
 */
import { z } from "zod";

import {
  OasCinatraLlmSchema,
  allowedModelIdsFor,
  declarationSatisfiesCapability,
  findActivatedLlmProviderDeclaration,
} from "./llm-provider-policy";
import type { LlmProvider } from "./llm-provider-policy";
import { validateOasFlowStructural } from "./oas-compiler";
import {
  checkOptionalSteps,
  scanOasForRuntimeInvariantFindings,
  scanOasForArtifactParityFindings,
  type OptionalStepToolReadings,
} from "./validate-oas-runtime-invariants";
import {
  flowStructureErrors,
  scanOasForLlmBridgeWiring,
  scanOasForUntrustedUrls,
} from "../../extensions/check/src/agent-flow-structure.mjs";

export { scanOasForLlmBridgeWiring, scanOasForUntrustedUrls };

// ---------------------------------------------------------------------------
// ReviewFinding shape shared by deterministic scans, MCP review handler, and
// tests. Exported so MCP layer + parity tests can import it.
// ---------------------------------------------------------------------------

export type ReviewFindingSeverity = "blocker" | "warning" | "suggestion";

/** The sources core itself writes. None starts with `agent-`, so a declared
 * reviewer lane can never carry one of them. */
type CoreFindingSource = "deterministic" | "rule-check";

export type ReviewFindingSource =
  | CoreFindingSource
  // A declared reviewer lane, stamped `agent-<lane>` by the host.
  | `agent-${string}`;

/**
 * The set of `ReviewFindingSource` values authorized to emit
 * `severity: "blocker"`. Per the all-agents review architecture, only
 * the `@cinatra-ai/lint-policy-agent` agent and the deterministic source may
 * hard-gate publish.
 * LLM helpers (`agent-planner`, `agent-security-reviewer`,
 * `agent-code-reviewer`) are advisory — they may emit `warning` or
 * `suggestion` severity but a `blocker` from those sources is rejected
 * or downgraded by `normalizeReviewFindings`.
 *
 * Both `"deterministic"` and `"rule-check"` are valid blocker sources.
 * The endpoint at `/api/oas-lint/scan-all` stamps every finding to
 * `source: "rule-check"`, so policy findings flow in under the agent
 * identity. The `"deterministic"` source remains valid because some callers
 * run the scanners inline for publish and compile hard-gates.
 */
export const BLOCKER_AUTHORIZED_SOURCES: ReadonlySet<ReviewFindingSource> = new Set<CoreFindingSource>([
  "rule-check",
  "deterministic",
]);

/**
 * Defense-in-depth normalization for a `ReviewFinding[]` returned by an
 * agent or aggregator. Downgrades `severity: "blocker"` to `"warning"`
 * when the source is NOT authorized to emit blockers. Used by:
 *   - The merge step of the reviewer-orchestrator parent agent
 *   - Any handler that aggregates findings from multiple sources
 *
 * The schema-enforcement rule: an LLM helper agent (code-reviewer,
 * security-reviewer, planner) may decide that something is "wrong" — but
 * it cannot single-handedly block a publish. Hard-gating authority is
 * reserved for the deterministic policy agent. This prevents LLM
 * hallucination from silently blocking publish on Cinatra-wide policy.
 */
export function normalizeReviewFindings(
  findings: ReviewFinding[],
): ReviewFinding[] {
  return findings.map((f) => {
    if (f.severity === "blocker" && !BLOCKER_AUTHORIZED_SOURCES.has(f.source)) {
      return { ...f, severity: "warning" as const };
    }
    return f;
  });
}

export interface ReviewFinding {
  code: string;
  severity: ReviewFindingSeverity;
  message: string;
  location?: string;
  source: ReviewFindingSource;
}

// Keys whose string values may carry literal credentials. Top-level fields
// like `description` / `name` are intentionally NOT scanned; negative fixtures
// in src/__tests__/scan-oas-literal-secrets.test.ts pin that behavior.
const SCANNABLE_KEYS = new Set<string>([
  "body",
  "data",
  "config",
  "headers",
  "params",
  "system_prompt",
  "prompt_template",
  "message",
  "system",
  "user",
]);

// Known credential prefixes — when seen at the start of any candidate token
// the value is flagged regardless of entropy.
const KNOWN_PREFIX_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "openai-sk", re: /^sk-[A-Za-z0-9_-]{16,}$/ },
  { name: "github-pat", re: /^(gho|ghp|gha|ghs|ghr)_[A-Za-z0-9]{20,}$/ },
  { name: "google-oauth", re: /^ya29\.[A-Za-z0-9_-]{20,}$/ },
  { name: "slack-token", re: /^(xoxb|xoxp|xoxa|xoxr|xoxs)-[A-Za-z0-9-]{16,}$/ },
  { name: "aws-access-key", re: /^(AKIA|ASIA)[A-Z0-9]{12,}$/ },
];

// JWT-shape detection: three base64url-ish segments separated by dots, where
// the first two segments begin with the `eyJ` header marker.
//
// Implemented as a linear single-pass scanner rather than a backtracking regex.
// The previous form `/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/`
// is polynomial (O(n^2)) on adversarial input such as `"eyJ".repeat(n)`: the
// unanchored regex retries the unbounded `+` segments at every offset. Because
// `detectCredentialPattern` runs over untrusted, author-submitted agent
// OAS/JSON string values (see scanOasForLiteralSecrets -> walkOasForScannableStrings),
// that quadratic blowup is a reachable ReDoS (js/polynomial-redos).
//
// This scanner is behaviorally identical to the old regex (verified against the
// original via a 500k-case fuzz, including the exact matched substring) but
// runs in O(n): it splits on "." once and checks consecutive segment triples.
const JWT_FULL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/; // anchored => linear
const JWT_LEADING_SEGMENT_RE = /^[A-Za-z0-9_-]+/; // leading base64url run

/**
 * Returns `[matchedToken]` when `value` contains a JWT-shaped substring
 * (`eyJ<b64url>.eyJ<b64url>.<b64url>`), else `null`. The single-element tuple
 * mirrors the `RegExpMatchArray` shape the caller relies on (`jwtMatch[0]`).
 */
function matchJwtShape(value: string): [string] | null {
  if (value.indexOf("eyJ") === -1) return null;
  const parts = value.split(".");
  for (let i = 0; i + 2 < parts.length; i++) {
    // First segment: take the leftmost `eyJ` header start, then require the
    // rest of that inter-dot segment to be base64url with >=1 char after `eyJ`.
    const headerIdx = parts[i].indexOf("eyJ");
    if (headerIdx === -1) continue;
    const seg0 = parts[i].slice(headerIdx);
    if (seg0.length < 4 || !JWT_FULL_SEGMENT_RE.test(seg0)) continue;
    // Second segment must also start `eyJ` and be entirely base64url.
    const seg1 = parts[i + 1];
    if (seg1.length < 4 || !seg1.startsWith("eyJ") || !JWT_FULL_SEGMENT_RE.test(seg1)) {
      continue;
    }
    // Third segment only needs a leading base64url run (regex stops at first
    // non-base64url char, matching the old `[A-Za-z0-9_-]+`).
    const tail = parts[i + 2].match(JWT_LEADING_SEGMENT_RE);
    if (tail === null) continue;
    return [`${seg0}.${seg1}.${tail[0]}`];
  }
  return null;
}

// Placeholder patterns that short-circuit a scanned value to "no finding". A
// ${TOKEN} or <API_KEY> does so only when it is the whole value (cinatra#8339).
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /^\s*\{\{[\s\S]*\}\}\s*$/, // {{var}}
  /^\$\{[A-Z0-9_]+\}$/, // ${TOKEN}
  /^\$[A-Z0-9_]+$/, // $TOKEN
  /^<[A-Z0-9_]+>$/, // <API_KEY>
  /^\s*\*+\s*$/, // ***
  /^\s*REDACTED\s*$/i,
];

// Substrings whose presence (case-insensitive) marks a token as a doc example
// and prevents flagging.
const PLACEHOLDER_SUBSTRINGS = ["example", "redacted", "placeholder"];

// Min length for an opaque entropy-based token candidate.
const ENTROPY_MIN_LENGTH = 24;

// Shannon entropy threshold (bits/char). Tunable per CONTEXT — keep just
// below the level of typical opaque credentials and above natural text.
const ENTROPY_THRESHOLD = 4.5;

// Token splitter — separates words, JSON punctuation, and brackets.
const TOKEN_SPLIT_RE = /[\s,;:|()\[\]<>{}"'`]+/;

function computeShannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const len = s.length;
  let h = 0;
  for (const c of counts.values()) {
    const p = c / len;
    h -= p * Math.log2(p);
  }
  return h;
}

// Whole-value placeholder check — matches only the explicit placeholder
// patterns (no EXAMPLE/REDACTED substring check). The substring check is
// applied at the token level after known-prefix matching so that genuine
// AWS example keys (e.g. AKIAIOSFODNN7EXAMPLE) are still flagged but
// `Bearer sk-EXAMPLE` is not.
function isPlaceholderValue(v: string): boolean {
  const trimmed = v.trim();
  for (const re of PLACEHOLDER_PATTERNS) {
    if (re.test(trimmed)) return true;
  }
  return false;
}

function isPlaceholderToken(token: string): boolean {
  for (const re of PLACEHOLDER_PATTERNS) {
    if (re.test(token)) return true;
  }
  const lower = token.toLowerCase();
  for (const sub of PLACEHOLDER_SUBSTRINGS) {
    if (lower.includes(sub)) return true;
  }
  return false;
}

// Inspect a single scanned string value and return the first detected
// credential pattern label, or null when the value looks safe.
/**
 * Exported for reuse by the package-sibling-file scanner.
 * Pure function: given any string, returns a credential-pattern label
 * ("openai-sk", "github-pat", "jwt", "high-entropy-token", etc.) or null.
 */
export function detectCredentialPattern(value: string): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (isPlaceholderValue(value)) return null;

  // JWT scan operates on the whole value (its body fragments are not always
  // word-split friendly).
  const jwtMatch = matchJwtShape(value);
  if (jwtMatch && !isPlaceholderToken(jwtMatch[0])) {
    return "jwt";
  }

  // Bearer-token handling: when the value starts with `Bearer `, extract the
  // suffix and re-evaluate against the same skip list / pattern set. A sample
  // excuses the suffix only when no other word stands beside it (cinatra#8339).
  const bearerMatch = /^\s*Bearer\s+(\S+)\s*$/i.exec(value);
  if (bearerMatch) {
    const inner = bearerMatch[1];
    if (!TOKEN_SPLIT_RE.test(inner) && isPlaceholderToken(inner)) return null;
    return detectCredentialPattern(inner);
  }

  // Tokenize, then score each candidate token independently.
  const tokens = value.split(TOKEN_SPLIT_RE).filter((t) => t.length > 0);
  for (const token of tokens) {
    // Known prefix match — flag immediately regardless of entropy. The
    // KNOWN_PREFIX_PATTERNS regexes already require sufficient length, so
    // short placeholder tokens like `sk-EXAMPLE` (10 chars) won't match.
    // Real AWS example keys like `AKIAIOSFODNN7EXAMPLE` (20 chars) DO match
    // — they are intentionally flagged as positive fixtures even though
    // they contain the substring "EXAMPLE", because the AKIA prefix +
    // length is high-signal enough on its own.
    for (const { name, re } of KNOWN_PREFIX_PATTERNS) {
      if (re.test(token)) return name;
    }

    if (isPlaceholderToken(token)) continue;

    // High-entropy opaque token.
    if (token.length >= ENTROPY_MIN_LENGTH) {
      const h = computeShannonEntropy(token);
      if (h >= ENTROPY_THRESHOLD) return "high-entropy-token";
    }
  }

  return null;
}

// The known patterns anywhere in a name, whatever stands around them. The first one
// begins like the end of plain words such as "task-", so behind a letter or digit it
// needs a long word with a digit (`holdsCredential`).
const PATTERNS_IN_NAME = KNOWN_PREFIX_PATTERNS.map(({ name, re }) => {
  const anywhere = re.source.slice(1, -1);
  return new RegExp(name === "openai-sk" ? `(?<![A-Za-z0-9])${anywhere}` : anywhere);
});

/** Whether a credential stands anywhere in this name. A word like "example" beside it
 *  excuses nothing. A name of more than 200 characters is not searched and counts as
 *  one, so a hostile package cannot make this slow. */
function holdsCredential(name: string): boolean {
  if (name.length > 200) return true;
  if (detectCredentialPattern(name) !== null || matchJwtShape(name) !== null) return true;
  if (PATTERNS_IN_NAME.some((re) => re.test(name))) return true;
  const [, ...behind] = name.split("sk-");
  if (behind.join("-").split(/[^A-Za-z0-9]+/).some((word) => word.length >= 16 && /[0-9]/.test(word))) return true;

  // Every run of neighbouring words, so that nothing beside a random one lowers the
  // measure. A run ends behind 60 characters; words stand at even places. Only a run
  // of so many different characters can reach the threshold.
  const kindsNeeded = 2 ** ENTROPY_THRESHOLD;
  const words = name.split(/([^A-Za-z0-9]+)/);
  for (let first = 0; first < words.length; first += 2) {
    let run = words[first];
    const kinds = new Set(run);
    for (let next = first + 1; ; next += 2) {
      if (run.length >= ENTROPY_MIN_LENGTH && kinds.size >= kindsNeeded && computeShannonEntropy(run) >= ENTROPY_THRESHOLD) return true;
      if (run.length > 60 || next >= words.length) break;
      const more = words[next] + words[next + 1];
      for (const sign of more) kinds.add(sign);
      run += more;
    }
  }
  return false;
}

/** A property or file name as the place of a finding shows it (cinatra#8339): one
 *  that holds a credential is masked as a whole. */
export function shownPlacePart(name: string): string {
  return holdsCredential(name) ? "[masked]" : name;
}

/** The path of a file as the place of a finding shows it, each part for itself. */
export function shownFilePlace(relPath: string): string {
  return relPath.split("/").map(shownPlacePart).join("/");
}

// Walk the OAS tree, invoking `visit` for every (key, string-value, path)
// pair where the parent key is in SCANNABLE_KEYS. Recurses into objects and
// arrays. Strings encountered outside a scannable key are skipped — but
// nested scannable keys inside an otherwise non-scannable subtree are still
// visited (e.g. {{CINATRA_BASE_URL}}/api/llm-bridge ApiNode under
// $referenced_components has its own `body` / `data` / `config`).
function walkOasForScannableStrings(
  node: unknown,
  path: string,
  visit: (value: string, path: string) => void,
  scanThisLevel: boolean,
): void {
  if (node === null || node === undefined) return;
  if (typeof node === "string") {
    if (scanThisLevel) visit(node, path);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) =>
      walkOasForScannableStrings(item, `${path}[${i}]`, visit, scanThisLevel),
    );
    return;
  }
  if (typeof node !== "object") return;

  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const childPath = path ? `${path}.${shownPlacePart(k)}` : shownPlacePart(k);
    const childScanThisLevel = scanThisLevel || SCANNABLE_KEYS.has(k);
    if (typeof v === "string") {
      // For a string child, scan iff the immediate key is scannable OR
      // we are already inside a scannable subtree.
      if (childScanThisLevel) visit(v, childPath);
    } else {
      walkOasForScannableStrings(v, childPath, visit, childScanThisLevel);
    }
  }
}

/**
 * Detect literal credentials baked into an OAS Flow document.
 *
 * Walks ONLY values under scannable keys (body, data, config, headers,
 * params, system_prompt, prompt_template, message, system, user). Skips
 * placeholders ({{var}}, ${VAR}, <KEY>, ***, REDACTED, anything containing
 * "EXAMPLE" / "redacted" / "placeholder"); ${VAR} and <KEY> only when they are
 * the whole value. Flags known credential prefixes, JWT-shape strings, and high-entropy opaque tokens (Shannon entropy ≥ 4.5
 * bits/char and length ≥ 24).
 */
export function scanOasForLiteralSecrets(parsed: Record<string, unknown>): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  walkOasForScannableStrings(
    parsed,
    "",
    (value, path) => {
      const pattern = detectCredentialPattern(value);
      if (pattern) {
        findings.push({
          code: "literal_credential_detected",
          severity: "blocker",
          message: `literal credential detected at ${path}: pattern=${pattern}`,
          location: path,
          source: "deterministic",
        });
      }
    },
    false,
  );
  return findings;
}

// ---------------------------------------------------------------------------
// metadata.cinatra.llm provider/model/capability scan
//
// Emits findings with stable codes — caller error-handling depends on them:
//   OAS-LLM-001  structural failure inside metadata.cinatra.llm (Zod-detected:
//                unknown provider, unknown capability, .strict() rejection,
//                type mismatch)
//   OAS-LLM-002  preferredModel not in the preferred provider's activated
//                `models.allowed` (skipped when that provider has no activated
//                declaration: its connector is not active)
//   OAS-LLM-003  preferredModel set without preferredProvider
//   (media input) capabilityRequired:"media_input" without a preferredProvider, or
//                with one whose activated declaration does not declare
//                media_input (no finding when that provider has no activated
//                declaration)
//
// Zod-level violations are normalized to OAS-LLM-001 via normalizeLlmZodIssue
// so callers never see raw Zod issue shapes.
// ---------------------------------------------------------------------------

function normalizeLlmZodIssue(issue: z.ZodIssue): ReviewFinding {
  const pathStr = issue.path.join(".");
  const location = pathStr ? `metadata.cinatra.llm.${pathStr}` : "metadata.cinatra.llm";

  let message: string;
  if (pathStr.endsWith("preferredProvider") && issue.code === "invalid_value") {
    message = `Unknown preferredProvider: ${issue.message}`;
  } else if (pathStr.endsWith("capabilityRequired") && issue.code === "invalid_value") {
    message = `Unknown capabilityRequired: ${issue.message}`;
  } else if (issue.code === "unrecognized_keys") {
    message = `Unknown field in metadata.cinatra.llm: ${issue.message}`;
  } else {
    message = `metadata.cinatra.llm structural error: ${issue.message}`;
  }

  return {
    code: "OAS-LLM-001",
    severity: "blocker",
    message,
    location,
    source: "deterministic",
  };
}

/**
 * Scan the optional `metadata.cinatra.llm` declaration for provider/model/
 * capability mismatches. Absence of the block is valid.
 *
 * Layering: a `safeParse` against `OasCinatraLlmSchema` catches structural
 * failures (unknown enum values, `.strict()` unknown keys) and normalizes
 * them to `OAS-LLM-001`. When parse succeeds, three cross-field rules emit
 * the remaining stable IDs (OAS-LLM-002 / 003 / 004).
 */
export function scanOasForLlmMetadata(parsed: Record<string, unknown>): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const metadata = parsed.metadata as Record<string, unknown> | undefined;
  const cinatra = metadata?.cinatra as Record<string, unknown> | undefined;
  if (!cinatra || cinatra.llm === undefined) return findings;

  const result = OasCinatraLlmSchema.safeParse(cinatra.llm);
  if (!result.success) {
    for (const issue of result.error.issues) {
      findings.push(normalizeLlmZodIssue(issue));
    }
    return findings;
  }

  const llm = result.data;
  if (!llm) return findings;

  const preferredProvider = llm.preferredProvider as LlmProvider | undefined;
  const preferredModel = llm.preferredModel;
  const capabilityRequired = llm.capabilityRequired;

  // OAS-LLM-003 — preferredModel without preferredProvider (cannot infer provider safely).
  if (preferredModel && !preferredProvider) {
    findings.push({
      code: "OAS-LLM-003",
      severity: "blocker",
      message: "metadata.cinatra.llm.preferredModel requires preferredProvider",
      location: "metadata.cinatra.llm.preferredModel",
      source: "deterministic",
    });
  }

  // OAS-LLM-002 — preferredModel not in the preferred provider's activated
  // `models.allowed` (cinatra#5115). A provider with NO activated declaration
  // (its connector is not active in this process) is not checked here: the
  // agent is accepted at validation and dispatch refuses it while the provider
  // stays unavailable.
  if (preferredModel && preferredProvider) {
    const allowed = allowedModelIdsFor(preferredProvider);
    if (allowed && !allowed.includes(preferredModel)) {
      findings.push({
        code: "OAS-LLM-002",
        severity: "blocker",
        message: `metadata.cinatra.llm.preferredModel "${preferredModel}" is not in the allowlist for provider "${preferredProvider}". Allowed: ${allowed.join(", ")}`,
        location: "metadata.cinatra.llm.preferredModel",
        source: "deterministic",
      });
    }
  }

  // The media input finding: capabilityRequired:"media_input" requires a preferredProvider
  // whose activated declaration declares media_input (cinatra#5115). A named
  // provider with NO activated declaration (its connector is not active) gets
  // no finding, as OAS-LLM-002 skips it. No named provider → finding.
  const mediaProviderDeclaration = preferredProvider
    ? findActivatedLlmProviderDeclaration(preferredProvider)
    : undefined;
  if (
    capabilityRequired === "media_input" &&
    (!preferredProvider ||
      (mediaProviderDeclaration !== undefined &&
        !declarationSatisfiesCapability(mediaProviderDeclaration, "media_input")))
  ) {
    findings.push({
      code: "OAS-LLM-004",
      severity: "blocker",
      message: `metadata.cinatra.llm.capabilityRequired "media_input" requires a preferredProvider whose LLM connector declares media_input (got ${JSON.stringify(preferredProvider)})`,
      location: "metadata.cinatra.llm.capabilityRequired",
      source: "deterministic",
    });
  }

  return findings;
}

/**
 * Surface StartNode inputs that lack a `metadata.cinatra.required` or
 * `metadata.cinatra.hidden` declaration.
 * The runtime will not prompt the user for these — the agent will
 * silently run with whatever the dispatcher passed.
 *
 * Warning-level finding for `agent_source_review`; does not block
 * `agent_source_validate` or `agent_source_compile`.
 *
 * Walks nested Flow `$referenced_components` too. Lane Flows inside a
 * `ParallelFlowNode` subflow declare their own StartNodes; those must satisfy
 * the same invariant. Findings emit the full
 * `$referenced_components.<parent>.<child>...` path so authors can locate
 * the offender even when it lives several Flow levels deep.
 */
export function scanOasForStartNodeInputsWithoutRequired(
  parsed: Record<string, unknown>,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const visit = (
    refs: Record<string, Record<string, unknown>>,
    locationPrefix: string,
  ) => {
    for (const [id, comp] of Object.entries(refs)) {
      const compPath = `${locationPrefix}.${id}`;
      if (comp.component_type === "StartNode") {
        const inputs = Array.isArray(comp.inputs)
          ? (comp.inputs as Array<Record<string, unknown>>)
          : [];
        if (inputs.length > 0) {
          const cinatraMeta =
            ((comp.metadata as Record<string, unknown> | undefined)?.cinatra as
              | Record<string, unknown>
              | undefined) ?? {};
          const required = new Set(
            (Array.isArray(cinatraMeta.required) ? (cinatraMeta.required as unknown[]) : [])
              .filter((v): v is string => typeof v === "string"),
          );
          const hidden = new Set(
            (Array.isArray(cinatraMeta.hidden) ? (cinatraMeta.hidden as unknown[]) : [])
              .filter((v): v is string => typeof v === "string"),
          );
          const orphaned: string[] = [];
          for (const input of inputs) {
            const title = typeof input.title === "string" ? input.title : null;
            if (!title) continue;
            if (required.has(title) || hidden.has(title)) continue;
            orphaned.push(title);
          }
          if (orphaned.length > 0) {
            findings.push({
              code: "start_node_inputs_without_required",
              severity: "warning",
              message:
                `StartNode "${id}" declares input(s) [${orphaned.map((s) => `"${s}"`).join(", ")}] that are neither in metadata.cinatra.required nor metadata.cinatra.hidden. ` +
                `The runtime will not prompt the user for these — the agent will silently run with whatever the dispatcher passed. ` +
                `Add the input names to metadata.cinatra.required for pre-run HITL field collection (default schema-field renderer handles strings, numbers, enums, URLs, emails), ` +
                `or to metadata.cinatra.hidden when the value is always provided programmatically.`,
              location: compPath,
              source: "deterministic",
            });
          }
        }
      }
      // Recurse into nested Flow $referenced_components for lane subflows.
      if (comp.component_type === "Flow") {
        const nested = comp.$referenced_components as
          | Record<string, Record<string, unknown>>
          | undefined;
        if (nested && typeof nested === "object") {
          visit(nested, `${compPath}.$referenced_components`);
        }
      }
    }
  };
  const topRefs =
    (parsed.$referenced_components as Record<string, Record<string, unknown>> | undefined) ?? {};
  visit(topRefs, "$referenced_components");
  return findings;
}

/**
 * Surface a REDUNDANT `metadata.cinatra.packageVersion` in an OAS that drifts
 * from sibling `package.json#version`.
 *
 * `metadata.cinatra.packageVersion` is no longer part of the agent OAS
 * contract: the canonical version is `package.json#version`, and
 * `ensureAgentPackageFromGitFile` now resolves the version SOLELY from the
 * sibling `package.json` (it no longer reads the OAS copy). So a present-but-
 * mismatched OAS value can no longer cause a silent stale import — it is purely
 * misleading provenance/display metadata left over from the legacy convention.
 *
 * This scanner is therefore a SUGGESTION (non-blocking): when the field is
 * present and disagrees with `package.json#version`, it nudges the author to
 * drop the redundant OAS copy (or re-sync it). Either-side absent is fine — the
 * canonical source is `package.json` and authoring the field at all is optional
 * (and discouraged).
 *
 * Pure / parsed-input only — caller owns file IO so this is reusable from
 * MCP handlers, hermetic tests, and future upload flows.
 */
export function scanOasForPackageVersionSync(
  oasParsed: Record<string, unknown>,
  packageJsonParsed: Record<string, unknown>,
): ReviewFinding[] {
  const cinatra = (oasParsed.metadata as Record<string, unknown> | undefined)?.cinatra as
    | Record<string, unknown>
    | undefined;
  const oasVersion = cinatra?.packageVersion;
  const pkgVersion = packageJsonParsed.version;
  if (typeof oasVersion !== "string" || oasVersion.length === 0) return [];
  if (typeof pkgVersion !== "string" || pkgVersion.length === 0) return [];
  if (oasVersion === pkgVersion) return [];
  return [
    {
      code: "package_version_oas_pkg_drift",
      severity: "suggestion",
      message:
        `metadata.cinatra.packageVersion "${oasVersion}" disagrees with sibling package.json#version "${pkgVersion}". ` +
        `This OAS field is redundant — the canonical version is package.json#version and the loader no longer reads the OAS copy. Drop metadata.cinatra.packageVersion from the OAS (preferred) or re-sync it to avoid misleading provenance.`,
      location: "metadata.cinatra.packageVersion",
      source: "deterministic",
    },
  ];
}

/**
 * Surface agents missing an explicit `license` field in package.json.
 *
 * `ensureAgentPackageFromGitFile` synthesizes a package.json into the import
 * zip; that zip's package.json#license feeds detectSpdxLicense at
 * import-agent-core.ts:135. Without an explicit `license` at source, agents
 * fail license-detection on every re-import.
 *
 * This scanner makes the invariant explicit so license intent is sourced at
 * author/review time instead of being inferred during import.
 *
 * Scoped to package.json only — not OAS — because license is npm-package
 * metadata, not OAS metadata.
 */
export function scanAgentForRequiredLicense(
  packageJsonParsed: Record<string, unknown>,
): ReviewFinding[] {
  const entry = packageJsonParsed.license;
  // The old object form names its license in `type` (cinatra#6986).
  const license = entry !== null && typeof entry === "object" ? (entry as { type?: unknown }).type : entry;
  if (typeof license === "string" && license.length > 0) return [];
  return [
    {
      code: "agent_package_missing_license",
      severity: "blocker",
      message:
        `Agent package.json is missing an explicit "license" field. ` +
        `Add e.g. "license": "Apache-2.0" so the startup loader (ensureAgentPackageFromGitFile) ` +
        `can propagate it to the import zip and detectSpdxLicense can validate.`,
      location: "package.json#license",
      source: "deterministic",
    },
  ];
}

function formatFindingAsError(f: ReviewFinding): string {
  const loc = f.location ?? "<root>";
  return `${f.code} at ${loc}: ${f.message}`;
}

/**
 * `toolReadings`: what the optional-step rules read about tools (cinatra#6415);
 * callers pass `await readOptionalStepToolReadingsFor(parsed)`. Without it, a
 * step declared optional that holds any call is refused.
 */
export function validateOasAgentJson(
  parsed: Record<string, unknown>,
  options: { toolReadings?: OptionalStepToolReadings } = {},
): string[] {
  const errors: string[] = [];
  errors.push(...validateOasFlowStructural(parsed));
  // cinatra#6415: the compile's refusals of an optional-step declaration.
  const optionalSteps = checkOptionalSteps(parsed, options.toolReadings);
  if (!optionalSteps.ok) errors.push(optionalSteps.error);

  // Old fields, AgentNode fields, references, double nodes, one StartNode and
  // one EndNode: read from the document alone (cinatra#7021).
  for (const error of flowStructureErrors(parsed)) errors.push(error);

  // Wire deterministic scans so existing callers (agent_source_validate,
  // agent_source_compile) inherit the rejections.
  for (const f of scanOasForLiteralSecrets(parsed)) {
    errors.push(formatFindingAsError(f));
  }
  for (const f of scanOasForUntrustedUrls(parsed)) {
    errors.push(formatFindingAsError(f));
  }
  for (const f of scanOasForLlmBridgeWiring(parsed)) {
    errors.push(formatFindingAsError(f));
  }
  // Provider/model/capability declaration scan.
  for (const f of scanOasForLlmMetadata(parsed)) {
    errors.push(formatFindingAsError(f));
  }

  // pyagentspec runtime-invariant scans (placeholder/inputs parity,
  // JS-ternary detection, FloatProperty integer default, agent_run_id
  // propagation, EndNode output sources). All findings are severity:"blocker"
  // because they describe mount failures, not stylistic concerns.
  for (const f of scanOasForRuntimeInvariantFindings(parsed)) {
    errors.push(formatFindingAsError(f));
  }

  return errors;
}

// ---------------------------------------------------------------------------
// The fixed rule check (cinatra#6323): ONE function for the host's lint scan
// tool (`/api/oas-lint/scan-all`, the tool the lint policy agent's scan step
// calls) and for the agent creation review, which runs that step in-process.
// ---------------------------------------------------------------------------

/** The rule families the fixed rule check runs, in the order it runs them. */
export const LINT_POLICY_RULES_RUN = [
  "literal_secrets_in_oas",
  "untrusted_external_url",
  "agent_id_missing_on_llm_bridge",
  "llm_metadata_drift",
  "start_node_inputs_without_required",
  // OAS-RUNTIME-001 … (blockers): the mount invariants the publish gate checks.
  "oas_runtime_invariants",
  "package_version_drift",
  "required_license_missing",
  // cinatra#924 — advisory artifact-parity family (OAS-RUNTIME-009..012).
  // WARNING-only; never hard-gates a publish (the scanner emits no blockers).
  "artifact_produces_materialization",
] as const;

/** The `cinatra` block of a sibling package.json, or null. */
function packageCinatraBlock(
  packageJson: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const cinatra = packageJson?.cinatra;
  return cinatra && typeof cinatra === "object" ? (cinatra as Record<string, unknown>) : null;
}

/**
 * Tolerant read of `cinatra.produces` extension ids from a sibling package.json
 * (mirrors `readAgentProducesFromPackageManifest`). Absent/malformed ⇒ null (the
 * produces-coverage check is then skipped; the other parity checks still run).
 */
function readProducesExtensions(packageJson: Record<string, unknown> | null): string[] | null {
  const produces = packageCinatraBlock(packageJson)?.produces;
  if (!Array.isArray(produces)) return null;
  return produces
    .map((r) =>
      r && typeof r === "object" &&
      typeof (r as { extension?: unknown }).extension === "string"
        ? (r as { extension: string }).extension
        : null,
    )
    .filter((e): e is string => typeof e === "string" && e.length > 0);
}

/**
 * The OWNER of each declared object type id, read from the sibling package.json's
 * own `cinatra.produces` entries (cinatra#3597): each entry pairs the providing
 * `extension` with the `objectTypeId` it provides, so a type whose id namespace
 * is not its package name is measured against the package that really owns it.
 * A type the manifest does not pair stays unknown, and the scan then reads the
 * id as it always has.
 */
function readDeclaredTypeOwners(packageJson: Record<string, unknown> | null): Map<string, string> {
  const owners = new Map<string, string>();
  const produces = packageCinatraBlock(packageJson)?.produces;
  if (!Array.isArray(produces)) return owners;
  for (const entry of produces) {
    if (!entry || typeof entry !== "object") continue;
    const extension = (entry as { extension?: unknown }).extension;
    const objectTypeId = (entry as { objectTypeId?: unknown }).objectTypeId;
    if (typeof extension !== "string" || extension.length === 0) continue;
    if (typeof objectTypeId !== "string" || objectTypeId.length === 0) continue;
    owners.set(objectTypeId, extension);
  }
  return owners;
}

/**
 * Run the fixed rule check over an OAS Flow body and its optional sibling
 * package.json: the policy scanners, the runtime invariants (blockers), the
 * package scanners when a package.json is given, and the advisory
 * artifact-parity scanner (warnings only). Pure; the caller stamps the source.
 */
export function runLintPolicyScan(
  oas: Record<string, unknown>,
  packageJson: Record<string, unknown> | null,
): ReviewFinding[] {
  const findings: ReviewFinding[] = [
    ...scanOasForLiteralSecrets(oas),
    ...scanOasForUntrustedUrls(oas),
    ...scanOasForLlmBridgeWiring(oas),
    ...scanOasForLlmMetadata(oas),
    ...scanOasForStartNodeInputsWithoutRequired(oas),
    ...scanOasForRuntimeInvariantFindings(oas),
  ];
  if (packageJson) {
    findings.push(...scanOasForPackageVersionSync(oas, packageJson));
    findings.push(...scanAgentForRequiredLicense(packageJson));
  }
  const declaredTypeOwners = readDeclaredTypeOwners(packageJson);
  findings.push(
    ...scanOasForArtifactParityFindings(oas, {
      produces: readProducesExtensions(packageJson),
      resolveTypeOwner: (typeId) => declaredTypeOwners.get(typeId) ?? null,
    }),
  );
  return findings;
}

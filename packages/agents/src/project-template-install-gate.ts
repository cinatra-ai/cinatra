// PROJECT-TEMPLATE install gate (cinatra#1032 deliverable 3) — the host-side
// AUTHORITATIVE enforcement of the typed project-template contract at install.
//
// An agent package that ships `cinatra/project-template.json` (a "specific
// project agent") must satisfy the merged contract
// (@cinatra-ai/sdk-extensions/project-template-contract) BEFORE anything
// mutates:
//   1. the file parses as JSON,
//   2. `validateProjectTemplate` passes (collect-ALL structural violations),
//   3. every template worker ref EXACT-MATCHES a manifest
//      `cinatra.dependencies` edge by packageName AND versionConstraint
//      (`checkTemplateWorkerRefsAgainstDependencies` — the "one truth source"
//      rule: a template can never name an executable dependency the manifest
//      does not declare).
//
// The gate runs inside install-from-package's INERT window (after the manifest
// + dependency-edge parses, before the disk materialize and any DB write), so
// a refusal mutates nothing. A violation throws the STRUCTURED
// ProjectTemplateContractViolationError (the AgentPackageContractViolationError
// pattern: stable code, statusCode 422, per-violation paths) — never a raw
// parse error.
//
// A package with NO `cinatra/project-template.json` is not a project-template
// package: the gate no-ops (`present: false`).
//
// The author-facing PRE-PUBLISH mirror of these rules lives in the cinatra-cli
// extension-kind-gate (self-contained by design); THIS module is the enforcer
// of record on the install pipeline.
//
// The rules themselves are host logic (cinatra#5373): the structural validation
// (`validateProjectTemplate`) and the worker-ref exact-match rule
// (`checkTemplateWorkerRefsAgainstDependencies`), which the extension check
// holds (cinatra#7704), and the worker allowlist (`templateWorkerAllowlist`),
// which stands here. They are generic over any project agent's template; the SDK
// keeps only the template TYPES they read.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionDependency } from "@cinatra-ai/sdk-extensions/dependencies";
import type {
  ProjectTemplate,
  ProjectTemplateValidation,
  ProjectTemplateViolation,
  WorkerAgentRef,
} from "@cinatra-ai/sdk-extensions/project-template-contract";

import {
  checkTemplateWorkerRefsAgainstDependencies as sharedCheckWorkerRefs,
  validateProjectTemplate as sharedValidateProjectTemplate,
} from "../../extensions/check/src/project-template.mjs";

/** The in-package path of a typed project template (beside `cinatra/oas.json`). */
export const PROJECT_TEMPLATE_PACKAGE_PATH = "cinatra/project-template.json";

export const PROJECT_TEMPLATE_CONTRACT_VIOLATION_CODE =
  "PROJECT_TEMPLATE_CONTRACT_VIOLATION" as const;

/**
 * Structured install refusal for a project-template contract violation.
 * `code` is a STABLE literal (the AGENT_PACKAGE_CONTRACT_VIOLATION convention)
 * so batch-saga/MCP surfaces can key on it structurally without importing this
 * module; `statusCode` 422 marks invalid PACKAGE CONTENT, not a server fault.
 */
export class ProjectTemplateContractViolationError extends Error {
  readonly code = PROJECT_TEMPLATE_CONTRACT_VIOLATION_CODE;
  readonly statusCode: number;
  readonly packageName: string;
  readonly violations: readonly ProjectTemplateViolation[];

  constructor(opts: {
    packageName: string;
    violations: readonly ProjectTemplateViolation[];
    statusCode?: number;
  }) {
    super(
      `Agent package "${opts.packageName}" ships a cinatra/project-template.json that ` +
        `violates the project-template contract: ` +
        opts.violations.map((v) => `[${v.code}] ${v.path || "(root)"}: ${v.message}`).join("; ") +
        `. Fix the template (or its cinatra.dependencies edges) and republish.`,
    );
    this.name = "ProjectTemplateContractViolationError";
    this.statusCode = opts.statusCode ?? 422;
    this.packageName = opts.packageName;
    this.violations = opts.violations;
  }
}

export type ProjectTemplateInstallGateResult =
  | { present: false }
  | { present: true; template: ProjectTemplate };

/**
 * Enforce the project-template contract for an extracted agent package. See
 * the module header. Returns the validated template when one ships (so the
 * caller never re-parses); throws ProjectTemplateContractViolationError on any
 * violation; `{ present: false }` when the package ships no template.
 */
export async function enforceProjectTemplateInstallContract(input: {
  extractedTempDir: string;
  packageName: string;
  dependencyEdges: ExtensionDependency[];
}): Promise<ProjectTemplateInstallGateResult> {
  let raw: string;
  try {
    raw = await readFile(join(input.extractedTempDir, PROJECT_TEMPLATE_PACKAGE_PATH), "utf8");
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "ENOENT") {
      return { present: false };
    }
    // Present but unreadable is an integrity problem, not "no template".
    throw new ProjectTemplateContractViolationError({
      packageName: input.packageName,
      violations: [
        {
          code: "template_unreadable",
          path: "",
          message: `${PROJECT_TEMPLATE_PACKAGE_PATH} exists but could not be read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      ],
    });
  }

  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch (err) {
    throw new ProjectTemplateContractViolationError({
      packageName: input.packageName,
      violations: [
        {
          code: "template_unparsable",
          path: "",
          message: `${PROJECT_TEMPLATE_PACKAGE_PATH} is not valid JSON: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      ],
    });
  }

  const validation = validateProjectTemplate(candidate);
  if (!validation.valid) {
    throw new ProjectTemplateContractViolationError({
      packageName: input.packageName,
      violations: validation.violations,
    });
  }

  const workerRefViolations = checkTemplateWorkerRefsAgainstDependencies(
    validation.template,
    input.dependencyEdges,
  );
  if (workerRefViolations.length > 0) {
    throw new ProjectTemplateContractViolationError({
      packageName: input.packageName,
      violations: workerRefViolations,
    });
  }

  return { present: true, template: validation.template };
}

// ===========================================================================
// Project-template rules (cinatra#5373). PURE, no I/O. The SDK holds only the
// types; the install gate above, instantiation and the dispatch primitive
// import these from here. The rules themselves stand in the extension check
// (project-template.mjs), which says at a submission what this gate refuses
// (cinatra#7704).
// ===========================================================================

/** Validate a candidate value as a `ProjectTemplate`: pure, total, every violation collected in a fixed order. */
export const validateProjectTemplate = sharedValidateProjectTemplate as (input: unknown) => ProjectTemplateValidation;

/**
 * Every template worker ref MUST exact-match a manifest `cinatra.dependencies` edge by BOTH
 * `packageName` AND `versionConstraint` (empty = passes). `enforceProjectTemplateInstallContract`
 * calls this to REJECT at install; instantiation and the dispatch primitive re-check it.
 */
export const checkTemplateWorkerRefsAgainstDependencies = sharedCheckWorkerRefs as (
  template: ProjectTemplate,
  dependencies: ExtensionDependency[],
) => ProjectTemplateViolation[];

/** The template's worker ALLOWLIST — the distinct `{ role, packageName,
 *  versionConstraint }` bindings any task may dispatch. The dispatch primitive
 *  validates a proposed dispatch target against this set
 *  deterministically BEFORE it ever reaches `createAgentRun`. PURE; deduped by
 *  role (validation guarantees role -> package is a function). */
export function templateWorkerAllowlist(template: ProjectTemplate): WorkerAgentRef[] {
  const byRole = new Map<string, WorkerAgentRef>();
  for (const task of template.tasks) {
    if (task.worker && !byRole.has(task.worker.role)) byRole.set(task.worker.role, task.worker);
  }
  return [...byRole.values()].sort((a, b) => a.role.localeCompare(b.role));
}

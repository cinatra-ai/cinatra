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
// The rules themselves are host logic and live here too (cinatra#5373): the
// structural validation (`validateProjectTemplate`), the worker-ref exact-match
// rule (`checkTemplateWorkerRefsAgainstDependencies`) and the worker allowlist
// (`templateWorkerAllowlist`). They are generic over any project agent's
// template; the SDK keeps only the template TYPES they read.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionDependency, VersionConstraint } from "@cinatra-ai/sdk-extensions/dependencies";
import {
  PROJECT_TEMPLATE_FORMAT_VERSION,
  PROJECT_TEMPLATE_ID_PATTERN,
  type ProjectTemplate,
  type ProjectTemplateTask,
  type ProjectTemplateValidation,
  type ProjectTemplateViolation,
  type TaskSchedule,
  type WorkerAgentRef,
} from "@cinatra-ai/sdk-extensions/project-template-contract";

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
// import these from here.
// ===========================================================================

// ---------------------------------------------------------------------------
// Validation (structural — collect ALL violations, deterministic order)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidStableId(v: unknown): v is string {
  return typeof v === "string" && PROJECT_TEMPLATE_ID_PATTERN.test(v);
}

/** True iff two `VersionConstraint`s are structurally equal (the exact-match
 *  operand). Pure; discriminates on `kind` then the single value field. */
export function versionConstraintsEqual(a: VersionConstraint, b: VersionConstraint): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "semver-range":
      return a.range === (b as { range: string }).range;
    case "exact":
      return a.version === (b as { version: string }).version;
    case "git-ref":
      return a.ref === (b as { ref: string }).ref;
    default:
      return false;
  }
}

/**
 * Validate a candidate value as a `ProjectTemplate`. PURE, total (never throws),
 * and COLLECTS every violation (so the gate can report all at once) in a
 * deterministic order. Checks: format tag; template/anchor ids; non-empty tasks;
 * unique + pattern-valid task ids; dependency edges reference existing tasks with
 * no self-edge; the dependency graph is ACYCLIC; integer schedule offsets with
 * due >= start; worker-ref shape + role→package consistency; unique approval and
 * acceptance ids. The worker-ref-vs-manifest "one truth source" rule is a
 * SEPARATE check (`checkTemplateWorkerRefsAgainstDependencies`) because it needs
 * the manifest as a second operand.
 */
export function validateProjectTemplate(input: unknown): ProjectTemplateValidation {
  const violations: ProjectTemplateViolation[] = [];
  const push = (code: string, path: string, message: string) =>
    violations.push({ code, path, message });

  if (!isPlainObject(input)) {
    return { valid: false, violations: [{ code: "not_object", path: "", message: "template must be an object" }] };
  }

  if (input.formatVersion !== PROJECT_TEMPLATE_FORMAT_VERSION) {
    push(
      "bad_format_version",
      "formatVersion",
      `formatVersion must be "${PROJECT_TEMPLATE_FORMAT_VERSION}"`,
    );
  }
  if (!isValidStableId(input.id)) push("bad_template_id", "id", "id must be a stable token");
  if (typeof input.name !== "string" || input.name.trim() === "") {
    push("bad_template_name", "name", "name must be a non-empty string");
  }
  if (!isPlainObject(input.anchor) || !isValidStableId(input.anchor.id)) {
    push("bad_anchor", "anchor.id", "anchor.id must be a stable token");
  }

  const tasks = input.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    push("no_tasks", "tasks", "tasks must be a non-empty array");
    return { valid: false, violations };
  }

  // Pass 1: ids (needed for edge + role checks).
  const taskIds = new Set<string>();
  const roleToBinding = new Map<string, { packageName: string; versionConstraint: VersionConstraint }>();
  tasks.forEach((task, i) => {
    if (!isPlainObject(task)) {
      push("bad_task", `tasks[${i}]`, "task must be an object");
      return;
    }
    if (!isValidStableId(task.id)) {
      push("bad_task_id", `tasks[${i}].id`, "task id must be a stable token (no path separator)");
    } else if (taskIds.has(task.id)) {
      push("duplicate_task_id", `tasks[${i}].id`, `duplicate task id "${task.id}"`);
    } else {
      taskIds.add(task.id);
    }
    if (typeof task.title !== "string" || task.title.trim() === "") {
      push("bad_task_title", `tasks[${i}].title`, "task title must be a non-empty string");
    }
  });

  // Pass 2: edges, schedule, worker, approval, acceptance.
  tasks.forEach((task, i) => {
    if (!isPlainObject(task)) return;
    const at = `tasks[${i}]`;

    if (task.dependsOn !== undefined) {
      if (!Array.isArray(task.dependsOn)) {
        push("bad_depends_on", `${at}.dependsOn`, "dependsOn must be an array of task ids");
      } else {
        const seen = new Set<string>();
        task.dependsOn.forEach((dep, j) => {
          if (typeof dep !== "string" || !taskIds.has(dep)) {
            push("unknown_dependency", `${at}.dependsOn[${j}]`, `dependsOn "${String(dep)}" is not a task id`);
          } else if (dep === task.id) {
            push("self_dependency", `${at}.dependsOn[${j}]`, "a task cannot depend on itself");
          } else if (seen.has(dep)) {
            push("duplicate_dependency", `${at}.dependsOn[${j}]`, `duplicate dependency "${dep}"`);
          } else {
            seen.add(dep);
          }
        });
      }
    }

    if (task.schedule !== undefined && task.schedule !== null) {
      if (!isPlainObject(task.schedule)) {
        push("bad_schedule", `${at}.schedule`, "schedule must be an object");
      } else {
        const { startOffsetDays: s, dueOffsetDays: d } = task.schedule as TaskSchedule;
        if (s !== undefined && s !== null && !Number.isInteger(s)) {
          push("bad_offset", `${at}.schedule.startOffsetDays`, "startOffsetDays must be an integer");
        }
        if (d !== undefined && d !== null && !Number.isInteger(d)) {
          push("bad_offset", `${at}.schedule.dueOffsetDays`, "dueOffsetDays must be an integer");
        }
        // Compare due<start whenever BOTH are finite numbers — independent of the
        // integer check above — so a malformed offset (e.g. 1.5) does NOT suppress
        // an also-present ordering violation (the module's collect-ALL contract).
        if (
          typeof s === "number" && Number.isFinite(s) &&
          typeof d === "number" && Number.isFinite(d) &&
          d < s
        ) {
          push("due_before_start", `${at}.schedule.dueOffsetDays`, "dueOffsetDays must be >= startOffsetDays");
        }
      }
    }

    if (task.worker !== undefined && task.worker !== null) {
      const w = task.worker as Partial<WorkerAgentRef>;
      const wAt = `${at}.worker`;
      const roleOk = isValidStableId(w.role);
      if (!roleOk) push("bad_worker_role", `${wAt}.role`, "worker.role must be a stable token");
      if (typeof w.packageName !== "string" || w.packageName.trim() === "") {
        push("bad_worker_package", `${wAt}.packageName`, "worker.packageName must be a non-empty string");
      }
      if (!isValidVersionConstraint(w.versionConstraint)) {
        push("bad_worker_version", `${wAt}.versionConstraint`, "worker.versionConstraint is malformed");
      }
      // role -> package binding must be a function (no ambiguous dispatch target).
      if (roleOk && typeof w.packageName === "string" && isValidVersionConstraint(w.versionConstraint)) {
        const prev = roleToBinding.get(w.role as string);
        const binding = { packageName: w.packageName, versionConstraint: w.versionConstraint };
        if (!prev) {
          roleToBinding.set(w.role as string, binding);
        } else if (
          prev.packageName !== binding.packageName ||
          !versionConstraintsEqual(prev.versionConstraint, binding.versionConstraint)
        ) {
          push(
            "inconsistent_worker_role",
            `${wAt}.role`,
            `role "${w.role}" is bound to more than one package/version`,
          );
        }
      }
    }

    if (task.approval !== undefined && task.approval !== null) {
      if (!isPlainObject(task.approval) || !isValidStableId(task.approval.id)) {
        push("bad_approval", `${at}.approval.id`, "approval.id must be a stable token");
      }
    }

    if (task.acceptance !== undefined) {
      if (!Array.isArray(task.acceptance)) {
        push("bad_acceptance", `${at}.acceptance`, "acceptance must be an array");
      } else {
        const seen = new Set<string>();
        task.acceptance.forEach((c, j) => {
          const cAt = `${at}.acceptance[${j}]`;
          if (!isPlainObject(c) || !isValidStableId(c.id)) {
            push("bad_acceptance_id", `${cAt}.id`, "acceptance.id must be a stable token");
          } else if (seen.has(c.id)) {
            push("duplicate_acceptance_id", `${cAt}.id`, `duplicate acceptance id "${c.id}"`);
          } else {
            seen.add(c.id);
          }
          if (isPlainObject(c) && (typeof c.description !== "string" || c.description.trim() === "")) {
            push("bad_acceptance_desc", `${cAt}.description`, "acceptance.description must be non-empty");
          }
        });
      }
    }
  });

  // Pass 3: acyclic dependency graph (only over well-formed edges).
  const cycle = findDependencyCycle(tasks as ProjectTemplateTask[], taskIds);
  if (cycle) {
    push("cyclic_dependencies", "tasks", `dependency cycle: ${cycle.join(" -> ")}`);
  }

  if (violations.length > 0) return { valid: false, violations };
  return { valid: true, template: input as unknown as ProjectTemplate };
}

function isValidVersionConstraint(v: unknown): v is VersionConstraint {
  if (!isPlainObject(v)) return false;
  if (v.kind === "semver-range") return typeof v.range === "string";
  if (v.kind === "exact") return typeof v.version === "string";
  if (v.kind === "git-ref") return typeof v.ref === "string";
  return false;
}

/** DFS cycle detection over the task dependency edges. Returns one offending
 *  cycle (task-id path) or null. Only follows edges to known task ids so a
 *  malformed edge (already flagged) never masks or fabricates a cycle. */
function findDependencyCycle(tasks: ProjectTemplateTask[], knownIds: Set<string>): string[] | null {
  const edges = new Map<string, string[]>();
  for (const t of tasks) {
    if (!t || typeof t.id !== "string") continue;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => typeof d === "string" && knownIds.has(d) && d !== t.id) : [];
    edges.set(t.id, deps);
  }
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    color.set(id, GRAY);
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      const c = color.get(next) ?? WHITE;
      if (c === GRAY) return [...stack.slice(stack.indexOf(next)), next];
      if (c === WHITE) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, BLACK);
    return null;
  };
  for (const id of edges.keys()) {
    if ((color.get(id) ?? WHITE) === WHITE) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Worker-ref "one truth source" rule + allowlist
// ---------------------------------------------------------------------------

/**
 * The exact-match rule (EPIC #1030 / #1032): every template worker ref MUST
 * exact-match a manifest `cinatra.dependencies` edge by BOTH `packageName` AND
 * `versionConstraint`. This dissolves the two-truths problem (template worker
 * ref vs manifest dependency edge) — the manifest edge is authoritative and the
 * template references it identically, so a template can never name an executable
 * dependency the manifest does not declare. PURE; returns structured violations
 * (empty = passes). `enforceProjectTemplateInstallContract` calls this to
 * REJECT at install; instantiation and the dispatch primitive re-check it.
 */
export function checkTemplateWorkerRefsAgainstDependencies(
  template: ProjectTemplate,
  dependencies: ExtensionDependency[],
): ProjectTemplateViolation[] {
  const violations: ProjectTemplateViolation[] = [];
  const byPackage = new Map<string, ExtensionDependency>();
  for (const dep of dependencies) byPackage.set(dep.packageName, dep);

  template.tasks.forEach((task, i) => {
    const w = task.worker;
    if (!w) return;
    const at = `tasks[${i}].worker`;
    const edge = byPackage.get(w.packageName);
    if (!edge) {
      violations.push({
        code: "worker_not_in_dependencies",
        path: `${at}.packageName`,
        message: `worker "${w.packageName}" is not declared in cinatra.dependencies`,
      });
      return;
    }
    if (!versionConstraintsEqual(w.versionConstraint, edge.versionConstraint)) {
      violations.push({
        code: "worker_version_mismatch",
        path: `${at}.versionConstraint`,
        message: `worker "${w.packageName}" version does not exact-match its cinatra.dependencies edge`,
      });
    }
  });
  return violations;
}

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

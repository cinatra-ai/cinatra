// The rules of the project template that an agent package can ship (cinatra#1032, cinatra#5373).
// The installation refuses a package with them (packages/agents/src/project-template-install-gate.ts
// imports them from here), and the check says the same at a submission (cinatra#7704). Pure: no
// file is read and nothing is written. The types stand in the SDK (project-template-contract.ts);
// the two constants are the same as there, which a test holds.

export const PROJECT_TEMPLATE_FORMAT_VERSION = "cinatra.ai/project-template@1";
export const PROJECT_TEMPLATE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isValidStableId = (v) => typeof v === "string" && PROJECT_TEMPLATE_ID_PATTERN.test(v);

/** The field of a version constraint that holds its one value, by its kind. */
const CONSTRAINT_VALUE = Object.freeze({ "semver-range": "range", exact: "version", "git-ref": "ref" });
const isValidVersionConstraint = (v) => isPlainObject(v) && Object.hasOwn(CONSTRAINT_VALUE, v.kind) && typeof v[CONSTRAINT_VALUE[v.kind]] === "string";

/** True iff two version constraints are structurally equal: the same kind and the same value. */
export function versionConstraintsEqual(a, b) {
  if (a.kind !== b.kind || !Object.hasOwn(CONSTRAINT_VALUE, a.kind)) return false;
  return a[CONSTRAINT_VALUE[a.kind]] === b[CONSTRAINT_VALUE[a.kind]];
}

/**
 * Validate a value as a project template. It never throws and collects every violation, in a fixed
 * order: format tag; template and anchor ids; tasks; unique task ids; dependency edges to existing
 * tasks, none to itself; no cycle; whole schedule offsets with due at or after start; the form of a
 * worker and one package for each role; unique approval and acceptance ids. That a worker is one of
 * the dependencies of the manifest is a rule of its own, `checkTemplateWorkerRefsAgainstDependencies`.
 */
export function validateProjectTemplate(input) {
  const violations = [];
  const push = (code, path, message) => violations.push({ code, path, message });

  if (!isPlainObject(input)) {
    return { valid: false, violations: [{ code: "not_object", path: "", message: "template must be an object" }] };
  }

  if (input.formatVersion !== PROJECT_TEMPLATE_FORMAT_VERSION) {
    push("bad_format_version", "formatVersion", `formatVersion must be "${PROJECT_TEMPLATE_FORMAT_VERSION}"`);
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
  const taskIds = new Set();
  const roleToBinding = new Map();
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
        const seen = new Set();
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
        const { startOffsetDays: s, dueOffsetDays: d } = task.schedule;
        if (s !== undefined && s !== null && !Number.isInteger(s)) {
          push("bad_offset", `${at}.schedule.startOffsetDays`, "startOffsetDays must be an integer");
        }
        if (d !== undefined && d !== null && !Number.isInteger(d)) {
          push("bad_offset", `${at}.schedule.dueOffsetDays`, "dueOffsetDays must be an integer");
        }
        // Compare due<start whenever BOTH are finite numbers, independent of the integer check
        // above, so a malformed offset (e.g. 1.5) does not hide an order violation.
        if (typeof s === "number" && Number.isFinite(s) && typeof d === "number" && Number.isFinite(d) && d < s) {
          push("due_before_start", `${at}.schedule.dueOffsetDays`, "dueOffsetDays must be >= startOffsetDays");
        }
      }
    }

    if (task.worker !== undefined && task.worker !== null) {
      const w = task.worker;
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
        const prev = roleToBinding.get(w.role);
        const binding = { packageName: w.packageName, versionConstraint: w.versionConstraint };
        if (!prev) {
          roleToBinding.set(w.role, binding);
        } else if (prev.packageName !== binding.packageName || !versionConstraintsEqual(prev.versionConstraint, binding.versionConstraint)) {
          push("inconsistent_worker_role", `${wAt}.role`, `role "${w.role}" is bound to more than one package/version`);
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
        const seen = new Set();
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
  const cycle = findDependencyCycle(tasks, taskIds);
  if (cycle) {
    push("cyclic_dependencies", "tasks", `dependency cycle: ${cycle.join(" -> ")}`);
  }

  if (violations.length > 0) return { valid: false, violations };
  return { valid: true, template: input };
}

/** One cycle of the task dependencies as a path of task ids, or null. Only edges to known ids are followed. */
function findDependencyCycle(tasks, knownIds) {
  const edges = new Map();
  for (const t of tasks) {
    if (!t || typeof t.id !== "string") continue;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => typeof d === "string" && knownIds.has(d) && d !== t.id) : [];
    edges.set(t.id, deps);
  }
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  const stack = [];
  const visit = (id) => {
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

/**
 * Every worker of a template is one of the dependencies of the manifest, by both `packageName` and
 * `versionConstraint`: the manifest is the one source of what a package depends on. The result is a
 * list of violations, empty when all fit.
 */
export function checkTemplateWorkerRefsAgainstDependencies(template, dependencies) {
  const violations = [];
  const byPackage = new Map();
  for (const dep of dependencies) byPackage.set(dep.packageName, dep);

  template.tasks.forEach((task, i) => {
    const w = task.worker;
    if (!w) return;
    const at = `tasks[${i}].worker`;
    const edge = byPackage.get(w.packageName);
    if (!edge) {
      violations.push({ code: "worker_not_in_dependencies", path: `${at}.packageName`, message: `worker "${w.packageName}" is not declared in cinatra.dependencies` });
      return;
    }
    if (!versionConstraintsEqual(w.versionConstraint, edge.versionConstraint)) {
      violations.push({ code: "worker_version_mismatch", path: `${at}.versionConstraint`, message: `worker "${w.packageName}" version does not exact-match its cinatra.dependencies edge` });
    }
  });
  return violations;
}

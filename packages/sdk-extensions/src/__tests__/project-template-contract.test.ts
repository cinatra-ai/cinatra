import { describe, it, expect } from "vitest";
import type { ExtensionDependency, VersionConstraint } from "../dependencies";
import {
  PROJECT_TEMPLATE_FORMAT_VERSION,
  validateProjectTemplate,
  versionConstraintsEqual,
  checkTemplateWorkerRefsAgainstDependencies,
  templateWorkerAllowlist,
  type ProjectTemplate,
} from "../project-template-contract";
import * as contract from "../project-template-contract";

// A minimal well-formed template: two worker tasks (B depends on A) + a human
// approval gate C depending on B.
function validTemplate(): ProjectTemplate {
  return {
    formatVersion: PROJECT_TEMPLATE_FORMAT_VERSION,
    id: "release-announcement",
    name: "Release Announcement",
    anchor: { id: "launch", label: "Launch date" },
    tasks: [
      {
        id: "draft",
        title: "Draft the post",
        schedule: { startOffsetDays: -3, dueOffsetDays: -2 },
        worker: {
          role: "writer",
          packageName: "@cinatra-ai/blog-draft-writer-agent",
          versionConstraint: { kind: "semver-range", range: "^0.1.0" },
        },
        acceptance: [{ id: "has-title", description: "post has a title" }],
      },
      {
        id: "image",
        title: "Generate the image",
        dependsOn: ["draft"],
        schedule: { dueOffsetDays: -1 },
        worker: {
          role: "imager",
          packageName: "@cinatra-ai/blog-image-prompt-agent",
          versionConstraint: { kind: "exact", version: "0.2.3" },
        },
      },
      {
        id: "approve",
        title: "Human sign-off",
        dependsOn: ["image"],
        schedule: { dueOffsetDays: 0 },
        approval: { id: "final-approval", assigneeRole: "editor" },
      },
    ],
  };
}

function deps(): ExtensionDependency[] {
  return [
    {
      packageName: "@cinatra-ai/blog-draft-writer-agent",
      kind: "agent",
      edgeType: "runtime",
      versionConstraint: { kind: "semver-range", range: "^0.1.0" },
      requirement: "required",
    },
    {
      packageName: "@cinatra-ai/blog-image-prompt-agent",
      kind: "agent",
      edgeType: "runtime",
      versionConstraint: { kind: "exact", version: "0.2.3" },
      requirement: "required",
    },
  ];
}

describe("validateProjectTemplate", () => {
  it("accepts a well-formed template", () => {
    const res = validateProjectTemplate(validTemplate());
    expect(res.valid).toBe(true);
    if (res.valid) expect(res.template.id).toBe("release-announcement");
  });

  it("rejects a non-object", () => {
    const res = validateProjectTemplate(null);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations[0].code).toBe("not_object");
  });

  it("rejects a wrong format version", () => {
    const t = { ...validTemplate(), formatVersion: "nope" };
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations.map((v) => v.code)).toContain("bad_format_version");
  });

  it("rejects bad template id / name / anchor", () => {
    const res = validateProjectTemplate({
      ...validTemplate(),
      id: "bad/id",
      name: "  ",
      anchor: { id: "" },
    });
    expect(res.valid).toBe(false);
    if (!res.valid) {
      const codes = res.violations.map((v) => v.code);
      expect(codes).toContain("bad_template_id");
      expect(codes).toContain("bad_template_name");
      expect(codes).toContain("bad_anchor");
    }
  });

  it("rejects empty tasks", () => {
    const res = validateProjectTemplate({ ...validTemplate(), tasks: [] });
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations[0].code).toBe("no_tasks");
  });

  it("rejects a task id carrying the natural-key separator", () => {
    const t = validTemplate();
    t.tasks[0].id = "a/b";
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations.map((v) => v.code)).toContain("bad_task_id");
  });

  it("rejects duplicate task ids", () => {
    const t = validTemplate();
    t.tasks[1].id = "draft";
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations.map((v) => v.code)).toContain("duplicate_task_id");
  });

  it("rejects unknown, self, and duplicate dependencies", () => {
    const t = validTemplate();
    t.tasks[1].dependsOn = ["nope", "image", "draft", "draft"];
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) {
      const codes = res.violations.map((v) => v.code);
      expect(codes).toContain("unknown_dependency");
      expect(codes).toContain("self_dependency");
      expect(codes).toContain("duplicate_dependency");
    }
  });

  it("rejects non-integer offsets and due-before-start", () => {
    const t = validTemplate();
    t.tasks[0].schedule = { startOffsetDays: 1.5, dueOffsetDays: 0 };
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) {
      const codes = res.violations.map((v) => v.code);
      expect(codes).toContain("bad_offset");
      expect(codes).toContain("due_before_start");
    }
  });

  it("rejects a malformed worker and inconsistent role binding", () => {
    const t = validTemplate();
    // task[1] reuses role "writer" but a different package -> inconsistent.
    t.tasks[1].worker = {
      role: "writer",
      packageName: "@cinatra-ai/other-agent",
      versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    };
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations.map((v) => v.code)).toContain("inconsistent_worker_role");
  });

  it("rejects duplicate acceptance ids and empty descriptions", () => {
    const t = validTemplate();
    t.tasks[0].acceptance = [
      { id: "x", description: "ok" },
      { id: "x", description: "  " },
    ];
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) {
      const codes = res.violations.map((v) => v.code);
      expect(codes).toContain("duplicate_acceptance_id");
      expect(codes).toContain("bad_acceptance_desc");
    }
  });

  it("detects a dependency cycle", () => {
    const t = validTemplate();
    t.tasks[0].dependsOn = ["approve"]; // draft <- approve <- image <- draft
    const res = validateProjectTemplate(t);
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.violations.map((v) => v.code)).toContain("cyclic_dependencies");
  });
});

describe("versionConstraintsEqual", () => {
  it("is true for structurally identical constraints", () => {
    expect(
      versionConstraintsEqual({ kind: "exact", version: "1.0.0" }, { kind: "exact", version: "1.0.0" }),
    ).toBe(true);
  });
  it("is false across kinds or values", () => {
    const a: VersionConstraint = { kind: "semver-range", range: "^1.0.0" };
    expect(versionConstraintsEqual(a, { kind: "exact", version: "1.0.0" })).toBe(false);
    expect(versionConstraintsEqual(a, { kind: "semver-range", range: "^2.0.0" })).toBe(false);
  });
});

describe("checkTemplateWorkerRefsAgainstDependencies (one truth source)", () => {
  it("passes when every worker exact-matches a dependency edge", () => {
    expect(checkTemplateWorkerRefsAgainstDependencies(validTemplate(), deps())).toEqual([]);
  });

  it("rejects a worker absent from the dependency edges", () => {
    const missing = deps().filter((d) => !d.packageName.includes("image-prompt"));
    const out = checkTemplateWorkerRefsAgainstDependencies(validTemplate(), missing);
    expect(out.map((v) => v.code)).toContain("worker_not_in_dependencies");
  });

  it("rejects a worker whose version does not exact-match its edge", () => {
    const drifted = deps().map((d) =>
      d.packageName.includes("image-prompt")
        ? { ...d, versionConstraint: { kind: "exact", version: "9.9.9" } as VersionConstraint }
        : d,
    );
    const out = checkTemplateWorkerRefsAgainstDependencies(validTemplate(), drifted);
    expect(out.map((v) => v.code)).toContain("worker_version_mismatch");
  });
});

describe("templateWorkerAllowlist", () => {
  it("returns distinct worker bindings sorted by role (approval task excluded)", () => {
    const allow = templateWorkerAllowlist(validTemplate());
    expect(allow.map((w) => w.role)).toEqual(["imager", "writer"]);
  });
});

describe("the SDK holds no host-side work-item logic (cinatra#5373)", () => {
  it("exports no materialization or ready-item function", () => {
    for (const name of [
      "composeWorkItemNaturalKey",
      "computeAbsoluteDate",
      "materializeProjectTemplate",
      "itemNotReadyReason",
      "isItemReady",
      "indexItemStatusByKey",
      "readyItems",
    ]) {
      expect(Object.keys(contract)).not.toContain(name);
    }
  });
});

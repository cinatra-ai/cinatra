import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as floor from "../known-destructive-floor";
import { isKnownDestructiveToolName } from "../known-destructive-floor";

// cinatra#2020 S5 — known-destructive floor (design §2.3 / D9). Pure predicate
// over a resolved tool name; OR'd into the invoker step-3 trigger (PR-3).

// The seven ability ids an exact-name set named before cinatra#5365. The verb
// pattern alone must keep each of them destructive.
const FORMER_SET_IDS = [
  "core/delete-post",
  "core/delete-page",
  "core/delete-user",
  "core/delete-comment",
  "core/delete-term",
  "core/delete-media",
  "core/delete-revision",
];

describe("isKnownDestructiveToolName — names no tool of an outside system (cinatra#5365)", () => {
  it("the module exports only the predicate and holds no name set", () => {
    expect(Object.keys(floor).sort()).toEqual(["isKnownDestructiveToolName"]);
    const source = readFileSync(new URL("../known-destructive-floor.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/new Set\(/);
    for (const id of FORMER_SET_IDS) expect(source).not.toContain(`"${id}"`);
  });
});

describe("isKnownDestructiveToolName — the former set ids stay destructive through the pattern", () => {
  it("every former set id hits", () => {
    for (const name of FORMER_SET_IDS) {
      expect(isKnownDestructiveToolName(name), name).toBe(true);
    }
  });

  it("matches them case-insensitively and trimmed", () => {
    for (const name of FORMER_SET_IDS) {
      expect(isKnownDestructiveToolName(name.toUpperCase()), name).toBe(true);
      expect(isKnownDestructiveToolName(`  ${name}  `), name).toBe(true);
      expect(isKnownDestructiveToolName(`\t${name.toUpperCase()}\n`), name).toBe(true);
    }
  });

  it("hits them in every separator and prefix form a site catalog name can take", () => {
    // Callers pass the raw catalog row name unchanged (invoker, trusted-read
    // verifier, read injection). A site may publish the ability id as is, with
    // the slash turned into a hyphen or `__`, or under a server prefix.
    for (const id of FORMER_SET_IDS) {
      const [ns, op] = id.split("/") as [string, string];
      const forms = [
        id,
        `${ns}-${op}`,
        `${ns}__${op}`,
        `${ns}_${op}`,
        `${ns}__${op.replace(/-/g, "_")}`,
        `${ns}/${op.replace(/-/g, "_")}`,
        op,
        op.replace(/-/g, "_"),
        `mcp-adapter/${id}`,
        `wordpress__${ns}__${op}`,
        `wp-${ns}-${op}`,
      ];
      for (const form of forms) {
        expect(isKnownDestructiveToolName(form), form).toBe(true);
        expect(isKnownDestructiveToolName(form.toUpperCase()), form).toBe(true);
      }
    }
  });
});

describe("isKnownDestructiveToolName — verb-boundary pattern", () => {
  it("hits a destructive verb at a path / underscore / hyphen / string boundary", () => {
    const positives = [
      "delete-post",
      "core/delete-post",
      "ewpa/delete_user",
      "plugin_uninstall",
      "deactivate-plugin",
      "reset-settings",
      "purge_cache",
      "drop-table",
      "erase_all",
      "destroy_session",
      "trash_post",
      "remove-user",
      "bulk_delete",
      "delete",
    ];
    for (const name of positives) {
      expect(isKnownDestructiveToolName(name), name).toBe(true);
    }
  });

  it("does NOT hit when the verb is not a whole boundary-delimited token", () => {
    const negatives = [
      "undelete_marker",
      "deleted_flag",
      "predelete",
      "resetter",
      "core/get-post",
      "read_config",
      "list-users",
      "create-post",
      "update_meta",
    ];
    for (const name of negatives) {
      expect(isKnownDestructiveToolName(name), name).toBe(false);
    }
  });

  it("treats camelCase as out of scope (only /, _, - and ends are boundaries)", () => {
    // A camelCase destructive name still parks via annotations;
    // a miss here only forgoes an EXTRA confirmation, never loosens one.
    expect(isKnownDestructiveToolName("deletePost")).toBe(false);
  });
});

describe("isKnownDestructiveToolName — guards", () => {
  it("returns false for empty, whitespace-only, or nullish input", () => {
    expect(isKnownDestructiveToolName("")).toBe(false);
    expect(isKnownDestructiveToolName("   ")).toBe(false);
    expect(isKnownDestructiveToolName(null)).toBe(false);
    expect(isKnownDestructiveToolName(undefined)).toBe(false);
  });
});

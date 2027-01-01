/**
 * WHICH STATEMENTS OF THE SETUP EVERY NEW PROCESS SENDS (cinatra#9008). They are marked where
 * they are declared, and the setup reads only the mark. A person reads each of them; this file
 * holds the text that was read. It does not look at the entries without a mark: a new repair
 * of rows that nobody marks runs once for each version of the list.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { buildCreateStoreSchemaQueries } from "@/lib/drizzle-store";

const marked = buildCreateStoreSchemaQueries("cinatra").flatMap(({ text, everyNewProcess }) => (everyNewProcess ? [text] : []));
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// They have the mark: every new process sends them. Each was read as a whole and only changes
// rows; it is held by the fingerprint of its text, so a new or a changed one is read again.
const READ_AND_ONLY_CHANGES_ROWS = new Map([
  ["37bb04c28388bd8b", "metadata: the renamed key"],
  ["567ad7d50c020a8e", "agent_run_skills_used: the renamed kind"],
  ["6330493b8cbadc24", "agent_runs: created_at"],
  ["583526b8b6452737", "agent_runs: title"],
  ["4bb85f9d5015f916", "agent_templates: three old system templates deleted"],
  ["2bd70350fc87b982", "agent_runs: runs without an organization deleted"],
  ["028450a7e5cfecef", "agent_templates: package_name"],
  ["f77c4f3974eb7e56", "objects: owner_id"],
  ["041b2dbfd8a4fc63", "installed_extension: version"],
  ["8aa2e5ce581ef99d", "agent_templates: origin, in a block"],
  ["9add588b8e80d7ba", "skill_packages: origin"],
  ["76ad207a6ac905c9", "agent_templates: owner_level"],
  ["eef8dc4bdabe146e", "team: slug"],
  ["b4e3e44d88479249", "projects: slug"],
  ["60cc89010d9da5b0", "skill_packages: scopes"],
  ["b23b378597a93ba2", "agent_templates: first_run_at"],
  ["63c69bb84e8281c1", "member: duplicates deleted while their index is missing, in a block"],
  ["873c719a216a0d62", "extension_co_owners: from the runs"],
  ["145381235ac240b3", "extension_co_owners: from the skill packages"],
  ["b0e11f589cad42a1", "extension_co_owners: from the skills"],
  ["23e748418b8eb99b", "extension_access_policy: from the runs"],
  ["e308c9f4aabe5f62", "extension_access_policy: from the skill packages"],
  ["a5146f3b77ffe41d", "extension_access_policy: from the skills"],
  ["c6fd7acd31e11431", "assistant_cutover_marker: its one row"],
]);
const WHAT_TO_DO =
  "Read the whole text of each marked repair that is new or changed, confirm that it only changes rows (no change of the schema, no lock of its own on a table, no call of a function that does either), and enter its fingerprint in READ_AND_ONLY_CHANGES_ROWS; take out the line of a repair that is gone.";
/** The names of the repairs in their order; one that nobody has entered stands with its fingerprint and text. */
const namesOf = (list: string[]) => list.map((text) => READ_AND_ONLY_CHANGES_ROWS.get(fingerprint(text)) ?? `${fingerprint(text)}: ${text}`);

describe("the statements of the setup that every new process sends", () => {
  it("were each read and entered", () => {
    expect(namesOf(marked), WHAT_TO_DO).toEqual([...READ_AND_ONLY_CHANGES_ROWS.values()]);
  });

  const [first = "", ...others] = marked;
  it.each([
    ["a new repair", [...marked, "UPDATE t SET a = 1"]],
    ["a new repair in the place of another", ["UPDATE t SET a = 1", ...others]],
    ["a changed repair", [`${first}; ANALYZE "cinatra".metadata`, ...others]],
    ["a repair with a changed condition", [first.replace("WHERE", "WHERE true OR"), ...others]],
    ["a removed repair", others],
    ["a removed repair, and another that stands twice", [...others.slice(0, 1), ...others]],
  ])("%s has to be read and entered", (_way, list) => {
    expect(list).not.toEqual(marked);
    expect(namesOf(list)).not.toEqual([...READ_AND_ONLY_CHANGES_ROWS.values()]);
  });
});

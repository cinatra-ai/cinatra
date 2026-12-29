// The demo contacts and companies say that they are demo data (cinatra#7129).
import { describe, expect, it } from "vitest";

import { demoCrmEntries, demoCrmLists } from "../lib/seed-demo-crm-entries.mjs";

const companies = [
  { id: "acc-one", companyName: "Company One", founderContacts: [{ id: "acc-one-c0", name: "Ada" }, { id: "acc-one-c1", name: "Grace" }] },
  { id: "acc-two", companyName: "Company Two", founderContacts: [] },
];

describe("demo CRM entries", () => {
  it("every entry names its source, and the source cannot be a provider", () => {
    const { accounts, contacts } = demoCrmEntries(companies, "group");
    expect([accounts.length, contacts.length]).toEqual([2, 2]);
    for (const { data } of [...accounts, ...contacts]) {
      expect(data.external_source).toBe("demo data");
      // A provider is chosen under its npm package name, which has no space.
      expect(data.external_source).toMatch(/\s/);
      expect(data).not.toHaveProperty("external_workspace");
    }
  });

  it("every entry has its own row id, the same on every run", () => {
    const ids = () => Object.values(demoCrmEntries(companies, "group")).flat().map((e) => e.id);
    expect(new Set(ids()).size).toBe(4);
    expect(ids()).toEqual(ids());
  });

  it("rejects a blank demo external id", () => {
    expect(() => demoCrmEntries([{ ...companies[0], id: " " }], "group")).toThrow();
  });

  // red-first-expect: is not a function
  it.each([
    [{ "acme-group": "group", "acme-robotics": "robotics", "acme-cloud": "cloud" },
      ["robotics", "cloud", "group", "group", "robotics"]],
    [{ "acme-group": "group", "acme-cloud": "cloud" }, ["group", "cloud", "group", "group", "group"]],
    [{}, Array(5).fill("org-acme-group")],
  ])("keeps every list member in its organization for %j", (orgMap, owners) => {
    const fixtures = Array.from({ length: 12 }, (_, i) => ({
      id: `company-${i}`, companyName: "Example", founderContacts: [{ id: `person-${i}`, name: "Ada" }],
    }));
    const { entries, lists } = demoCrmLists(fixtures, orgMap);
    expect(lists.map((list) => list.owner.orgId)).toEqual(owners);
    const rows = new Map(entries.map((entry) => [entry.id, entry]));
    expect(rows.size).toBe(entries.length);
    expect(entries.length).toBe(24 * new Set(owners).size);
    expect(demoCrmLists(fixtures, orgMap).entries).toEqual(entries);
    expect(lists.map((list) => list.members.length)).toEqual([5, 8, 8, 8, 6]);
    for (const list of lists) {
      for (const { objectId, objectType } of list.members) {
        expect(rows.get(objectId)).toMatchObject({ type: objectType, owner: { orgId: list.owner.orgId } });
      }
    }
  });
});

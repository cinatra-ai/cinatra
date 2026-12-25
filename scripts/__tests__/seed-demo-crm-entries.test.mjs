// The demo contacts and companies say that they are demo data (cinatra#7129).
import { describe, expect, it } from "vitest";

import { demoCrmEntries } from "../lib/seed-demo-crm-entries.mjs";

const companies = [
  { id: "acc-one", companyName: "Company One", founderContacts: [{ id: "acc-one-c0", name: "Ada" }, { id: "acc-one-c1", name: "Grace" }] },
  { id: "acc-two", companyName: "Company Two", founderContacts: [] },
];

describe("demo CRM entries", () => {
  it("every entry names its source, and the source cannot be a provider", () => {
    const { accounts, contacts } = demoCrmEntries(companies);
    expect([accounts.length, contacts.length]).toEqual([2, 2]);
    for (const { data } of [...accounts, ...contacts]) {
      expect(data.external_source).toBe("demo data");
      // A provider is chosen under its npm package name, which has no space.
      expect(data.external_source).toMatch(/\s/);
      expect(data).not.toHaveProperty("external_workspace");
    }
  });

  it("every entry has its own row id, the same on every run", () => {
    const ids = () => Object.values(demoCrmEntries(companies)).flat().map((e) => e.id);
    expect(new Set(ids()).size).toBe(4);
    expect(ids()).toEqual(ids());
  });
});

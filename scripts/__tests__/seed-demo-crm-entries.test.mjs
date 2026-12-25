// The demo contacts and companies say that they are demo data (cinatra#7129).
import { describe, expect, it, vi } from "vitest";

import { demoCrmEntries, seedDemoCrmEntries } from "../lib/seed-demo-crm-entries.mjs";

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

  it("answers the row ids the lists name", async () => {
    const q = vi.fn(async (_sql, _params) => {});
    const ids = await seedDemoCrmEntries({ q, schema: "s", orgId: "org-1", createdBy: "usr-1", companies, log: () => {} });
    expect([...ids.accountIds, ...ids.contactIds]).toEqual(q.mock.calls.map(([, params]) => params[0]));
    expect(new Set(q.mock.calls.map(([, params]) => params[0])).size).toBe(4);
  });
});

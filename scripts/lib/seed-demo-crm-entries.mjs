// The demo contacts and companies as `cinatra.objects` entries (cinatra#7129).
//
// An entry says which CRM and workspace it belongs to. The demo entries belong to
// none, so they say that they are demo data. `external_source` of a real entry is
// the package name of its provider; "demo data" is no package name, so no
// provider can ever be chosen under it.

export const DEMO_EXTERNAL_SOURCE = "demo data";
/** The `objects.source` tag the wipe at the start of a seed removes. */
export const DEMO_CRM_ENTRY_SOURCE = "seed-demo-crm";

/**
 * Pure: the entries for the demo companies and their contacts.
 *
 * @param {Array<{ id: string, companyName: string, founderContacts: Array<{ id: string, name: string }> }>} companies
 * @param {string} orgId
 */
export function demoCrmEntries(companies, orgId) {
  const entry = (kind, type, externalId, name) => {
    if (!externalId.trim()) throw new Error("Blank demo external id");
    return {
      id: `obj-demo-${kind}-${encodeURIComponent(orgId)}:${externalId}`,
      owner: { level: "organization", id: orgId, orgId },
      type,
      data: { type: kind, external_id: externalId, external_source: DEMO_EXTERNAL_SOURCE, name },
    };
  };
  return {
    accounts: companies.map((c) => entry("account", "@cinatra-ai/entity-accounts:account", c.id, c.companyName)),
    contacts: companies.flatMap((c) =>
      c.founderContacts.map((p) => entry("contact", "@cinatra-ai/entity-contacts:contact", p.id, p.name)),
    ),
  };
}

export function demoCrmLists(companies, orgMap) {
  const orgAcme = orgMap["acme-group"] ?? "org-acme-group";
  const byOrg = new Map();
  const lists = [
    {
      id: "obj-list-seed-v65-icp-robotics",
      name: "ICP — fast-growing robotics startups",
      description: "Target accounts for the Robotics Q3 outreach play.",
      memberType: "account",
      range: [0, 5],
      owner: { level: "team", id: "team-rob-hardware", orgId: orgMap["acme-robotics"] ?? orgAcme },
    },
    {
      id: "obj-list-seed-v65-cloud-q3-prospects",
      name: "Top 10 Q3 cloud prospects",
      description: "Cloud platform — biggest deals in flight this quarter.",
      memberType: "account",
      range: [2, 10],
      owner: { level: "team", id: "team-cloud-platform", orgId: orgMap["acme-cloud"] ?? orgAcme },
    },
    {
      id: "obj-list-seed-v65-press-contacts",
      name: "Press contacts (recent)",
      description: "Journalists we briefed in the last quarter.",
      memberType: "contact",
      range: [0, 8],
      owner: { level: "organization", id: "org-acme-group", orgId: orgAcme },
    },
    {
      id: "obj-list-seed-v65-brand-stakeholders",
      name: "Brand refresh stakeholders",
      description: "Internal + external reviewers for the ACME Group brand refresh.",
      memberType: "contact",
      range: [4, 12],
      owner: { level: "user", id: "usr-alice-cooper", orgId: orgAcme },
    },
    {
      id: "obj-list-seed-v65-hardware-launch-partners",
      name: "Hardware launch partners",
      description: "Channel + integration partners coordinating around the Q3 launch.",
      memberType: "account",
      range: [0, 6],
      owner: { level: "team", id: "team-rob-fieldops", orgId: orgMap["acme-robotics"] ?? orgAcme },
    },
  ];

  const resolved = lists.map(({ range, ...list }) => {
    const { orgId } = list.owner;
    if (!byOrg.has(orgId)) byOrg.set(orgId, demoCrmEntries(companies, orgId));
    const { accounts, contacts } = byOrg.get(orgId);
    const rows = list.memberType === "account" ? accounts : contacts;
    const members = rows.slice(...range).map(({ type, id }) => ({ objectType: type, objectId: id }));
    return { ...list, members };
  });
  const entries = [...byOrg.values()].flatMap(({ accounts, contacts }) => [...accounts, ...contacts]);
  return { entries, lists: resolved };
}

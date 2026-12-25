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
 */
export function demoCrmEntries(companies) {
  const entry = (kind, type, externalId, name) => ({
    id: `obj-demo-${kind}-${externalId}`,
    type,
    data: { type: kind, external_id: externalId, external_source: DEMO_EXTERNAL_SOURCE, name },
  });
  return {
    accounts: companies.map((c) => entry("account", "@cinatra-ai/entity-accounts:account", c.id, c.companyName)),
    contacts: companies.flatMap((c) =>
      c.founderContacts.map((p) => entry("contact", "@cinatra-ai/entity-contacts:contact", p.id, p.name)),
    ),
  };
}

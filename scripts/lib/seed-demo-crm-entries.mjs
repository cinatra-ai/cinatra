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

/** Writes the entries of one organisation and answers their row ids. Idempotent on the id. */
export async function seedDemoCrmEntries({ q, schema, orgId, createdBy, companies, log = console.log }) {
  const { accounts, contacts } = demoCrmEntries(companies);
  for (const e of [...accounts, ...contacts]) {
    await q(
      `INSERT INTO "${schema}"."objects"
         (id, type, data, source, owner_level, owner_id, org_id, created_by, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, 'organization', $5, $5, $6, NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, source = EXCLUDED.source, updated_at = NOW()`,
      [e.id, e.type, JSON.stringify(e.data), DEMO_CRM_ENTRY_SOURCE, orgId, createdBy],
    );
  }
  log(`  wrote ${accounts.length} companies and ${contacts.length} contacts as demo entries`);
  return { accountIds: accounts.map((e) => e.id), contactIds: contacts.map((e) => e.id) };
}

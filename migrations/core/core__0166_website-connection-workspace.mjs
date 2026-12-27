// #7782. The runner supplies the app search_path and one transaction. Old
// clients must reconnect. No tenant's credential becomes a workspace grant.
export function up(pgm) {
  pgm.sql(`
    LOCK TABLE connect_sites IN ACCESS EXCLUSIVE MODE;
    DO $migration$
    BEGIN
      IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'connect_sites'::regclass
                 AND attname = 'org_id' AND NOT attisdropped) THEN
        DELETE FROM webhook_secret_bindings WHERE site_id IN (SELECT site_id FROM connect_sites);
        DELETE FROM connect_sites;
        DELETE FROM connect_authorization_codes;
        DELETE FROM widget_auth_transactions;
        DROP INDEX connect_sites_active_uniq;
        DROP INDEX IF EXISTS connect_sites_org_idx;
        ALTER TABLE connect_sites DROP COLUMN org_id;
        ALTER TABLE connect_authorization_codes DROP COLUMN org_id;
        ALTER TABLE widget_auth_transactions DROP COLUMN org_id;
        CREATE UNIQUE INDEX connect_sites_active_uniq ON connect_sites (client, widget_origin)
          WHERE revoked_at IS NULL;
      END IF;
    END;
    $migration$;
  `);
}

// Only transactions need a non-null organization. Sites and grants originally
// allowed NULL, so rollback can restore those columns without assigning owners.
export function down(pgm) {
  pgm.sql(`
    ALTER TABLE connect_sites ADD COLUMN org_id text;
    ALTER TABLE connect_authorization_codes ADD COLUMN org_id text;
    DELETE FROM widget_auth_transactions;
    ALTER TABLE widget_auth_transactions ADD COLUMN org_id text NOT NULL;
    DROP INDEX connect_sites_active_uniq;
    CREATE UNIQUE INDEX connect_sites_active_uniq ON connect_sites (org_id, client, widget_origin)
      NULLS NOT DISTINCT WHERE revoked_at IS NULL;
    CREATE INDEX connect_sites_org_idx ON connect_sites (org_id) WHERE revoked_at IS NULL;
  `);
}

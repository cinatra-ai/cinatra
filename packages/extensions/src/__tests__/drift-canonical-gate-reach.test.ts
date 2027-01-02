// Canonical lifecycle status reachability guard.
//
// Fails CI on any direct write of installed_extension.status outside the
// canonical lifecycle primitive. Catches new bypass paths added by future
// changes (UI server actions, MCP handlers, CLI/install adapters, boot/reload).
//
// Allow-list: the lifecycle primitive (lifecycle-primitive.ts) and the
// canonical store (canonical-store.ts) are the only files permitted to call
// the `_internal*` writers and update `installed_extension.status` directly.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");

const SOURCE_GLOBS = [
  "packages",
  "src",
  "scripts",
] as const;

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mjs", ".mts"]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".pnpm-store",
  "__pycache__",
  ".git",
  "coverage",
]);

function* walkSourceFiles(dir: string): IterableIterator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkSourceFiles(full);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name);
      if (SOURCE_EXTS.has(ext)) yield full;
    }
  }
}

const ALLOWED_FILES = [
  // Lifecycle primitive — the only legal writer of status / source.
  "packages/extensions/src/lifecycle-primitive.ts",
  // Canonical store — exposes the `_internal*` write functions consumed
  // exclusively by the primitive. The primitive is the only caller of these.
  "packages/extensions/src/canonical-store.ts",
  // This test references the symbol names.
  "packages/extensions/src/__tests__/drift-canonical-gate-reach.test.ts",
  // Primitive unit tests reference the direct-writer symbols.
  "packages/extensions/src/__tests__/lifecycle-primitive.test.ts",
  // Access-declaration writer test (cinatra#951) — mocks the canonical-store
  // writers (incl. _internalUpdateInstalledExtensionMetadata) in vi.mock
  // fixtures to pin recordExtensionAccessDeclaration's re-validation; never a
  // real write — same pattern as the primitive tests above.
  "packages/extensions/src/__tests__/record-access-declaration.test.ts",
  // Declared-connection-fields writer test (cinatra#5317) — the same fixture
  // class: it mocks the canonical-store writers in vi.mock fixtures to pin
  // recordExtensionConnectorConnectionDeclaration's re-validation and the change
  // signal that follows each write. Never a real write.
  "packages/extensions/src/__tests__/record-connector-connection-declaration.test.ts",
  // Assistant-declaration writer test (cinatra#1927) — the same fixture class.
  // Never a real write.
  "packages/extensions/src/__tests__/record-assistant-declaration.test.ts",
  // Teardown-cleanup test — mocks the canonical-store writers (incl.
  // _internalUpdateInstalledExtensionStatus) + builds fixture rows with a
  // `status` field; references the direct-writer symbols, like the test above.
  "packages/extensions/src/__tests__/lifecycle-teardown-permissions.test.ts",
  // Hot-install dispatcher tests — mock the canonical-store writers (incl.
  // _internalDeleteInstalledExtension) in vi.mock fixtures + assertion spies to
  // exercise the install/rollback ordering through the public dispatch path. They
  // never perform a real write — same pattern as the teardown test above.
  "packages/extensions/src/__tests__/dispatcher-install-ordering.test.ts",
  // Row-anchor dispatcher test (cinatra#2696) — the same fixture class as the
  // ordering test above: it mocks the canonical-store writers (incl.
  // _internalDeleteInstalledExtension) in vi.mock fixtures to prove the install
  // writes its row at the THREADED anchor and rolls the org-NULL placeholder
  // back. Never a real write.
  "packages/extensions/src/__tests__/dispatcher-install-row-anchor.test.ts",
  "src/lib/__tests__/extension-dispatch-public-path.test.ts",
  // Made-up extension border proof (cinatra#5057) — the same fixture class:
  // it holds the installed-extension rows in memory behind the canonical
  // store's read and write functions (vi.mock), so the real install pipeline
  // and the real lifecycle primitive run above an in-memory table. Every status
  // change goes through `transitionExtensionLifecycle`; the stub stores what
  // the primitive passes. Never a real write.
  "src/lib/__tests__/made-up-extension-border-proof.test.ts",
  // Default-row-only test (cinatra#8353) — the same fixture class: it holds the
  // rows in memory behind the canonical store's functions (vi.mock), so the real
  // dispatcher, lifecycle primitive and activation run above them. Every status
  // change goes through the primitive. Never a real write.
  "src/lib/__tests__/install-default-row-only.test.ts",
  // Static-bundle anchor lifecycle tests — mock the canonical-store writers
  // (incl. _internalUpdateInstalledExtensionStatus) in vi.mock fixtures to
  // exercise the uninstall TOMBSTONE path through the public primitive. They
  // never perform a real write — same pattern as the tests above.
  "packages/extensions/src/__tests__/static-bundle-anchor.test.ts",
  // Workspace-supersession test (cinatra#2698) — same fixture class again: it
  // mocks the canonical-store writers (incl.
  // _internalUpdateInstalledExtensionStatus) so a store refusal can be forced
  // mid-supersession and the compensation observed. The supersession itself
  // goes through `transitionExtensionLifecycle`; this file never writes.
  "packages/extensions/src/__tests__/workspace-supersession.test.ts",
  // Undo of an upload install (cinatra#5596) — the same fixture class: it holds
  // the rows in memory behind the canonical store's functions (vi.mock), so the
  // real dispatcher, authorization and lifecycle primitive run above them. The
  // undo under test goes through the primitive; this file never really writes.
  "packages/agents/src/__tests__/supplied-install-undo.test.ts",
  // One category connector (cinatra#7137) — the same fixture class: the rows are kept in memory
  // behind the canonical store's functions, and every status change goes through the primitive.
  "src/lib/__tests__/connector-category-roads.test.ts",
];

function findFilesWithPattern(pattern: RegExp): string[] {
  // Pure-Node walker — no dependency on rg / ripgrep / external binaries.
  // Bounded to packages/ + src/ + scripts/ so a single test run is < 2s.
  const hits: string[] = [];
  for (const root of SOURCE_GLOBS) {
    const abs = path.join(REPO_ROOT, root);
    if (!fs.existsSync(abs)) continue;
    for (const file of walkSourceFiles(abs)) {
      // Read only files small enough to be source (<= 2 MB defensive cap).
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.size > 2 * 1024 * 1024) continue;
      let body: string;
      try {
        body = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (pattern.test(body)) {
        hits.push(path.relative(REPO_ROOT, file));
      }
    }
  }
  return hits;
}

describe("canonical lifecycle status reachability guard", () => {
  it(
    "no code writes installed_extension.status directly outside the primitive",
    () => {
      // The primitive uses the `_internal*` helpers (which contain the
      // canonical write). Any file calling `_internalUpdateInstalledExtensionStatus`
      // (or its siblings — including the §V re-anchor writer of cinatra#2802,
      // which archives the superseded organization rows inside its transaction)
      // outside the allow-list is a drift.
      const hits = findFilesWithPattern(
        /_internalUpdateInstalledExtensionStatus|_internalInsertInstalledExtension|_internalDeleteInstalledExtension|_internalUpdateInstalledExtensionSource|_internalUpdateInstalledExtensionMetadata|_internalReanchorInstallRowAtomic/,
      );

      const offenders = hits.filter((f) => !ALLOWED_FILES.includes(f));
      expect(
        offenders,
        `These files write installed_extension.status outside the canonical primitive:\n  ${offenders.join("\n  ")}\n\nAdd the file to ALLOWED_FILES only if it is genuinely the lifecycle primitive itself; otherwise route the write through transitionExtensionLifecycle(...).`,
      ).toEqual([]);
    },
    30_000,
  );

  it(
    "raw SQL inserts/updates against installed_extension are confined to the canonical store + DDL",
    () => {
      // Also catch raw SQL writes (Drizzle .insert,
      // .update on the table; or string SQL UPDATE/INSERT INTO installed_extension).
      // Match INSERT/UPDATE/DELETE against installed_extension, INCLUDING
      // schema-qualified forms — `cinatra.installed_extension`,
      // `${q(SCHEMA)}.installed_extension`, `"${s}"."installed_extension"`. The
      // bracket class spans the (single-line) schema qualifier without crossing
      // a newline, so it can't run away across statements.
      const hits = findFilesWithPattern(
        /installedExtensionTable|(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+[\w."'`${}()\- ]*installed_extension/i,
      );
      const allowed = new Set([
        "packages/extensions/src/canonical-store.ts",
        "packages/extensions/src/lifecycle-primitive.ts",
        "packages/extensions/src/system-extension-inventory.ts",
        "packages/extensions/src/required-in-prod.ts",
        "src/lib/drizzle-store.ts",
        // Extracted bootstrap-DDL string leaves for drizzle-store.ts
        // (capabilityOwnershipGrantSchemaQueries + versionIdentitySchemaQueries,
        // cinatra#1040 S1). Pure DDL {text}[] builders spread into
        // buildCreateStoreSchemaQueries — the same sanctioned schema-evolution
        // path as drizzle-store.ts above, extracted only to keep that file under
        // its size ratchet. The version-identity backfill UPDATE against
        // installed_extension lives here (DDL, not a lifecycle write).
        "src/lib/extension-grant-schema.ts",
        // Seed script — idempotent seed-marker wipe + re-insert (dev seeding).
        "scripts/seed.mjs",
        "packages/extensions/src/__tests__/drift-canonical-gate-reach.test.ts",
        // Demotion-migration lifecycle test (cinatra#7 required-set shrink):
        // its FIXTURE seeds pre-upgrade rows with raw INSERTs on purpose — the
        // point is to reproduce the legacy DB state the canonical primitive
        // would refuse to recreate under CURRENT semantics, then prove the
        // demotion migration preserves it. Confined to its own per-test schema.
        "src/lib/__tests__/integration/demote-optional-extension-anchors.test.ts",
        // Source-kind migration test (cinatra#5070): its FIXTURE seeds rows of
        // the retired `github` source kind with raw INSERTs on purpose — the
        // canonical primitive refuses that kind now — and then runs the real
        // migration statements (raw UPDATE by design). Confined to its own
        // per-test schema.
        "src/lib/__tests__/integration/extension-source-git-kind-core0146.integration.test.ts",
        // Sign-in removal check (cinatra#4526): its FIXTURE stores a connection
        // declaration that is no object with a raw UPDATE on purpose — the
        // primitive writes objects only — and proves that the reader refuses it.
        // Confined to its own per-test schema; no status is written.
        "src/lib/__tests__/integration/sign-in-use-host.integration.test.ts",
        // The same migration's shape test reads the statement text only; it
        // runs no SQL.
        "src/lib/__tests__/migration-extension-source-git-core0146.test.ts",
        // Org-anchor backfill migration test (cinatra#1125): its FIXTURE seeds
        // pre-migration org-less rows with raw INSERTs to reproduce the legacy
        // DB state the canonical primitive would refuse to recreate under
        // CURRENT semantics, then runs the real migration up() (raw
        // UPDATE/DELETE by design — a migration is the sanctioned schema/data-
        // evolution path). Confined to its own per-test schema.
        "src/lib/__tests__/integration/org-anchor-backfill.test.ts",
        // Binding write-path integration test (cinatra#1429): its FIXTURE
        // builds a minimal isolated per-test schema (objects/outbox/
        // installed_extension) and seeds one live install row so the
        // effective-identity chain resolves against real SQL — same class as
        // the two fixture entries above. Confined to its own per-test schema;
        // the code under test writes only semantic_assertion.
        "src/lib/objects/__tests__/binding-write-path.integration.test.ts",
        // Content-snapshot integration test (cinatra#1430): its FIXTURE
        // provisions an isolated per-test schema from the CANONICAL
        // buildCreateStoreSchemaQueries DDL and seeds live install rows with
        // raw INSERTs so claim/binding/effective-identity resolution runs
        // against real SQL — the same fixture class as the entries above.
        // Confined to its own per-test schema; the code under test writes
        // resource/representation/artifact_blobs/object_content_snapshots/
        // run_context_selections/artifact_refs — never installed_extension.
        "src/lib/artifacts/__tests__/object-content-snapshot.integration.test.ts",
        // Default/dynamic coverage integration test (cinatra#1433): its FIXTURE
        // builds the same minimal isolated per-test schema and seeds one live
        // install row so the dedicated-claimant effective-identity chain (AC-3)
        // resolves against real SQL — same fixture class as the entries above.
        // Confined to its own per-test schema; the code under test writes
        // artifact_type_claims/artifact_claim_events/semantic_assertion —
        // never installed_extension.
        "src/lib/objects/__tests__/default-dynamic-coverage.integration.test.ts",
        // MCP context_resolve capture integration test (cinatra#1430
        // follow-up): the same fixture class as the entry above — its FIXTURE
        // provisions an isolated per-test schema from the CANONICAL
        // buildCreateStoreSchemaQueries DDL and seeds live install rows with
        // raw INSERTs so claim/binding resolution runs against real SQL.
        // Confined to its own per-test schema; the code under test (the MCP
        // context_resolve handler + capture composition) writes
        // resource/representation/artifact_blobs/object_content_snapshots —
        // never installed_extension.
        "src/lib/artifacts/__tests__/context-mcp-resolve-capture.integration.test.ts",
        // Assistant-registry reader integration test (cinatra#1874 W1): its
        // FIXTURE builds a minimal isolated per-test schema (installed_extension +
        // agent_templates + assistant_handles/audience/tag_alias) and seeds live
        // install rows with raw INSERTs so the audience-filtered registry READER
        // (readAssistantRegistryForActor) resolves its join against real SQL —
        // same fixture class as the entries above. Confined to its own per-test
        // schema; the code under test is READ-ONLY (it never writes
        // installed_extension — the raw INSERTs are fixture seeding only).
        "src/lib/__tests__/integration/assistant-registry-reader.integration.test.ts",
        // Platform-artifact enumeration integration test (cinatra#1837 R1, owner
        // ruling 2026-07-22, groganz): its FIXTURE builds a minimal isolated
        // per-test schema (installed_extension + extension_dependency_edge) and
        // seeds platform + org install rows with raw INSERTs so the SHIPPED READER
        // (readInstalledExtensionsByPackageName) + the pure platform-archive
        // enumeration resolve against real SQL — same fixture class as the entries
        // above. The code under test is READ-ONLY (it never writes
        // installed_extension; the raw INSERTs are fixture seeding only).
        "src/lib/objects/__tests__/platform-artifact-enumeration-store.integration.test.ts",
        // Assistant audience + pause integration test (cinatra#1880 W5): the
        // same fixture class as the registry-reader entry above — its FIXTURE
        // builds a minimal isolated per-test schema (installed_extension +
        // agent_templates + assistant_handles/audience/tag_alias/pause) and
        // seeds live install rows with raw INSERTs so the audience-filtered
        // reader (readAssistantRegistryForActor) and the principal-keyed pause
        // resolve against real SQL. Confined to its own per-test schema; the
        // code under test is READ-ONLY against installed_extension (the raw
        // INSERTs are fixture seeding only; the writers touch assistant_audience
        // and assistant_pause, never installed_extension).
        "src/lib/__tests__/integration/assistant-audience-pause.integration.test.ts",
        // Audience of a save (cinatra#7877): the same fixture class as the entry
        // above. Its FIXTURE seeds live install rows with raw INSERTs into a
        // database of its own, and changes or removes them there while the real
        // save routes read whom the person may see. That database is dropped in
        // afterAll; the code under test never writes installed_extension.
        "src/lib/__tests__/outside-answer-audience.integration.test.ts",
        // Image tool integration test (cinatra#5559): its FIXTURE seeds the
        // install rows of an uploaded agent into the test's own schema, so the
        // real tool reads them. Nothing outside the test writes through it.
        "src/lib/artifacts/__tests__/lifecycle-c-w8-image-tool.integration.test.ts",
        // Content-writers-moved integration test (cinatra#4529): its FIXTURE seeds
        // the install row of a made-up uploaded agent with a raw INSERT into the
        // test own per-test schema, next to the package it stored through the
        // product package store, so the real run dispatch reads it - the same
        // fixture class as the image tool test above. Confined to its own
        // per-test schema (dropped in afterAll); the code under test never writes
        // installed_extension.
        "src/lib/artifacts/__tests__/connector-content-writers-moved-4529.integration.test.ts",
        // Saved servers of a connector (cinatra#7174): its FIXTURE seeds the
        // install rows of two connectors, with their access declaration, into the
        // test's own schema, so the real use decision reads them. The code under
        // test never writes installed_extension.
        "src/lib/__tests__/connector-server.integration.test.ts",
        // Skill installations integration test (cinatra#7281): its FIXTURE seeds,
        // moves and archives install rows with raw SQL in a per-test schema of its
        // own, so the real install, read and edit of a skill meet them there. That
        // schema is dropped in afterAll; the code under test never writes
        // installed_extension.
        "src/lib/__tests__/integration/skill-installations.integration.test.ts",
        // Skill choice integration test (cinatra#7455): its FIXTURE seeds one
        // install row of a made-up skill package with a raw INSERT, and changes
        // its status and its name with raw UPDATEs, so the real model step meets
        // an archived and a missing installation. It works in a per-test schema
        // of its own, dropped in afterAll; the code under test never writes
        // installed_extension.
        "src/lib/__tests__/the-skill-choice-reaches-the-step-7455.integration.test.ts",
      ]);
      const offenders = hits.filter((f) => !allowed.has(f));
      expect(
        offenders,
        `Raw SQL/Drizzle write against installed_extension found outside the canonical store. Route through transitionExtensionLifecycle:\n  ${offenders.join("\n  ")}`,
      ).toEqual([]);
    },
    30_000,
  );

  it(
    "no code WRITES a per-kind extension_lifecycle_status column",
    () => {
      // The per-kind extension_lifecycle_status columns
      // (agent_templates / skill_packages / workflow_template) are not present;
      // the canonical installed_extension manifest is the single status store.
      // This gate forbids any code from re-introducing a per-kind WRITE:
      //   - SQL:      SET extension_lifecycle_status = ...
      //   - schema:   ADD COLUMN ... extension_lifecycle_status (re-create)
      //   - object:   extensionLifecycleStatus: "active" | "archived" (write)
      // Reads, type fields, comments, and the DROP COLUMN statements are
      // allowed (those don't write the column). The ONLY legal status write
      // is transitionExtensionLifecycle (canonical), covered by the gate above.
      // Patterns are matched PER LINE (not whole-body) so a negated char class
      // can't span statements/newlines and false-match an unrelated ADD COLUMN
      // followed pages later by a DROP/comment mention of the column.
      // Patterns target the SPECIFIC DB-write
      // shapes (drizzle .set()/.values(), patch-object mutation, SQL SET, ADD
      // COLUMN re-create). Plain object-literal fields (return-shape defaults,
      // type signatures, test fixtures) do NOT match — so we no longer need a
      // file-wide allow-list for agents/store.ts which would mask a re-introduced
      // updates.extensionLifecycleStatus writer.
      const WRITE_PATTERNS: RegExp[] = [
        /\bSET\s+extension_lifecycle_status\s*=/i,
        /ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?extension_lifecycle_status\b/i,
        // drizzle .set({ ... extensionLifecycleStatus: ... }) — update writer
        /\.set\s*\(\s*\{[^}]*extensionLifecycleStatus\s*:/,
        // drizzle .values({ ... extensionLifecycleStatus: ... }) — insert writer
        /\.values\s*\(\s*\{[^}]*extensionLifecycleStatus\s*:/,
        // patch-object mutation (e.g. updates.extensionLifecycleStatus = ...)
        /\bupdates?\.extensionLifecycleStatus\s*=/,
      ];
      const ALLOWED_WRITE_MENTION = new Set([
        // This test contains these regexes.
        "packages/extensions/src/__tests__/drift-canonical-gate-reach.test.ts",
      ]);

      const offenders: string[] = [];
      for (const root of SOURCE_GLOBS) {
        const abs = path.join(REPO_ROOT, root);
        if (!fs.existsSync(abs)) continue;
        for (const file of walkSourceFiles(abs)) {
          const rel = path.relative(REPO_ROOT, file);
          if (ALLOWED_WRITE_MENTION.has(rel)) continue;
          let body: string;
          try {
            body = fs.readFileSync(file, "utf8");
          } catch {
            continue;
          }
          const lines = body.split("\n");
          if (lines.some((line) => WRITE_PATTERNS.some((re) => re.test(line)))) {
            offenders.push(rel);
          }
        }
      }
      expect(
        offenders,
        `Per-kind extension_lifecycle_status WRITE re-introduced. Route status through transitionExtensionLifecycle (canonical). Offending files:\n  ${offenders.join("\n  ")}`,
      ).toEqual([]);
    },
    30_000,
  );
});

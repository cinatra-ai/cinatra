import "server-only";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import {
  getPostgresConnectionString,
  ensurePostgresSchema,
  postgresSchema,
} from "@/lib/database";

// ---------------------------------------------------------------------------
// Deterministic producer assertions.
//
// When a deterministic agent run produced an artifact, the agent's
// `produces: SemanticArtifactRef[]` OAS declaration is the
// highest-confidence classification signal -- no LLM matcher needed.
// This module resolves + VALIDATES that signal BEFORE the
// artifact-creation Tx2, returning the assertion plan the creation
// path splices into Tx2 (via `buildAssertSemanticTypeQueries`,
// `assertedBy:"agent"`).
//
// Security: the run's org is the persisted `agent_runs.org_id`.
// Schema setup guarantees this column is present and non-null. A
// `createdByRunId` whose run is missing OR belongs to a different org
// is NEVER trusted: `validatedRunId` comes back `null` so the creation
// path does NOT persist a cross-org run id into
// `representation.created_by_run_id`, and `produces` is empty.
//
// Producer chain: packageVersion = `agent_runs.package_version`
// (pinned at request time); packageName =
// `agent_templates.package_name` keyed by `agent_runs.template_id`;
// then `getAgentPackage({packageName, packageVersion}).manifest` ->
// `readAgentProducesFromPackageManifest` (quietly-`[]` on any
// malformed/absent manifest). Any missing link => structured log +
// empty produces (the artifact still persists; the LLM matcher still
// runs as the fallback).
//
// An agent an administrator UPLOADED is in no registry (cinatra#5559): its
// manifest is the one of its installed copy, read and checked by the function
// that decides its artifact writes (`readUploadedAgentPackage`). A copy that
// function refuses gives empty produces, never the registry's answer.
//
// A failed read's log line names the read and the caller's ids, never text
// taken from the thrown value (cinatra#4223): a store or registry message can
// carry a host, a url or a credential.
// ---------------------------------------------------------------------------

export type ProducerAssertionPlan = {
  /** The run id to persist into `representation.created_by_run_id`.
   *  `null` when the run is missing or cross-org -- never persist an
   *  unvalidated / cross-tenant run id. */
  validatedRunId: string | null;
  /** Distinct semantic extension ids the producing agent declared.
   *  Empty when no trusted producer. */
  produces: string[];
};



const conn = (): string => getPostgresConnectionString();
const q = (): string => postgresSchema.replaceAll('"', '""');

/** The package's manifest in the registry. `package_version` is nullable (a draft
 *  run may not pin one); getAgentPackage resolves the dist-tag default then. */
async function readRegistryManifest(packageName: string, packageVersion: string | undefined) {
  const [{ getAgentPackage }, { loadVerdaccioConfigForReads }] = await Promise.all([
    import("@cinatra-ai/registries"),
    import("@/lib/verdaccio-config"),
  ]);
  // getAgentPackage's fail-fast DI guard requires an explicit VerdaccioConfig
  // (cinatra#1454). This is a package-manifest READ, so use the READ-side
  // wrapper: it routes the consumer read token on consumer-attached instances
  // and falls through to the vendor loader otherwise — the server-write
  // loader would fail-closed on a consumer-only instance lacking publish creds.
  const config = await loadVerdaccioConfigForReads();
  return (await getAgentPackage({ packageName, packageVersion }, config)).manifest;
}

/**
 * Resolve the trusted producer-assertion plan for an artifact being
 * created by a deterministic agent run. Pure-ish: one or two scoped
 * SELECTs + a registry manifest read. A failed lookup or manifest read is
 * caught and degrades to `{ validatedRunId: <validated|null>, produces: [] }`
 * so a failed producer read does not block artifact creation. The call still
 * rejects when a step that no try covers throws: the schema setup before the
 * first lookup, a read of the input or of the run row (also inside a catch
 * block), or a log line.
 */
export async function resolveProducerAssertionPlan(input: {
  createdByRunId?: string | null;
  orgId: string;
}): Promise<ProducerAssertionPlan> {
  const empty: ProducerAssertionPlan = {
    validatedRunId: null,
    produces: [],
  };
  if (!input.createdByRunId) return empty;
  ensurePostgresSchema();
  const schema = q();

  // 1) Org-validate the run. `agent_runs.org_id` is NOT NULL; a row
  //    whose org differs from the creating org is a cross-tenant
  //    smuggle attempt -- refuse to trust OR persist it.
  let runRow:
    | { org_id: string; package_version: string | null; template_id: string }
    | undefined;
  try {
    const [res] = runPostgresQueriesSync({
      connectionString: conn(),
      queries: [
        {
          text: `SELECT org_id, package_version, template_id
FROM "${schema}"."agent_runs" WHERE id = $1 LIMIT 1`,
          values: [input.createdByRunId],
        },
      ],
    });
    runRow = res?.rows?.[0] as typeof runRow;
  } catch {
    console.warn(
      `[producer-assertions] agent_runs lookup failed for createdByRunId ${input.createdByRunId} -- no producer assertions; the error's text is not logged`,
    );
    return empty;
  }
  if (!runRow) {
    console.warn(
      `[producer-assertions] createdByRunId ${input.createdByRunId} not found -- no producer assertions`,
    );
    return empty;
  }
  if (runRow.org_id !== input.orgId) {
    // Cross-org: never persist the run id, never assert. Provenance
    // scope must be enforced before producer assertions are trusted.
    console.warn(
      `[producer-assertions] createdByRunId ${input.createdByRunId} org mismatch (run org != creating org) -- dropping provenance + producer assertions`,
    );
    return empty;
  }

  // From here the run is SAME-ORG and trustable -- its id is safe to
  // persist even if producer resolution below yields nothing.
  const validatedRunId = input.createdByRunId;

  // 2) Resolve the pinned package identity.
  let packageName: string | undefined;
  try {
    const [res] = runPostgresQueriesSync({
      connectionString: conn(),
      queries: [
        {
          text: `SELECT package_name
FROM "${schema}"."agent_templates" WHERE id = $1 LIMIT 1`,
          values: [runRow.template_id],
        },
      ],
    });
    const row = res?.rows?.[0] as { package_name?: string | null } | undefined;
    packageName = row?.package_name ?? undefined;
  } catch {
    console.warn(
      `[producer-assertions] agent_templates lookup failed for template ${runRow.template_id} -- no producer assertions (provenance still recorded); the error's text is not logged`,
    );
    return { validatedRunId, produces: [] };
  }
  if (!packageName) {
    console.warn(
      `[producer-assertions] template ${runRow.template_id} has no package_name -- no producer assertions (provenance still recorded)`,
    );
    return { validatedRunId, produces: [] };
  }

  // 3) Read the pinned package manifest + extract `produces`.
  try {
    // Dynamic: the materializer imports the creation path that calls this module.
    const { readUploadedAgentPackage } = await import("./run-artifact-materializer");
    const uploaded = await readUploadedAgentPackage({
      packageName,
      packageVersion: runRow.package_version ?? null,
      orgId: input.orgId,
      runId: validatedRunId,
    });
    if (uploaded?.ok === false) {
      console.warn(
        `[producer-assertions] the installed copy of the uploaded agent ${packageName} is refused for run ${validatedRunId} -- no producer assertions (provenance still recorded)`,
      );
      return { validatedRunId, produces: [] };
    }
    const producesReader = await import("@cinatra-ai/extensions/agent-produces-reader");
    const refs = producesReader.readAgentProducesFromPackageManifest(
      uploaded
        ? uploaded.manifest
        : await readRegistryManifest(packageName, runRow.package_version ?? undefined),
    );
    // De-dupe the declared extension ids.
    const seen = new Set<string>();
    const candidateProduces: string[] = [];
    for (const r of refs) {
      const ext = r.extension;
      if (!ext || seen.has(ext)) continue;
      seen.add(ext);
      candidateProduces.push(ext);
    }

    // CG-4 (cinatra#661) — install-active write gate on the ACTOR-LESS
    // deterministic producer path. The producing agent's declared `produces`
    // artifact-extension ids are the highest-precedence (`assertedBy:"agent"`)
    // type assertions; a `produces` entry referencing a DELETIBLED/archived
    // artifact extension must NOT be written onto the artifact. Drop any whose
    // canonical install row is archived/absent-and-governed (DB-status-driven,
    // process-independent). Ungoverned (no-row) bundled artifact types stay
    // assertable (CG-1). Degrade to no producer assertions on any read error.
    const { isArtifactExtensionWriteAllowed } = await import(
      "./artifact-extension-access"
    );
    const allowed = await Promise.all(
      candidateProduces.map((ext) => isArtifactExtensionWriteAllowed(ext, input.orgId)),
    );
    const produces = candidateProduces.filter((_, i) => allowed[i]);
    return { validatedRunId, produces };
  } catch {
    console.warn(
      `[producer-assertions] manifest read failed for ${packageName}@${runRow.package_version ?? "(default)"} -- no producer assertions (provenance still recorded); the error's text is not logged`,
    );
    return { validatedRunId, produces: [] };
  }
}

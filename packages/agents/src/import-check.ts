// What `agent_import` says about an archive beside importing it (cinatra#7018):
// the findings of the common check, the required dependencies that are not
// installed, and whether the SDK version statement admits this host.
//
// It refuses nothing and never throws for what an archive holds. What could not
// be looked at is said as that: without `findings` the package was not checked,
// without `missingDependencies` nobody looked.
//
// The files are those the importer reads. It leaves out a member that is a
// symlink, so a finding about one is not here.

import ts from "typescript";
import { requireAdminSession } from "@/lib/auth-session";
import { readInstalledExtensionsByPackageNames } from "@cinatra-ai/extensions/canonical-store";
import { makeScopedManifestLookup } from "@cinatra-ai/extensions/dependency-closure";
import { parseManifestDependencyEdges, versionConstraintToRange } from "@cinatra-ai/extensions/manifest-dependencies";
import { isSdkAbiRangeSatisfied, SDK_EXTENSIONS_ABI_VERSION } from "@cinatra-ai/sdk-extensions";
import { builtInRules, checkExtensionFiles, loadTypeScriptParser, RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION } from "../../extensions/check/src/index.mjs";
import { OAS_RUNTIME_014_EXEMPTIONS } from "../../../scripts/extensions/platform-supplied-flow-inputs.mjs";
import { LLM_PROVIDERS } from "./llm-provider-policy";
import { readZipBytes } from "./zip-helpers";

export type ImportCheck = {
  /** `incomplete`: the check ended before the rules about the package, with the findings that ended it. */
  state: "checked" | "incomplete" | "could-not-run";
  /** Why the check did not run; only with `could-not-run`. */
  reason?: string;
  /** The kind the rules judged the package as: the one it states, else an agent. Only with `checked`. */
  checkedAs?: string;
  /** Absent only with `could-not-run`. */
  findings?: Array<{ rule: string; severity: "error" | "warning"; file: string; message: string }>;
  /** The required dependencies with no live install that the caller's organization can use. */
  missingDependencies?: Array<{ packageName: string; kind: string | null; version: string }>;
  /** Why the dependencies could not be compared with what is installed. */
  dependenciesNotRead?: string;
  /** `cinatra.sdkAbiRange`; an absent statement admits every host. */
  sdkVersion?: { declared: string | null; host: string; admitsHost: boolean };
};

type Manifest = { cinatra?: { kind?: unknown; sdkAbiRange?: unknown } | null };
type Finding = { rule: string; severity?: string; file: string; detail: string };

const WARNINGS = new Set(["warning", "advisory", "info"]);
// The import refuses nothing by these, so its answer does not call them errors (cinatra#7019).
const ONLY_BEFORE_AN_INSTALLATION = new Set<string>(RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION);
const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function checkImportedArchive(zipBase64: string): Promise<ImportCheck> {
  const session = (await requireAdminSession()) as { session?: { activeOrganizationId?: string | null } };
  let files: Map<string, Buffer>;
  try {
    files = readZipBytes(Buffer.from(zipBase64, "base64"));
  } catch (error) {
    return { state: "could-not-run", reason: textOf(error) };
  }
  const manifest = readManifest(files.get("package.json"));
  return {
    ...checkFiles(files, manifest?.cinatra?.kind),
    ...(manifest && (await compareWithHost(manifest, session.session?.activeOrganizationId ?? null))),
  };
}

/** Null for a file the check cannot read either: absent, no JSON or no object. */
function readManifest(raw: Buffer | undefined): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(raw?.toString("utf8") ?? "null");
    return typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Manifest | null) : null;
  } catch {
    return null;
  }
}

function checkFiles(files: Map<string, Buffer>, kind: unknown): ImportCheck {
  try {
    // The rules use the application's own copy of the parser, as at an install.
    loadTypeScriptParser(() => ts);
    const list = [...files].filter(([path]) => !path.endsWith("/")).map(([path, bytes]) => ({ path, bytes }));
    const answer: { findings: Finding[]; endedEarly?: boolean } = checkExtensionFiles(
      list,
      {
        ...(kind == null ? { expectedKind: "agent" } : {}),
        rules: { ...builtInRules(), hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS, llmProviders: [...LLM_PROVIDERS] },
      } as object,
    );
    return {
      ...(answer.endedEarly ? { state: "incomplete" } : { state: "checked", checkedAs: typeof kind === "string" ? kind : kind == null ? "agent" : JSON.stringify(kind) }),
      findings: answer.findings.map(({ rule, severity, file, detail }) => ({
        rule,
        severity: WARNINGS.has(severity ?? "") || ONLY_BEFORE_AN_INSTALLATION.has(rule) ? "warning" : "error",
        file,
        message: detail,
      })),
    };
  } catch (error) {
    return { state: "could-not-run", reason: textOf(error) };
  }
}

async function compareWithHost(
  manifest: Manifest,
  organizationId: string | null,
): Promise<Pick<ImportCheck, "missingDependencies" | "dependenciesNotRead" | "sdkVersion">> {
  const range = manifest.cinatra?.sdkAbiRange;
  const declared = typeof range === "string" ? range : null;
  const sdkVersion = {
    declared,
    host: SDK_EXTENSIONS_ABI_VERSION,
    admitsHost: isSdkAbiRangeSatisfied(SDK_EXTENSIONS_ABI_VERSION, declared),
  };
  try {
    const required = parseManifestDependencyEdges(manifest).edges.filter((edge) => edge.requirement === "required");
    const rows = await readInstalledExtensionsByPackageNames(required.map((edge) => edge.packageName));
    const installed = makeScopedManifestLookup([...rows.values()].flat(), organizationId);
    return {
      sdkVersion,
      missingDependencies: required
        .filter((edge) => !installed(edge.packageName))
        .map((edge) => ({
          packageName: edge.packageName,
          kind: edge.kind ?? null,
          version: versionConstraintToRange(edge.versionConstraint),
        })),
    };
  } catch (error) {
    return { sdkVersion, dependenciesNotRead: textOf(error) };
  }
}

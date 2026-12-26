import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { A2UI_SPEC_VERSION } from "../a2ui-messages";

const UPSTREAM = "@a2ui/web_core";
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** Folder of the installed upstream package, or null when it is not installed.
 * Resolves its main entry and walks up to its package.json (releases do not
 * export package.json); nothing of the package is loaded. */
export function installedUpstreamFolder(from: string): string | null {
  let dir: string;
  try {
    dir = path.dirname(createRequire(from).resolve(UPSTREAM));
  } catch (error) {
    if ((error as { code?: string }).code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
  for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest) && readJson(manifest).name === UPSTREAM) return dir;
  }
  return null;
}

/** The folder of a spec's schemas in an installed upstream package (`src/v<major>_<minor>/schemas`); by default the spec the copy states. */
export function specSchemaDir(folder: string, spec: string = A2UI_SPEC_VERSION): string {
  return path.join(folder, "src", `v${spec.replace(".", "_")}`, "schemas");
}

/** True when the text holds the spec as a whole quoted string, with or without
 * a leading v, in single or double quotes. Plain string search, no pattern built
 * from input: the quote before and after the spec keeps one spec from matching
 * inside a longer one. */
export function namesSpec(text: string, spec: string): boolean {
  return ["'", '"'].some((q) => text.includes(`${q}${spec}${q}`) || text.includes(`${q}v${spec}${q}`));
}

/** What is wrong with an upstream package folder; empty when it is the declared
 * version and ships the spec. Shipped means: the versioned schema folder exists
 * (old and new releases) and, where the release has a spec versions file, that
 * file (read as text) names the spec. */
export function upstreamProblems(folder: string, declared: string, spec: string): string[] {
  const problems: string[] = [];
  const installed = readJson(path.join(folder, "package.json")).version;
  if (installed !== declared) problems.push(`installed ${installed}, declared ${declared}`);
  const src = path.join(folder, "src");
  if (!existsSync(specSchemaDir(folder, spec))) {
    problems.push(`no schema folder for spec ${spec}`);
  }
  const list = path.join(src, "spec_versions.js");
  if (existsSync(list) && !namesSpec(readFileSync(list, "utf8"), spec)) {
    problems.push(`spec versions file does not name spec ${spec}`);
  }
  return problems;
}

/** The newest spec an upstream package folder ships (the highest `src/v<major>_<minor>` that holds a schemas folder, compared by number), or null for none. */
export function newestShippedSpec(folder: string): string | null {
  const src = path.join(folder, "src");
  const specs = readdirSync(src)
    .map((name) => /^v(\d+)_(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null && existsSync(path.join(src, m[0], "schemas")))
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const newest = specs.at(-1);
  return newest === undefined ? null : `${newest[0]}.${newest[1]}`;
}

type UpstreamSpecModule = {
  AgentToRendererMessageSchema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } } };
  PayloadValidator: new (catalog: unknown, config: unknown) => { validateComponent: (c: Record<string, unknown>) => void };
  STRICT_VALIDATION: unknown;
  basicCatalog: unknown;
};

/** Where an older binding form shows in a value: a `path` key outside a list template, or a `call`, `checks` or `literal` key. */
function olderForms(v: unknown, at: string, out: string[]): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => olderForms(x, `${at}/${i}`, out));
    return;
  }
  if (v === null || typeof v !== "object") return;
  const o = v as Record<string, unknown>;
  for (const key of ["call", "checks", "literal"]) if (Object.hasOwn(o, key)) out.push(`${at}: a "${key}" key of an older spec`);
  if (Object.hasOwn(o, "path") && !Object.hasOwn(o, "componentId")) out.push(`${at}: a "path" binding of an older spec`);
  for (const [k, x] of Object.entries(o)) olderForms(x, `${at}/${k}`, out);
}

/**
 * What the upstream package's own checks of the spec the copy states find
 * wrong with a list of messages, empty when nothing: its message schema for
 * each message, and its basic catalog's strict payload validator for each
 * component of an updateComponents. Those checks take an object that names a
 * value by `path` as a value of its own, so the older binding forms of a
 * component are also looked for here (olderForms).
 */
export async function upstreamMessageProblems(messages: readonly unknown[]): Promise<string[]> {
  const entry = `${UPSTREAM}/v${A2UI_SPEC_VERSION.replace(".", "_")}`;
  const spec = (await import(/* @vite-ignore */ entry).catch(() => ({}))) as Partial<UpstreamSpecModule>;
  if (typeof spec.PayloadValidator !== "function" || spec.basicCatalog === undefined || spec.AgentToRendererMessageSchema === undefined) {
    return [`the installed package has no message schema and basic catalog validator under ${entry}`];
  }
  const validator = new spec.PayloadValidator(spec.basicCatalog, spec.STRICT_VALIDATION);
  const messageSchema = spec.AgentToRendererMessageSchema;
  const problems: string[] = [];
  messages.forEach((message, i) => {
    const parsed = messageSchema.safeParse(message);
    if (!parsed.success) problems.push(...(parsed.error?.issues ?? []).map((issue) => `message ${i} ${issue.path.join("/")}: ${issue.message}`));
    const components = (message as { updateComponents?: { components?: unknown } }).updateComponents?.components;
    if (!Array.isArray(components)) return;
    for (const c of components) {
      try {
        validator.validateComponent(c as Record<string, unknown>);
      } catch (error) {
        problems.push(`message ${i}: ${(error as Error).message}`);
      }
      olderForms(c, `message ${i} component ${String((c as { id?: unknown }).id)}`, problems);
    }
  });
  return problems;
}

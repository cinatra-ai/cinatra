// What the provider connectors core pins state as their attachment input
// (`LlmProviderAdapter.attachmentInput`, cinatra#5113). Core holds no rule of
// its own, and these tests keep no copy of the statements: they read what each
// pinned connector's adapter module really exports, from the tree that
// `node scripts/ci/sync-dev-extensions.mjs --pinned` lays out under
// `extensions/`.
//
// Core's tests name no extension (the core pack-pin check), so nothing here
// types a package name. A connector is found by what its own manifest says:
// `package.json#cinatra.llmProvider.provider`. Its adapter module is
// `src/adapter/<provider>-adapter.ts` (where the connector's `register(ctx)`
// imports the adapter factory from), and the statement is the one export of
// that module shaped like an attachment input (`{ rules: [...] }`).
//
// NOTHING HERE THROWS WHEN THIS MODULE LOADS. A connector whose adapter states
// nothing (an earlier pin, a layout that changed, an import that fails) is
// recorded with the reason, and the test CASE that reads it fails with an
// assertion that names the reason. So a pin that does not state the attachment
// input yet turns the cases red, never the whole file into a load error.
//
// A presence-degraded run keeps only the required extensions on disk (every row
// of the required lock, none of the dev lock's), so an optional connector can be
// absent there. That is the only case a missing connector skips. With no tree on
// disk, or with the whole tree on disk, a connector that is not found fails the
// case that reads it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { expect } from "vitest";
import type { LlmAttachmentInputSurface } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

export type StatedProvider = "openai" | "anthropic" | "gemini";

export const STATED_PROVIDERS: readonly StatedProvider[] = ["openai", "anthropic", "gemini"];

/** What a pinned connector's adapter module gives, and how its adapter hands it over. */
export type PinnedStatement = {
  attachmentInput: LlmAttachmentInputSurface;
  /** The adapter module read, relative to the repository root. */
  adapterFile: string;
  /** The name the module exports the statement under. */
  exportName: string;
  /** True when the adapter's source states that export as its `attachmentInput` member. */
  statedByAdapter: boolean;
};

/** What reading one pinned connector gave: its statement, or the reason it has none. */
type Reading = { statement?: PinnedStatement; problem?: string };

const REPO_ROOT = path.resolve(__dirname, "../../../../..");
const EXTENSIONS = path.join(REPO_ROOT, "extensions");

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function isAttachmentInput(value: unknown): value is LlmAttachmentInputSurface {
  return typeof value === "object" && value !== null && Array.isArray((value as { rules?: unknown }).rules);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every package folder `extensions/<scope>/<name>` on disk. */
function packFolders(): string[] {
  if (!existsSync(EXTENSIONS)) return [];
  const folders: string[] = [];
  for (const scope of readdirSync(EXTENSIONS, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    for (const dir of readdirSync(path.join(EXTENSIONS, scope.name), { withFileTypes: true })) {
      if (dir.isDirectory()) folders.push(path.join(EXTENSIONS, scope.name, dir.name));
    }
  }
  return folders;
}

/** The provider id a connector declares for itself, or null. */
function declaredProvider(folder: string): string | null {
  const manifest = path.join(folder, "package.json");
  if (!existsSync(manifest)) return null;
  try {
    const id = (readJson(manifest) as { cinatra?: { llmProvider?: { provider?: unknown } } }).cinatra?.llmProvider?.provider;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** Reads one connector's adapter module; every way it can fail is a recorded reason. */
async function readConnector(provider: StatedProvider, folder: string): Promise<Reading> {
  const adapterPath = path.join(folder, "src", "adapter", `${provider}-adapter.ts`);
  const adapterFile = path.relative(REPO_ROOT, adapterPath);
  if (!existsSync(adapterPath)) {
    return { problem: `the pinned ${provider} connector keeps no adapter module at ${adapterFile}` };
  }
  let exported: Record<string, unknown>;
  try {
    exported = (await import(/* @vite-ignore */ adapterPath)) as Record<string, unknown>;
  } catch (error) {
    return { problem: `${adapterFile} cannot be loaded: ${describeError(error)}` };
  }
  const statements = Object.entries(exported).filter(([, value]) => isAttachmentInput(value));
  if (statements.length !== 1) {
    return { problem: `${adapterFile} must export exactly one attachment input statement; it exports ${statements.length}` };
  }
  const [exportName, attachmentInput] = statements[0] as [string, LlmAttachmentInputSurface];
  let source = "";
  try {
    source = readFileSync(adapterPath, "utf8");
  } catch (error) {
    return { problem: `${adapterFile} cannot be read: ${describeError(error)}` };
  }
  return {
    statement: { attachmentInput, adapterFile, exportName, statedByAdapter: source.includes(`attachmentInput: ${exportName}`) },
  };
}

async function readPinnedConnectors(): Promise<Map<StatedProvider, Reading>> {
  const claimed = new Map<StatedProvider, string[]>();
  try {
    for (const folder of packFolders()) {
      const id = declaredProvider(folder);
      const provider = STATED_PROVIDERS.find((p) => p === id);
      if (provider) claimed.set(provider, [...(claimed.get(provider) ?? []), folder]);
    }
  } catch (error) {
    // The tree cannot be listed: no connector is found, and each case that needs one fails.
    console.warn(`the extension tree cannot be listed: ${describeError(error)}`);
  }
  const readings = new Map<StatedProvider, Reading>();
  for (const [provider, folders] of claimed) {
    readings.set(
      provider,
      folders.length === 1
        ? await readConnector(provider, folders[0])
        : { problem: `${folders.length} pinned connectors declare the provider ${provider}; exactly one may` },
    );
  }
  return readings;
}

/** True when every package the lock pins is on disk (the lock's rows are `@scope/name`). */
function everyLockedExtensionIsOnDisk(lockFile: string): boolean {
  try {
    const lock = readJson(path.join(REPO_ROOT, lockFile)) as { packages?: Array<{ packageName?: unknown }> };
    const names = (lock.packages ?? []).map((row) => row.packageName).filter((n): n is string => typeof n === "string");
    return (
      names.length > 0 &&
      names.every((name) => existsSync(path.join(EXTENSIONS, ...name.replace(/^@/, "").split("/"), "package.json")))
    );
  } catch {
    return false;
  }
}

const READINGS = await readPinnedConnectors();

/** True in a presence-degraded run: every required extension on disk, the optional ones removed. */
export const PRESENCE_DEGRADED =
  everyLockedExtensionIsOnDisk("cinatra-required-extensions.lock.json") &&
  !everyLockedExtensionIsOnDisk("cinatra-dev-extensions.lock.json");

/**
 * True when a case that reads this provider's connector has nothing to read: the
 * connector is absent from a presence-degraded tree. Anywhere else this is
 * false, and the read fails instead of skipping.
 */
export function lacksOptionalConnector(provider: StatedProvider): boolean {
  return PRESENCE_DEGRADED && !READINGS.has(provider);
}

/** The providers whose connector the running tree holds (all of them unless presence-degraded). */
export const AVAILABLE_PROVIDERS: readonly StatedProvider[] = STATED_PROVIDERS.filter((p) => !lacksOptionalConnector(p));

/**
 * The statement the pinned connector's adapter module exports. Call it inside a
 * test case: it fails the case with an assertion when the connector is not on
 * disk or its adapter states no attachment input.
 */
export function pinnedAttachmentStatement(provider: StatedProvider): PinnedStatement {
  const reading = READINGS.get(provider);
  expect(
    reading,
    `no pinned connector on disk under extensions/ declares the provider ${provider} (run node scripts/ci/sync-dev-extensions.mjs --pinned)`,
  ).toBeDefined();
  expect(reading?.problem, `the pinned ${provider} connector states no attachment input`).toBeUndefined();
  expect(reading?.statement, `the pinned ${provider} connector states no attachment input`).toBeDefined();
  return reading?.statement as PinnedStatement;
}

/** The attachment input the provider's pinned connector states (fails the calling case when it states none). */
export function statedAttachmentInput(provider: StatedProvider): LlmAttachmentInputSurface {
  return pinnedAttachmentStatement(provider).attachmentInput;
}

/** The models the provider's pinned connector allows, as its own manifest lists them. */
export function pinnedAllowedModels(provider: StatedProvider): string[] {
  const folders = packFolders().filter((folder) => declaredProvider(folder) === provider);
  expect(folders, `exactly one pinned connector may declare the provider ${provider}`).toHaveLength(1);
  const manifest = readJson(path.join(folders[0] as string, "package.json")) as {
    cinatra?: { llmProvider?: { models?: { allowed?: unknown } } };
  };
  const allowed = manifest.cinatra?.llmProvider?.models?.allowed;
  return Array.isArray(allowed) ? allowed.filter((model): model is string => typeof model === "string") : [];
}

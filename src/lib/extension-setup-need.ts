// Whether an ACTIVATED extension declares something a person sets up: a setup or
// settings surface, or configuration values (cinatra#4107). Recorded by the two
// activation roads next to the capabilities the extension registered, removed by
// the teardown. No entry means the extension is not activated in this process;
// readers must refuse then, never assume "no".

const KEY = Symbol.for("@cinatra-ai/host:extension-setup-need/v1");
type Holder = { [KEY]?: Map<string, boolean> };
const holder = globalThis as unknown as Holder;
const needs: Map<string, boolean> = holder[KEY] ?? (holder[KEY] = new Map<string, boolean>());

/** What a generated manifest entry or a runtime install record declares. */
export function declaresSetup(record: {
  uiSurface?: unknown;
  hasSetupPage?: boolean;
  hasSettingsPage?: boolean;
  envOverrides?: unknown;
}): boolean {
  const overrides = record.envOverrides;
  return Boolean(
    record.uiSurface ||
      record.hasSetupPage ||
      record.hasSettingsPage ||
      (overrides && typeof overrides === "object" && Object.keys(overrides).length > 0),
  );
}

export function recordSetupNeed(packageName: string, needsSetup: boolean): void {
  if (packageName) needs.set(packageName, needsSetup);
}

/** `undefined` when the extension is not activated in this process. */
export function readSetupNeed(packageName: string): boolean | undefined {
  return needs.get(packageName);
}

export function clearSetupNeedForPackage(packageName: string): void {
  needs.delete(packageName);
}

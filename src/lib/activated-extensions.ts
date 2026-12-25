// Which extensions are ACTIVE in this process (cinatra#4107): registered and
// bootstrapped without a failure. A registration is published at once, before
// the bootstrap runs, so a registered capability alone does not prove it. The
// two activation roads record it where they record the serving version (a
// record for display only, which nothing may gate on); the teardown removes it.

const KEY = Symbol.for("@cinatra-ai/host:activated-extensions/v1");
type Holder = { [KEY]?: Set<string> };
const holder = globalThis as unknown as Holder;
const activated: Set<string> = holder[KEY] ?? (holder[KEY] = new Set<string>());

export function markExtensionActivated(packageName: string): void {
  if (packageName) activated.add(packageName);
}

export function isExtensionActivated(packageName: string): boolean {
  return activated.has(packageName);
}

export function clearExtensionActivated(packageName: string): void {
  activated.delete(packageName);
}

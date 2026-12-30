import "server-only";

/** An uninstall that stopped is finished before the same agent is installed or uploaded again: it would take the new data. */
export async function finishUnfinishedRemoval(packageName: string): Promise<void> {
  const { readRemoval } = await import("@/lib/extension-removal-store");
  if (!(await readRemoval(packageName))) return;
  // This road does not go through the dispatcher, so nothing may have registered the handlers yet.
  await import("@cinatra-ai/extensions/handler-bootstrap");
  const { extensionRegistry } = await import("@cinatra-ai/extensions");
  await extensionRegistry.finishUnfinishedRemoval(packageName, "install");
}

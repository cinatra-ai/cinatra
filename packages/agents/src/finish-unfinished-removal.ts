import "server-only";

/** An uninstall that stopped is finished before the same agent is installed or uploaded again: it would take the new data. */
export async function finishUnfinishedRemoval(packageName: string): Promise<void> {
  const { readRemoval } = await import("@/lib/extension-removal-store");
  if (!(await readRemoval(packageName))) return;
  const { extensionRegistry } = await import("@cinatra-ai/extensions");
  await extensionRegistry.finishUnfinishedRemoval(packageName, "install");
}

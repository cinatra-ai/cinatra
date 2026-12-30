// In-memory stand-in for `@/lib/extension-removal-store` in the package suites.
// The real store is tested on Postgres (extension-removal-interrupted).
import type { UnfinishedRemoval } from "@cinatra-ai/extensions";

const records = new Map<string, UnfinishedRemoval>();

export const readRemoval = async (packageName: string) => structuredClone(records.get(packageName) ?? null);
export const listRemovals = async () => [...records.values()];
export const saveRemoval = async (removal: UnfinishedRemoval) => {
  records.set(removal.packageName, structuredClone(removal));
};
export const dropRemoval = async (removal: UnfinishedRemoval) => {
  if (records.get(removal.packageName)?.id === removal.id) records.delete(removal.packageName);
};
export const withRemovalLock = <T>(_packageName: string, work: () => Promise<T>) => work();

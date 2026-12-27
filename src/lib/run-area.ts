import "server-only";

import { isOboCeilingChain, type OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";

type RunArea = { oboCeiling: OboCeilingChain | null; projectId: string | null };

export function resolveRunArea(frame: McpRequestContext | undefined): RunArea {
  const oboCeiling = frame?.oboCeiling ?? null;
  const projectId = oboCeiling?.find(({ tier }) => tier === "project")?.id
    ?? frame?.projectContext?.projectId ?? null;
  return { oboCeiling, projectId };
}

function isRunArea(value: unknown): value is RunArea {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "oboCeiling") || !Object.hasOwn(value, "projectId") ||
      Object.keys(value).length !== 2) return false;
  const { oboCeiling, projectId } = value as Record<string, unknown>;
  if (oboCeiling !== null && !isOboCeilingChain(oboCeiling)) return false;
  if (projectId !== null && (typeof projectId !== "string" || !projectId.trim())) return false;
  if (!oboCeiling) return projectId !== null;
  return resolveRunArea({ oboCeiling, projectContext: { projectId } }).projectId === projectId;
}

export function withRecordedRunArea<T extends object>(
  data: T & { __runArea?: unknown },
  write: (payload: Omit<T, "__runArea">) => Promise<void>,
): Promise<void> {
  const { __runArea, ...payload } = data;
  if (!Object.hasOwn(data, "__runArea")) return mcpRequestContextStorage.run({}, write, payload);
  if (!isRunArea(__runArea)) throw new Error("Invalid __runArea on queued job.");
  const { oboCeiling, projectId } = __runArea;
  return mcpRequestContextStorage.run({
    ...(oboCeiling ? { oboCeiling } : {}),
    ...(projectId ? { projectContext: { projectId } } : {}),
  }, write, payload);
}

export function isAccessRefusal(error: unknown): boolean {
  // The provider and worker may load separate copies of AuthzError.
  return typeof error === "object" && error !== null &&
    "name" in error && error.name === "AuthzError" &&
    "statusCode" in error && (error.statusCode === 403 || error.statusCode === 404);
}

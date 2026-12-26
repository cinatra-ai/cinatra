import "server-only";

import { isOboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

export function withRecordedRunArea<T extends object>(
  data: T & { __runArea?: unknown },
  write: (payload: Omit<T, "__runArea">) => Promise<void>,
): Promise<void> {
  const { __runArea, ...payload } = data;
  if (!Object.hasOwn(data, "__runArea")) return mcpRequestContextStorage.run({}, write, payload);
  if (!isOboCeilingChain(__runArea)) throw new Error("Invalid __runArea on queued job.");
  return mcpRequestContextStorage.run({ oboCeiling: __runArea }, write, payload);
}

export function isAccessRefusal(error: unknown): boolean {
  // The provider and worker may load separate copies of AuthzError.
  return typeof error === "object" && error !== null &&
    "name" in error && error.name === "AuthzError" &&
    "statusCode" in error && (error.statusCode === 403 || error.statusCode === 404);
}

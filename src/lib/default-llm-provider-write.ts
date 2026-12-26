import "server-only";

import { writeDefaultLlmProviderToDatabase } from "@/lib/database";
import { requestKnowledgeGraphKeyRefresh } from "@/lib/knowledge-graph-key-refresh";

/** The write every caller uses. The indexer key follows the default provider. */
export function writeDefaultLlmProvider(provider: string): void {
  writeDefaultLlmProviderToDatabase(provider);
  requestKnowledgeGraphKeyRefresh();
}

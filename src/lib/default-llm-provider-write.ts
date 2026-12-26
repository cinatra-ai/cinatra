import "server-only";

import { writeDefaultLlmProviderToDatabase } from "@/lib/database";
import { withProviderChange } from "@/lib/knowledge-graph-key-refresh";

/** The write every caller uses. The indexer key follows the default provider. */
export function writeDefaultLlmProvider(provider: string): void {
  withProviderChange(() => writeDefaultLlmProviderToDatabase(provider));
}

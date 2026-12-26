import { randomUUID } from "node:crypto";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    environment: "node",
    include: ["src/lib/__tests__/agent-template-policy-7093.integration.test.ts"],
    testTimeout: 30_000,
    env: { SUPABASE_SCHEMA: "policy_" + randomUUID().replaceAll("-", "") },
  },
});

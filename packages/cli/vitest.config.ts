import { defineConfig } from "vitest/config";
import "../../tests/vitest.setup.git-env";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.{ts,mts,mjs}"],
    environment: "node",
    testTimeout: 10_000,
  },
});

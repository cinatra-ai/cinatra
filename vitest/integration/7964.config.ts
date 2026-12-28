import * as path from "node:path";
import { defineConfig } from "vitest/config";

// cinatra#7964. DEDICATED config for the server-owned answer of a conversation
// against a real database.
//
// WHY A SEPARATE CONFIG. The root config excludes `**/*.integration.test.ts`.
// What this tier proves cannot be proven with a stand-in: that a partial unique
// index lets exactly one of many claims win, that a lease that ran out is closed
// by the next claim and a renewed one is not, that a refused save rolls back
// everything it wrote, and that the migration runs up, down and up again on a
// database with rows in it.
//
// Point it at a scratch Postgres and a scratch Redis:
//   SUPABASE_DB_URL='<your scratch-database DSN>' REDIS_URL='<your scratch Redis>' \
//     pnpm test:server-owned-answer
//
// IT REFUSES WHAT BELONGS TO AN INSTALLATION. The tier creates and drops schemas.
// Outside CI it runs only against this computer, and never on the ports that a
// Postgres, a Redis or the development stack of this repository uses.
const root = path.resolve(__dirname, "..", "..");
const RESERVED_PORTS = ["", "5432", "5434", "5435", "5532", "6379", "6479"];

function requireScratch(name: "SUPABASE_DB_URL" | "REDIS_URL"): void {
  const address = process.env[name];
  if (!address) {
    throw new Error(
      `vitest/integration/7964.config.ts: ${name} is required. This tier drives a real Postgres and a real Redis and must never pass without them.`,
    );
  }
  if (process.env.CI) return;
  const { hostname, port, searchParams } = new URL(address);
  // `pg` prefers a host or port in the query to the one before it.
  const elsewhere = searchParams.has("host") || searchParams.has("port");
  if (elsewhere || !["127.0.0.1", "localhost", "[::1]"].includes(hostname) || RESERVED_PORTS.includes(port)) {
    throw new Error(
      `vitest/integration/7964.config.ts: ${name} must name a scratch server on this computer, on a port that no installation uses.`,
    );
  }
}
requireScratch("SUPABASE_DB_URL");
requireScratch("REDIS_URL");

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: [
      {
        find: "server-only",
        replacement: path.join(root, "tests/__stubs__/server-only.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // cinatra#7965 builds on the same rows: the waiting messages of a conversation.
    include: ["src/lib/__tests__/*-{7964,7965}.integration.test.ts"],
    exclude: ["**/node_modules/**"],
    // The files share no schema: each builds its own and drops it.
    // A call that stops the whole process must fail soon, not after 30 s.
    env: {
      CINATRA_SERVER_OWNED_ANSWER_REALDB: "1",
      POSTGRES_SYNC_TIMEOUT_MS: "4000",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "x7964-placeholder-not-a-credential",
    },
  },
});

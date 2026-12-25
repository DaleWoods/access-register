import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  // As Next.js compiles it, so a component can be rendered in a test.
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    include: ["tests/**/*.test.{ts,tsx}"],
    // Tests truncate every table, so they must never point at the dev database.
    // Create it once with:
    //   createdb access_register_test && \
    //   DATABASE_URL=<test url> npx prisma migrate deploy
    env: {
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ??
        "postgresql://register:register@localhost:5432/access_register_test?schema=public",
    },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The acceptance tests share one Postgres database, so they must not race.
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // The real "server-only" package throws unconditionally — Next's
      // bundler swaps it for a no-op in server compilations, but Vitest has
      // no such split. See tests/stubs/server-only.ts.
      "server-only": path.resolve(__dirname, "./tests/stubs/server-only.ts"),
    },
  },
});

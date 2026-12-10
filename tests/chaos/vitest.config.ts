import { defineConfig } from "vitest/config";

/**
 * Black-box chaos tests spawn the built server (`packages/server/dist/main.js`),
 * so run `pnpm build` first. Files run serially: each scenario owns a temp data
 * dir and a free port, but serial execution keeps failure output readable.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});

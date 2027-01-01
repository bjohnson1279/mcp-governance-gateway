import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text"],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 24, branches: 29, functions: 25, lines: 25 },
    },
  },
});

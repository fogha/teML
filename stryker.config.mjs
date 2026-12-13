// Mutation testing: StrykerJS plants small bugs in src/ (flipped comparisons,
// removed conditions, swapped operators) and reports each one the test suite
// fails to notice. It is slow, so it is not part of `pnpm test` or CI; run it
// when changing a module's tests, and read the surviving mutants:
//
//   pnpm run test:mutation                          # core, render, layout
//   pnpm run test:mutation --mutate "src/render/**/*.ts"
//
// The HTML report lands in reports/mutation/index.html. Incremental mode
// reuses earlier results for unchanged code and tests, so reruns are cheap.

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: { configFile: "vitest.mutation.config.ts" },
  mutate: ["src/core/**/*.ts", "src/render/**/*.ts", "src/layout/**/*.ts", "!src/**/*.d.ts"],
  coverageAnalysis: "perTest",
  ignorePatterns: [
    "dist",
    ".sea",
    ".host-engine",
    "crates",
    "hosts",
    "examples/rust-host/target",
    "reports",
    "coverage",
  ],
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  incremental: true,
  incrementalFile: "reports/mutation/stryker-incremental.json",
  thresholds: { high: 80, low: 60, break: null },
  timeoutMS: 10_000,
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
};

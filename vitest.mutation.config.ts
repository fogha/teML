// The invariant suite as StrykerJS runs it (see stryker.config.mjs).
//
// Stryker mutates src/ inside a sandbox, so tests that execute the built CLI
// from dist/ would only ever exercise unmutated code: they are left out.
// Instrumented code is slower, so the parse-guard timing canaries get a wide
// budget, and property tests use a fixed seed so a mutant's result is
// reproducible instead of depending on which random inputs ran.
import { defineConfig, mergeConfig } from "vitest/config";
import invariants from "./vitest.invariants.config.js";

export default mergeConfig(
  invariants,
  defineConfig({
    test: {
      exclude: [
        "tests/system/**",
        "tests/perf/**",
        "tests/teml/fixtures.test.ts",
        "tests/html/fixtures.test.ts",
        "tests/cli/help.test.ts",
        "tests/sea/runtime.test.ts",
      ],
      env: {
        TEML_NESTING_PARSE_BUDGET_MS: "20000",
        TEML_FC_SEED: "20261210",
      },
    },
  }),
);

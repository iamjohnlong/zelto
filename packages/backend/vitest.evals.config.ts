import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

/**
 * The Copilot's quality tests (evals/), against real models: `pnpm eval`. Kept out of `test`,
 * since they need provider keys and take minutes.
 */
export default mergeConfig(
  // Evals mostly wait on the model, so they don't take turns with the test runs.
  { ...base, test: { ...base.test, globalSetup: [] } },
  defineConfig({
    test: {
      include: ["evals/**/*.eval.ts"],
      // One model's scenarios run one after another; models run in parallel files' order.
      fileParallelism: false,
    },
  }),
);

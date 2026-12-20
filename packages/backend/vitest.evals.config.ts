import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config";

/**
 * The Copilot's quality tests (evals/), against real models: `pnpm eval`. Kept out of `test`,
 * since they need provider keys and take minutes.
 */
export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ["evals/**/*.eval.ts"],
      // One model's scenarios run one after another; models run in parallel files' order.
      fileParallelism: false,
    },
  }),
);

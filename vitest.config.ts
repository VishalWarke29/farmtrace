import { defineConfig } from "vitest/config";

// The database tests share tables, so files run one after another.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 15_000 } });

import { defineConfig } from "vitest/config";

// The Postgres-backed test files share one test database, so they run one at a time.
export default defineConfig({ test: { fileParallelism: false } });

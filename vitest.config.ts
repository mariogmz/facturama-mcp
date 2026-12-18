import { defineConfig } from "vitest/config";
// Unit tests only. The sandbox integration test runs with `npm run test:integration`.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], exclude: ["test/integration/**", "**/node_modules/**"] } });

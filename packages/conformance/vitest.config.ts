import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) => fileURLToPath(new URL(`../${pkg}/src/index.ts`, import.meta.url));

// The conformance suite only: it needs a built server and a workerd binary (or a deployment).
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@graftweb\/rootstock-protocol$/, replacement: src("protocol") },
      { find: /^@graftweb\/rootstock-host$/, replacement: src("host") },
    ],
  },
  test: {
    include: ["suite/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});

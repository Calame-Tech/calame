import { defineConfig } from 'vitest/config';

// Root config — global coverage settings plus the list of test projects.
export default defineConfig({
  test: {
    globals: true,
    // Each package/EE module is its own vitest project so the root run
    // (`vitest run` / `vitest run --coverage`) honours per-package settings —
    // notably `packages/web` which needs the jsdom environment + jest-dom setup,
    // while the backend packages run under node. Run tests from the repo root
    // (`pnpm test` / `pnpm test:coverage`) so these globs resolve correctly.
    projects: ['packages/*', 'ee/rag-*', 'ee/sso'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      // Since Vitest 4, files no test imports only count when listed here;
      // without it the threshold below would ignore untested code.
      include: ['packages/*/src/**/*.{ts,tsx}', 'ee/*/src/**/*.{ts,tsx}', 'scripts/**/*.{js,mjs}'],
      thresholds: {
        // Ratchet floor — current real coverage is ~33% (web UI components and
        // scripts are largely untested). This guards against regressions; raise
        // it as tests are added, with 70% as the standing target.
        lines: 30,
      },
    },
  },
});

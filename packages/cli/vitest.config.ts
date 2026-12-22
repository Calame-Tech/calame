import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, '**/dist/**'],
    setupFiles: ['./src/__tests__/setup.ts'],
  },
});

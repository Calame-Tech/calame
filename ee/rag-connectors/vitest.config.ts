import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Compiled tests in dist/ are not excluded by default since Vitest 4.
    exclude: [...configDefaults.exclude, '**/dist/**'],
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    coverage: {
      provider: 'v8',
      // Electron main and renderer glue run under e2e (Playwright); unit coverage measures the
      // pure modules and the CLI.
      include: [
        'src/shared/**/*.js',
        'src/tools/**/*.js',
        'src/main/server.js',
        'src/main/relay.js',
        'cli/**/*.js',
      ],
      thresholds: { statements: 95, branches: 95, functions: 95, lines: 95 },
    },
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    coverage: {
      provider: 'v8',
      // Electron main and renderer glue run under e2e (Playwright); unit coverage measures the
      // pure modules and the CLI. src/voice (ported kyoten-voice) joins the gate module by module
      // as the daemon takes it over.
      include: [
        'src/shared/**/*.js',
        'src/tools/**/*.js',
        'src/agents/**/*.js',
        'src/daemon/**/*.js',
        'companion/bridge/**/*.js',
        'src/voice/hook.js',
        'src/voice/english.js',
        'src/voice/english-asr.js',
        'src/voice/mandarin-asr.js',
        'src/voice/vox.js',
        'src/voice/dsh*.js',
        'src/voice/writer.js',
        'hooks/**/*.js',
        'install/**/*.js',
        'src/main/folders.js',
        'src/main/readiness.js',
        'src/main/server.js',
        'src/main/relay.js',
        'src/main/voices.js',
        'src/main/summary.js',
        'src/main/companion.js',
        'cli/**/*.js',
      ],
      exclude: ['src/tools/cubism/runtime/**'],
      thresholds: { statements: 95, branches: 95, functions: 95, lines: 95 },
    },
  },
});

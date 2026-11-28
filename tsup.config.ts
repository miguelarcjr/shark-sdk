import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'index': 'src/index.ts',
    'tools/index': 'src/tools/index.ts',
    'memory/index': 'src/memory/index.ts',
    'cron/index': 'src/cron/index.ts',
    'mcp/index': 'src/mcp/index.ts',
    'adapters/index': 'src/adapters/index.ts',
    'worker/subagent-worker': 'src/worker/subagent-worker.ts'
  },
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  minify: false,
  target: 'node22',
  shims: true
});


import { defineConfig } from 'rolldown';

/**
 * Single-file Node bundle for the `aibrain` binary. The CLI has no runtime npm dependencies:
 * everything except `node:*` built-ins is bundled (workspace imports are type-only).
 */
export default defineConfig({
  input: 'src/index.ts',
  platform: 'node',
  output: {
    file: 'dist/aibrain.mjs',
    format: 'esm',
    codeSplitting: false,
    sourcemap: false,
    banner: '#!/usr/bin/env node',
  },
  external(id) {
    return id.startsWith('node:');
  },
});

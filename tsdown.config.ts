import { defineConfig } from 'tsdown'

/**
 * Bundle the runtime as a single ESM entry directly from `src/`. Declarations
 * are emitted by the preceding `tsc -b` phase into `lib/types/`; tsdown owns
 * only the runnable JavaScript and resolves the `.ts` source extensions.
 * `@deepseek-ai/*` peers and node built-ins stay external — they are provided
 * by the composing DSH application.
 */
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: false,
  clean: true,
  external: [/^@deepseek-ai\//, /^node:/, /^web-push$/],
})

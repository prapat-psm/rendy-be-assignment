import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Runs the review tests against the old `review/webhook-router.ts`. Its imports point at `../legacy/*`, which no
 * longer exist, so they are aliased to in-memory stand-ins. No database or network needed.
 */
export default defineConfig({
  resolve: {
    alias: [{ find: /^\.\.\/legacy\/(.*)$/, replacement: fileURLToPath(new URL('./tests/legacy/$1', import.meta.url)) }],
  },
  test: { root: fileURLToPath(new URL('.', import.meta.url)), include: ['tests/**/*.test.ts'] },
});

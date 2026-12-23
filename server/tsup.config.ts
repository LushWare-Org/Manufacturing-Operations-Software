/**
 * Production bundle of the monolith: every service's code (internal @mom/* packages and the
 * services' own sources) is bundled; npm dependencies stay external and are installed.
 */
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { main: 'src/main.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  sourcemap: true,
  splitting: true,
  noExternal: [/^@mom\//],
  external: [/^(?!@mom\/)[^./]/],
});

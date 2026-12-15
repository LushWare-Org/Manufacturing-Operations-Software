/**
 * Production bundles: one file per process entry point. Internal @mom/* packages
 * are bundled; npm dependencies stay external and are installed in the image.
 */
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    all: 'src/all.ts',
    main: 'src/main.ts',
    relay: 'src/relay.ts',
    consumers: 'src/consumers.main.ts',
    migrate: 'src/migrate.ts',
    maintain: 'src/maintain.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  sourcemap: true,
  splitting: true,
  noExternal: [/^@mom\//],
  external: [/^(?!@mom\/)[^./]/],
});

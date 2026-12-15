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
    migrate: 'src/migrate.ts',
    cli: 'src/cli.ts',
    consumers: 'src/consumers.main.ts',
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

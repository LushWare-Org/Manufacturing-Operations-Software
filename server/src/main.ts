/**
 * MOM monolith: all twelve services in one process on one port (default :8000).
 *
 *   pnpm --filter @mom/server dev      (watch mode; needs `docker compose up -d`)
 *   node dist/main.js                  (production bundle, see server/Dockerfile)
 *
 * Configuration: see src/config.ts and server/README.md.
 */
import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { runMonolith } from './monolith';

// Read .env before the configuration check, as each service's loadSettings would.
if (existsSync('.env')) process.loadEnvFile('.env');

await runMonolith();

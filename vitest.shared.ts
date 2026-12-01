/**
 * Shared Vitest setup: `unit` tests (*.test.ts, no infrastructure) and
 * `integration` tests (*.int.test.ts: Postgres on :5433, Kafka on :19092 from
 * docker compose). Integration files run one at a time because they reset the
 * service's test database.
 */
import { defineConfig } from 'vitest/config';

export function serviceTestConfig() {
  return defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: 'unit',
            include: ['test/**/*.test.ts'],
            exclude: ['test/**/*.int.test.ts'],
          },
        },
        {
          extends: true,
          test: {
            name: 'integration',
            include: ['test/**/*.int.test.ts'],
            fileParallelism: false,
            testTimeout: 30_000,
            hookTimeout: 60_000,
          },
        },
      ],
    },
  });
}

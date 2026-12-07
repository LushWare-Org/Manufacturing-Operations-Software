/**
 * Lint + architecture rules. The `no-restricted-imports` blocks are the service
 * boundary contracts (docs/09 §9.2): services never import each other, the
 * kernel and domain layers stay framework-free, and the browser app only uses
 * the public contracts.
 */
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const FRAMEWORKS = [
  '@nestjs/*',
  'drizzle-orm',
  'drizzle-orm/*',
  'pg',
  'fastify',
  '@confluentinc/*',
];

const restrict = (patterns, message) => ({
  'no-restricted-imports': ['error', { patterns: [{ group: patterns, message }] }],
});

export default defineConfig(
  { ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', '**/.turbo/**', 'docs/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      'no-console': 'off',
    },
  },
  {
    files: ['**/test/**', '**/testing.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: ['packages/kernel/**'],
    rules: restrict(
      [...FRAMEWORKS, 'zod', '@mom/*'],
      'The kernel depends on nothing in the platform and no frameworks.',
    ),
  },
  {
    files: ['packages/contracts/**'],
    rules: restrict([...FRAMEWORKS, '@mom/*'], 'Contracts are browser-safe: zod only.'),
  },
  {
    files: ['packages/service-kit/**'],
    rules: restrict(
      ['@mom/*-service', '@mom/*-service/*'],
      'The service kit never depends on a service.',
    ),
  },
  {
    files: ['services/organization/**'],
    rules: restrict(
      [
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/product-definition/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/resources/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/production/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/workforce/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/inventory/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/maintenance-service',
        '@mom/maintenance-service/*',
        '**/maintenance/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/maintenance/**'],
    rules: restrict(
      [
        '@mom/organization-service',
        '@mom/organization-service/*',
        '**/organization/**',
        '@mom/product-definition-service',
        '@mom/product-definition-service/*',
        '**/product-definition/**',
        '@mom/resources-service',
        '@mom/resources-service/*',
        '**/resources/**',
        '@mom/production-service',
        '@mom/production-service/*',
        '**/production/**',
        '@mom/workforce-service',
        '@mom/workforce-service/*',
        '**/workforce/**',
        '@mom/inventory-service',
        '@mom/inventory-service/*',
        '**/inventory/**',
      ],
      'Services never import each other; integrate via events and APIs.',
    ),
  },
  {
    files: ['services/*/src/domain/**'],
    rules: restrict(
      [
        ...FRAMEWORKS,
        '@mom/service-kit',
        '@mom/*-service',
        '@mom/*-service/*',
        '../infrastructure/*',
        '../api/*',
        '../application/*',
      ],
      'Domain layers are framework-free and never import other services.',
    ),
  },
  {
    files: ['apps/web/**'],
    languageOptions: { globals: { ...globals.browser } },
    rules: restrict(
      [
        ...FRAMEWORKS,
        '@mom/service-kit',
        '@mom/service-kit/*',
        '@mom/*-service',
        '@mom/*-service/*',
      ],
      'The web app talks to services over HTTP and shares only @mom/contracts.',
    ),
  },
);

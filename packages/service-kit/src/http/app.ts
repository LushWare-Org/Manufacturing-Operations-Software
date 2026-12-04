/**
 * Service application factory: every service is a NestJS app on Fastify with the
 * same cross-cutting behaviour (auth, problem+json, command bus, health, event
 * feed, audit, OpenAPI at /openapi.json and API reference at /docs).
 */
import 'reflect-metadata';
import { Module, type Provider, type Type } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { SystemClock, type Clock } from '@mom/kernel';
import { CommandBus, type ApprovalGate, type CommandDefinition } from '../commands/bus';
import { Database } from '../db/database';
import {
  CompositeAuth,
  DevIdentityProvider,
  OidcIdentityProvider,
  RemoteAccessResolver,
  SupabaseIdentityProvider,
  TemplateAccessResolver,
  type AccessResolver,
  type AuthProvider,
  type IdentityProvider,
} from '../identity/auth';
import type { ServiceSettings } from '../settings';
import { HealthController, platformController } from './platform.controller';
import { ProblemFilter } from './problem';
import { AuthGuard } from './request';
import { AUTH, BUS, CLOCK, DB, SETTINGS } from './tokens';

/** A running service application (NestJS on Fastify). */
export type ServiceApp = NestFastifyApplication;

export interface ServiceAppOptions {
  settings: ServiceSettings;
  title: string;
  /** URL segment for the service's own endpoints, e.g. "product-definition". */
  slug: string;
  /** Permission namespace, e.g. "product_definition". */
  permissionPrefix: string;
  controllers: Type[];
  commands: CommandDefinition[];
  providers?: Provider[];
  /** Injected in tests; otherwise created from settings and closed with the app. */
  db?: Database;
  clock?: Clock;
  auth?: AuthProvider;
  /** Overrides how identities become principals (organization-service: memberships). */
  accessResolver?: (db: Database) => AccessResolver;
  approvalGate?: ApprovalGate;
  /**
   * Services with plant-owned tables (restrictive site_scope RLS): the permission whose
   * plant grants scope every command transaction, e.g. "production.order.read".
   */
  sitePermission?: string;
  logger?: boolean;
}

export function identityFromSettings(settings: ServiceSettings): IdentityProvider {
  if (settings.authMode === 'oidc') {
    return new OidcIdentityProvider(
      settings.oidcIssuer ?? '',
      settings.oidcAudience,
      settings.oidcTenantClaim,
    );
  }
  if (settings.authMode === 'supabase') {
    return new SupabaseIdentityProvider({
      url: settings.supabaseUrl ?? '',
      jwtSecret: settings.supabaseJwtSecret,
    });
  }
  return new DevIdentityProvider();
}

export function accessFromSettings(settings: ServiceSettings): AccessResolver {
  return settings.accessMode === 'remote'
    ? new RemoteAccessResolver(settings.accessUrl ?? '')
    : new TemplateAccessResolver();
}

export function authFromSettings(
  settings: ServiceSettings,
  access: AccessResolver = accessFromSettings(settings),
): AuthProvider {
  return new CompositeAuth(identityFromSettings(settings), access);
}

const DOCS_HTML = (title: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><script id="api-reference" data-url="/openapi.json"></script>
<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.25.0"></script></body></html>`;

export async function createServiceApp(
  options: ServiceAppOptions,
): Promise<NestFastifyApplication> {
  const ownsDb = !options.db;
  const db = options.db ?? Database.fromSettings(options.settings);
  const clock = options.clock ?? new SystemClock();
  const auth =
    options.auth ??
    authFromSettings(
      options.settings,
      options.accessResolver ? options.accessResolver(db) : accessFromSettings(options.settings),
    );
  const bus = new CommandBus(db, {
    clock,
    approvalGate: options.approvalGate,
    sitePermission: options.sitePermission,
  }).register(...options.commands);

  @Module({
    controllers: [
      HealthController,
      platformController(options.slug, options.permissionPrefix),
      ...options.controllers,
    ],
    providers: [
      { provide: DB, useValue: db },
      { provide: BUS, useValue: bus },
      { provide: AUTH, useValue: auth },
      { provide: CLOCK, useValue: clock },
      { provide: SETTINGS, useValue: options.settings },
      ...(options.providers ?? []),
    ],
  })
  class ServiceModule {}

  const adapter = new FastifyAdapter({ trustProxy: true });
  // Accept an empty body on JSON requests (lifecycle actions like POST /items/{id}/block).
  const fastify = adapter.getInstance();
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      const error = Object.assign(new Error('Body is not valid JSON'), { statusCode: 400 });
      done(error, undefined);
    }
  });

  const app = await NestFactory.create<NestFastifyApplication>(ServiceModule, adapter, {
    logger: options.logger === false ? false : ['error', 'warn', 'log'],
    bodyParser: false,
  });
  app.useGlobalFilters(new ProblemFilter());
  app.useGlobalGuards(new AuthGuard(app.get(Reflector), auth));
  app.enableShutdownHooks();
  if (ownsDb) {
    const close = app.close.bind(app);
    app.close = async () => {
      await close();
      await db.close();
    };
  }

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle(options.title)
      .setVersion('1')
      .addBearerAuth()
      .addGlobalParameters({
        name: 'X-Organization-Id',
        in: 'header',
        required: false,
        description: 'Active organization (verified against your memberships)',
      })
      .build(),
  );
  fastify.get('/openapi.json', (_req, reply) => reply.send(document));
  fastify.get('/docs', (_req, reply) => reply.type('text/html').send(DOCS_HTML(options.title)));

  await app.init();
  return app;
}

/** Start an app built by `createServiceApp` and log where it listens. */
export async function listen(
  app: NestFastifyApplication,
  settings: ServiceSettings,
): Promise<void> {
  await app.listen({ port: settings.port, host: '0.0.0.0' });
  console.log(`${settings.serviceName} listening on :${settings.port} (docs: /docs)`);
}

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServiceApp } from '@mom/service-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGateway, routeTable } from '../src/gateway';
import { SERVICES } from '../src/services';

describe('routeTable', () => {
  const route = routeTable(SERVICES);

  it('matches by longest prefix, like Kong', () => {
    expect(route('/api/v1/production-orders/123')).toBe('production');
    expect(route('/api/v1/organization/events')).toBe('organization');
    expect(route('/api/v1/organizations')).toBe('organization');
    expect(route('/api/v1/integrations/telemetry/readings')).toBe('resources');
    expect(route('/api/v1/cost-performance/audit')).toBe('cost-performance');
    expect(route('/api/v1/unknown')).toBeUndefined();
  });

  it('rejects a prefix claimed by two services', () => {
    expect(() =>
      routeTable([
        { name: 'a', routes: ['/api/v1/x'] },
        { name: 'b', routes: ['/api/v1/x'] },
      ]),
    ).toThrow(/claimed/);
  });
});

/** A stand-in for a Nest app: only its Fastify instance is used by the gateway. */
function fakeApp(name: string, ready = true): { app: ServiceApp; fastify: FastifyInstance } {
  const fastify = Fastify();
  fastify.all('/*', async (req) => ({
    service: name,
    url: req.url,
    id: req.headers['x-request-id'],
  }));
  fastify.get('/health/ready', async (_req, reply) =>
    ready ? { status: 'ready' } : reply.code(503).send({ status: 'down' }),
  );
  fastify.get('/openapi.json', async () => ({ info: { title: name } }));
  const app = { getHttpAdapter: () => ({ getInstance: () => fastify }) } as unknown as ServiceApp;
  return { app, fastify };
}

describe('gateway', () => {
  let server: Server;
  let base: string;
  const web = mkdtempSync(join(tmpdir(), 'mom-web-'));

  beforeAll(async () => {
    writeFileSync(join(web, 'index.html'), '<html>app</html>');
    mkdirSync(join(web, 'assets'));
    writeFileSync(join(web, 'assets', 'app.js'), 'console.log(1)');
    server = await createGateway({
      services: [
        {
          name: 'organization',
          routes: ['/api/v1/me', '/api/v1/organization'],
          app: fakeApp('organization').app,
        },
        {
          name: 'production',
          routes: ['/api/v1/production'],
          app: fakeApp('production', false).app,
        },
      ],
      webDist: web,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('hands /api requests to the owning service unchanged', async () => {
    const res = await fetch(`${base}/api/v1/production-orders/7?x=1`, { method: 'POST' });
    const body = (await res.json()) as { service: string; url: string; id: string };
    expect(body.service).toBe('production');
    expect(body.url).toBe('/api/v1/production-orders/7?x=1');
    expect(body.id).toBe(res.headers.get('x-request-id'));
  });

  it('keeps an incoming X-Request-Id', async () => {
    const res = await fetch(`${base}/api/v1/me`, { headers: { 'x-request-id': 'abc' } });
    expect(((await res.json()) as { id: string }).id).toBe('abc');
    expect(res.headers.get('x-request-id')).toBe('abc');
  });

  it('answers 404 for unrouted API paths', async () => {
    const res = await fetch(`${base}/api/v1/nothing`);
    expect(res.status).toBe(404);
  });

  it('reports readiness per service', async () => {
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'unavailable',
      services: { organization: 'ready', production: 'unavailable' },
    });
    expect((await fetch(`${base}/health/live`)).status).toBe(200);
  });

  it('serves each service OpenAPI document and docs page', async () => {
    const spec = await fetch(`${base}/openapi/production.json`);
    expect(await spec.json()).toEqual({ info: { title: 'production' } });
    expect(await (await fetch(`${base}/docs/organization`)).text()).toContain(
      '/openapi/organization.json',
    );
    expect((await fetch(`${base}/docs/nope`)).status).toBe(404);
  });

  it('serves the web app with SPA fallback and no traversal', async () => {
    const asset = await fetch(`${base}/assets/app.js`);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect(asset.headers.get('content-type')).toContain('javascript');
    const deep = await fetch(`${base}/production/orders/7`);
    expect(await deep.text()).toBe('<html>app</html>');
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    const traversal = await fetch(`${base}/..%2f..%2fpackage.json`);
    expect(await traversal.text()).toBe('<html>app</html>');
  });
});

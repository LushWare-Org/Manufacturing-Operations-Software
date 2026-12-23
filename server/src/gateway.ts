/**
 * The monolith's single HTTP entry point: the in-process equivalent of the Kong gateway
 * (deploy/gateway/kong.yml) in front of the twelve service apps, plus the web app's nginx.
 *
 *   /api/...                  longest matching route prefix -> that service's app, unchanged
 *                             (strip_path: false); no match -> 404 like Kong
 *   /health/live              the process is up
 *   /health/ready             every service's own /health/ready (database reachable)
 *   /docs, /docs/<service>    API reference per service; /openapi/<service>.json its document
 *   anything else             the built web app (MOM_WEB_DIST) with SPA fallback, if configured
 *
 * Requests are handed to each app's Fastify router (`fastify.routing`, the handler Fastify's
 * own server uses), so every service keeps its own hooks, guards, parsers and error handling.
 */
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ServiceApp } from '@mom/service-kit';

export interface MountedService {
  name: string;
  routes: string[];
  app: ServiceApp;
}

/** Longest-prefix route table, matched like Kong paths (plain prefix, no segment boundary). */
export function routeTable(services: { name: string; routes: string[] }[]) {
  const entries = services
    .flatMap((s) => s.routes.map((prefix) => ({ prefix, service: s.name })))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const seen = new Map<string, string>();
  for (const e of entries) {
    const other = seen.get(e.prefix);
    if (other && other !== e.service) {
      throw new Error(`Route ${e.prefix} is claimed by both ${other} and ${e.service}`);
    }
    seen.set(e.prefix, e.service);
  }
  return (path: string): string | undefined =>
    entries.find((e) => path.startsWith(e.prefix))?.service;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
};

const html = (res: ServerResponse, body: string) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const DOCS_HTML = (title: string, url: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><script id="api-reference" data-url="${escapeHtml(url)}"></script>
<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.25.0"></script></body></html>`;

const DOCS_INDEX = (names: string[]) => `<!doctype html>
<html><head><meta charset="utf-8"><title>MOM API reference</title></head>
<body style="font-family: system-ui, sans-serif; margin: 2rem">
<h1>MOM API reference</h1><ul>
${names.map((n) => `<li><a href="/docs/${n}">${n}-service</a> (<a href="/openapi/${n}.json">openapi.json</a>)</li>`).join('\n')}
</ul></body></html>`;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** The built SPA, as apps/web/deploy/nginx.conf serves it. */
async function serveStatic(root: string, path: string, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  const base = resolve(root);
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const file = resolve(join(base, normalize(decoded)));
  const inside = file === base || file.startsWith(base + sep);
  const isFile = async (p: string) => (await stat(p).catch(() => undefined))?.isFile() ?? false;

  let target: string | undefined;
  if (inside && (await isFile(file))) target = file;
  else if (path.startsWith('/assets/')) {
    res.writeHead(404).end();
    return;
  } else target = join(base, 'index.html'); // try_files $uri /index.html

  const assets = path.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': assets ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(target)
    .on('error', () => res.destroy())
    .pipe(res);
}

export interface GatewayOptions {
  services: MountedService[];
  webDist?: string;
}

export async function createGateway(options: GatewayOptions): Promise<Server> {
  const route = routeTable(options.services);
  const byName = new Map<string, FastifyInstance>();
  for (const s of options.services) {
    const fastify = s.app.getHttpAdapter().getInstance() as FastifyInstance;
    await fastify.ready();
    byName.set(s.name, fastify);
  }
  const names = options.services.map((s) => s.name);

  const ready = async () => {
    const checks = await Promise.all(
      options.services.map(async (s) => {
        const r = await byName
          .get(s.name)!
          .inject({ method: 'GET', url: '/health/ready' })
          .catch((e: unknown) => ({ statusCode: 503, body: String(e) }));
        return [s.name, r.statusCode === 200 ? 'ready' : 'unavailable'] as const;
      }),
    );
    const all = checks.every(([, status]) => status === 'ready');
    return { status: all ? 'ready' : 'unavailable', services: Object.fromEntries(checks) };
  };

  const openapi = async (name: string) =>
    byName.get(name)!.inject({ method: 'GET', url: '/openapi.json' });

  return createServer((req, res) => {
    // Kong correlation-id plugin: generate X-Request-Id when missing and echo it downstream.
    let requestId = req.headers['x-request-id'];
    if (typeof requestId !== 'string' || requestId === '') {
      requestId = randomUUID();
      req.headers['x-request-id'] = requestId;
    }
    res.setHeader('x-request-id', requestId);

    const path = (req.url ?? '/').split('?')[0]!;
    const fail = (error: unknown) => {
      console.error('gateway request failed', error);
      if (!res.headersSent) json(res, 500, { message: 'An unexpected error occurred' });
      else res.destroy();
    };

    if (path.startsWith('/api/')) {
      const service = route(path);
      if (!service) {
        json(res, 404, { message: 'no Route matched with those values' });
        return;
      }
      byName.get(service)!.routing(req, res);
      return;
    }

    if (path === '/health/live') {
      json(res, 200, { status: 'ok' });
      return;
    }
    if (path === '/health/ready') {
      ready()
        .then((body) => json(res, body.status === 'ready' ? 200 : 503, body))
        .catch(fail);
      return;
    }
    if (path === '/docs' || path === '/docs/') {
      html(res, DOCS_INDEX(names));
      return;
    }
    const docs = /^\/docs\/([a-z-]+)\/?$/.exec(path);
    if (docs && byName.has(docs[1]!)) {
      html(res, DOCS_HTML(`${docs[1]}-service`, `/openapi/${docs[1]}.json`));
      return;
    }
    const spec = /^\/openapi\/([a-z-]+)\.json$/.exec(path);
    if (spec && byName.has(spec[1]!)) {
      openapi(spec[1]!)
        .then((r) => {
          res.writeHead(r.statusCode, { 'content-type': 'application/json; charset=utf-8' });
          res.end(r.body);
        })
        .catch(fail);
      return;
    }

    if (path.startsWith('/docs/') || path.startsWith('/openapi/')) {
      json(res, 404, { message: 'Not found' });
      return;
    }

    if (options.webDist) {
      serveStatic(options.webDist, path, req, res).catch(fail);
      return;
    }
    json(res, 404, { message: 'Not found' });
  });
}

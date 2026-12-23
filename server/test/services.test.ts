import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SERVICES } from '../src/services';

const repo = new URL('../../', import.meta.url);

/** service name -> route prefixes, from the Kong DB-less config. */
function kongRoutes(): Map<string, string[]> {
  const text = readFileSync(new URL('deploy/gateway/kong.yml', repo), 'utf8');
  const section = text
    .slice(text.indexOf('services:'), text.indexOf('\nplugins:'))
    .replace(/#.*$/gm, '');
  const routes = new Map<string, string[]>();
  for (const block of section.split(/\n {2}- name: /).slice(1)) {
    const name = block.split('\n')[0]!.trim();
    routes.set(
      name,
      [...block.matchAll(/(\/api\/v1\/[a-z/-]+)/g)].map((m) => m[1]!),
    );
  }
  return routes;
}

describe('service registry', () => {
  it('has every service in /services, once', () => {
    const dirs = readdirSync(new URL('services/', repo)).sort();
    expect(SERVICES.map((s) => s.name).sort()).toEqual(dirs);
  });

  it('routes exactly the paths Kong routes, to the same service', () => {
    const kong = kongRoutes();
    expect(kong.size).toBe(SERVICES.length);
    for (const s of SERVICES) {
      expect(s.routes.slice().sort(), s.name).toEqual(kong.get(s.name)?.slice().sort());
    }
  });

  it('runs a maintenance job for exactly the services whose all.ts does', () => {
    for (const s of SERVICES) {
      const all = readFileSync(new URL(`services/${s.name}/src/all.ts`, repo), 'utf8');
      expect(Boolean(s.maintenance), s.name).toBe(all.includes('maintenance:'));
      expect(Boolean(s.consumers), s.name).toBe(all.includes('consumers:'));
    }
  });

  it('starts organization first', () => {
    expect(SERVICES[0]!.name).toBe('organization');
  });
});

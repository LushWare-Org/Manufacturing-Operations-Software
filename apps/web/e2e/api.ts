/**
 * Stubbed service API for browser tests: answers /api/v1/** in the page, records every call,
 * and validates the shared fixtures against the public contracts, so a contract change that
 * the fixtures no longer satisfy fails here instead of silently testing stale data.
 *
 * Planning and production fixtures (fixtures/*.json) are real responses captured from the
 * services' integration tests (a scheduling run of the planning world; an order after a
 * published schedule reached production). The app shell answers are written here.
 */
import { readFileSync } from 'node:fs';
import type { Page, Request } from '@playwright/test';
import type { Gantt, ProductionScheduleDetail, ScheduleVersionDetail } from '@mom/contracts';
import { z } from 'zod';
import {
  AccessGrant,
  MyOrganization,
  NotificationPage,
  OrderOperation,
  OrderProgress,
  ProductionOrder,
  Profile,
  Site,
  WorkOrder,
  Workstation,
  WorkstationPlanningLoad,
} from '@mom/contracts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

/**
 * A fresh copy of the recorded draft schedule behind the Gantt tests (tests may change it freely).
 * Planning's views are TypeScript interfaces, not schemas, so the shape is checked by type only.
 */
export const planning = () =>
  fixture('planning') as {
    plantA: string;
    machines: { m1: string; m2: string };
    schedule: ProductionScheduleDetail;
    version: ScheduleVersionDetail;
    gantt: Gantt;
  };

/**
 * The recorded planning world (fixtures/planning-world.json): the ids of its records and the
 * real response of every URL template in fixtures/planning-urls.json, captured by the planning
 * integration suite (CAPTURE_BROWSER_FIXTURES, see services/planning/test/planning.int.test.ts).
 */
export interface PlanningWorld {
  ids: Record<string, string>;
  responses: Record<string, { status: number; body: any }>;
}
export const planningWorld = (): PlanningWorld => fixture('planning-world');
/** The recorded workforce world (fixtures/workforce-world.json): an employee and every GET of
 * the employee page, recorded from the workforce integration test. */
export const workforceWorld = (): PlanningWorld => fixture('workforce-world');
/** The recorded product definition world (fixtures/definition-world.json): a network routing
 * with parallel branches and a BOM line with an alternative, recorded from the product
 * definition integration test. */
export const definitionWorld = (): PlanningWorld => fixture('definition-world');
/** The recorded cost & performance world (fixtures/cost-performance-world.json): costed orders,
 * an OEE day, allocation, adjustments (one posted by finance), periods and insights, recorded from
 * the cost-performance integration test. */
export const costPerformanceWorld = (): PlanningWorld => fixture('cost-performance-world');
/** A fresh copy of the captured production order, validated against the contracts. */
export function production() {
  const raw = fixture('production');
  return {
    plantA: raw.plantA as string,
    order: ProductionOrder.parse(raw.order),
    progress: OrderProgress.parse(raw.progress),
    operations: z.array(OrderOperation).parse(raw.operations),
    workOrders: z.array(WorkOrder).parse(raw.workOrders),
  };
}

/** A workstation with planning's bookings over its capacity (recorded from resources). */
export function resourcesFixture() {
  const raw = fixture('resources');
  return {
    plantA: raw.plantA as string,
    workstation: Workstation.parse(raw.workstation),
    planningLoad: WorkstationPlanningLoad.parse(raw.planningLoad),
  };
}

export const ORG = '01a25800-0000-7000-8000-000000000001';
const USER = '01a25800-0000-7000-8000-000000000002';
const STAMP = '2026-12-01T00:00:00.000Z';
/** The browser's clock in every test: shortly after the recorded planning week begins. */
export const NOW = '2026-12-09T09:00:00.000Z';

function shell(plantIds: string[]) {
  return {
    profile: Profile.parse({
      id: USER,
      email: 'planner@example.test',
      full_name: 'Pat Planner',
      phone: null,
      avatar_path: null,
      avatar_url: null,
      locale: 'en-GB',
      time_zone: 'UTC',
      preferences: {},
      status: 'active',
      created_at: STAMP,
      updated_at: STAMP,
    }),
    organizations: z.array(MyOrganization).parse([
      {
        id: ORG,
        code: 'ACME',
        name: 'Acme Manufacturing',
        status: 'active',
        membership_status: 'active',
        roles: ['owner'],
      },
    ]),
    access: AccessGrant.parse({
      organization_id: ORG,
      user_id: USER,
      member_id: USER,
      roles: ['owner'],
      permissions: ['*'],
      site_permissions: {},
    }),
    sites: z.array(Site).parse(
      plantIds.map((id, i) => ({
        id,
        code: `P${i + 1}`,
        name: `Plant ${i + 1}`,
        site_type: 'plant',
        time_zone: 'UTC',
        status: 'active',
        description: null,
        email: null,
        phone: null,
        address: {
          address_line_1: null,
          address_line_2: null,
          city: null,
          state_or_province: null,
          postal_code: null,
          country_code: null,
        },
        allowed_actions: ['deactivate'],
        version: 1,
        created_at: STAMP,
        updated_at: STAMP,
      })),
    ),
    notifications: NotificationPage.parse({ items: [], next_cursor: null, unread_count: 0 }),
  };
}

export interface Call {
  method: string;
  path: string;
  search: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

type Handler = (call: Call, request: Request) => unknown;

/** Wrap a body with a status other than 200. */
export const status = (code: number, body: unknown) => ({ __status: code, body });

export class StubApi {
  readonly calls: Call[] = [];
  /** Requests no handler answered (they get a 404 problem). */
  readonly unmatched: string[] = [];
  /** Planning GETs the recorded world has no response for (as templates, ids as `{name}`). */
  readonly missing: string[] = [];
  private readonly handlers: { method: string; path: string | RegExp; fn: Handler }[] = [];

  constructor(plantIds: string[]) {
    const s = shell(plantIds);
    this.on('GET', '/api/v1/me', () => s.profile);
    this.on('GET', '/api/v1/me/organizations', () => s.organizations);
    this.on('GET', '/api/v1/me/access', () => s.access);
    this.on('GET', '/api/v1/me/notifications', () => s.notifications);
    this.on('GET', '/api/v1/sites', () => s.sites);
  }

  /** Register (or override: the latest registration wins) a handler for an exact path or regex. */
  on(method: string, path: string | RegExp, fn: Handler): this {
    this.handlers.unshift({ method, path, fn });
    return this;
  }

  /**
   * Answer planning GETs from the recorded world: the request, with the world's ids written
   * back as `{name}`, must be one of the recorded templates.
   */
  replay(world: PlanningWorld, base = '/api/v1/planning', paths?: readonly string[]): this {
    const names = Object.entries(world.ids).sort(([, a], [, b]) => b.length - a.length);
    // `base` and `paths` are plain paths (letters, digits, '/', '-'): no regex escaping needed.
    // `paths` limits the replay to those first segments under `base` (others keep their stubs).
    const prefix = new RegExp(`^${base}/${paths ? `(?:${paths.join('|')})(?:[/?]|$)` : ''}`);
    return this.on('GET', prefix, (call) => {
      let template = `${call.path.slice(base.length)}${call.search.size ? `?${call.search}` : ''}`;
      for (const [name, id] of names) template = template.split(id).join(`{${name}}`);
      const hit = world.responses[template];
      if (!hit) {
        if (!this.missing.includes(template)) this.missing.push(template);
        return status(404, {
          type: 'about:blank',
          title: 'Not recorded',
          status: 404,
          code: 'NOT_FOUND',
        });
      }
      return hit.status === 200 ? hit.body : status(hit.status, hit.body);
    });
  }

  /** Calls to `method` whose path matches. */
  find(method: string, path: string | RegExp): Call[] {
    return this.calls.filter(
      (c) =>
        c.method === method && (typeof path === 'string' ? c.path === path : path.test(c.path)),
    );
  }

  /** Sign in (dev mode) with the organization chosen, then answer the API from the handlers. */
  async install(page: Page, options: { now?: string; siteId?: string } = {}): Promise<void> {
    // A fixed "now" keeps date-relative requests (report ranges) and labels reproducible.
    await page.clock.setFixedTime(new Date(options.now ?? NOW));
    await page.addInitScript(
      ({ org, site }) => {
        localStorage.setItem(
          'mom.session',
          JSON.stringify({
            mode: 'dev',
            user: { id: null, name: 'Pat Planner', email: 'planner@example.test' },
            accessToken: null,
            refreshToken: null,
            expiresAt: null,
            organizationId: org,
            siteId: site,
          }),
        );
      },
      { org: ORG, site: options.siteId ?? '' },
    );
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const raw = request.postData();
      const call: Call = {
        method: request.method(),
        path: url.pathname,
        search: url.searchParams,
        body: raw ? JSON.parse(raw) : undefined,
        headers: request.headers(),
      };
      this.calls.push(call);
      const handler = this.handlers.find(
        (h) =>
          h.method === call.method &&
          (typeof h.path === 'string' ? h.path === call.path : h.path.test(call.path)),
      );
      if (!handler) {
        this.unmatched.push(`${call.method} ${call.path}${url.search}`);
        await route.fulfill({
          status: 404,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'about:blank',
            title: 'Not stubbed',
            status: 404,
            code: 'NOT_FOUND',
          }),
        });
        return;
      }
      const answer = handler.fn(call, request) as { __status?: number; body?: unknown };
      const wrapped = answer && typeof answer === 'object' && '__status' in answer;
      await route.fulfill({
        status: wrapped ? answer.__status! : 200,
        contentType: 'application/json',
        body: JSON.stringify(wrapped ? answer.body : answer),
      });
    });
  }
}

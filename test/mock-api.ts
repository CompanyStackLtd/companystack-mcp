/**
 * A small stand-in for https://api.companystack.co.uk used by the tests.
 *
 * Keys:  cs_test (Starter: everything works), cs_free (Free: Starter endpoints
 * answer 403 plan_upgrade_required), cs_limited (every call answers 429 with
 * Retry-After: 17), cs_flaky (the first data call answers 503, then works).
 * cs_full (Free, and its one list is used: POST /lists/default answers 403
 * list_limit_reached with suggested_list_id 42).
 * cs_broke (pay as you go with no credits left: Starter endpoints answer 402
 * insufficient_credits). Every 200 carries X-CompanyStack-Usage.
 * No key → 401. Company 99999999 → 404.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface MockApi {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

const FREE_PATHS = [/^\/company\/search$/, /^\/company\/[A-Z0-9]{8}$/, /^\/lists(\/|$)/];

const profile = (n: string) => ({
  company_number: n, company_name: 'TESCO PLC', company_status: 'active', company_type: 'Public Limited Company',
  date_of_creation: '1947-11-27', registered_office_address: 'TESCO HOUSE, SHIRE PARK, KESTREL WAY, WELWYN GARDEN CITY, AL7 1GA',
  sic_codes: [{ code: '47110', description: 'Retail sale in non-specialised stores with food, beverages or tobacco predominating' }],
  data_freshness: { last_updated: '2026-09-29', source: 'bulk_import' },
});

function route(method: string, path: string, query: Record<string, string>, body: any): [number, unknown] {
  let m: RegExpMatchArray | null;
  if (method === 'GET' && path === '/company/search') {
    return [200, { total: 1, total_capped: false, limit: Number(query.limit ?? 20), offset: Number(query.offset ?? 0), query: query.q, results: [profile('00445790')] }];
  }
  if (method === 'GET' && (m = path.match(/^\/company\/([A-Z0-9]{8})$/))) {
    if (m[1] === '99999999') return [404, { error: 'Company not found', company_number: m[1] }];
    return [200, profile(m[1])];
  }
  if (method === 'GET' && (m = path.match(/^\/officers\/company\/([A-Z0-9]{8})$/))) {
    return [200, { company_number: m[1], total_results: 1, active_count: 1, resigned_count: 0, items: [{ name: 'SMITH, Jane', officer_role: 'director', appointed_on: '2019-05-01', resigned_on: null }] }];
  }
  if (method === 'GET' && (m = path.match(/^\/psc\/company\/([A-Z0-9]{8})$/))) {
    return [200, { company_number: m[1], total: 1, active: 1, items: [{ name: 'Example Holdings Ltd', kind: 'corporate-entity-person-with-significant-control', natures_of_control: ['ownership-of-shares-75-to-100-percent'] }] }];
  }
  if (method === 'GET' && (m = path.match(/^\/filings\/company\/([A-Z0-9]{8})$/))) {
    return [200, { company_number: m[1], total_count: 1, items_returned: 1, category_filter: query.category ?? 'all', limit: Number(query.limit ?? 25), offset: Number(query.offset ?? 0), items: [{ category: 'accounts', description: 'accounts-with-accounts-type-group', filing_date: '2026-06-01' }] }];
  }
  if (method === 'GET' && (m = path.match(/^\/financials\/([A-Z0-9]{8})\/history$/))) {
    return [200, { company_number: m[1], currency: 'GBP', periods_available: 1, periods: [{ balance_sheet_date: '2025-06-30', turnover: null, net_assets: -23918, cash_at_bank: 45150 }], trends: {}, signals: [{ code: 'NEGATIVE_NET_ASSETS', severity: 'negative' }] }];
  }
  if (method === 'GET' && (m = path.match(/^\/intelligence\/health\/([A-Z0-9]{8})$/))) {
    return [200, { company_number: m[1], overall_score: 85, grade: 'A', risk_level: 'very_low', dimensions: [] }];
  }
  if (method === 'POST' && path === '/kyb/check') {
    if (body?.company_number === '99999999') {
      return [404, { check_id: 'kyb_000000000000000000000000', company_number: '99999999', outcome: 'fail', reason_codes: ['COMPANY_NOT_FOUND'] }];
    }
    return [200, { check_id: 'kyb_3f9a1c0d5e7b2a4c6d8e0f12', company_number: body?.company_number, outcome: 'pass', reason_codes: [], reference: body?.reference ?? null }];
  }
  if (method === 'GET' && path === '/kyb/checks') {
    return [200, { data: [], has_more: false, next_cursor: null }];
  }
  if (method === 'GET' && path === '/changes') {
    return [200, { data: [{ id: 'chg_1', company_number: '16955876', change_type: 'added' }], next_cursor: 'eyJ2IjoxfQ', has_more: false }];
  }
  if (method === 'GET' && (m = path.match(/^\/officers\/person\/([^/]+)\/appointments$/))) {
    return [200, {
      search_name: decodeURIComponent(m[1]), total_appointments: 2, active_appointments: 1, resigned_appointments: 1, companies_count: 2,
      companies: [
        { company_number: '00445790', company_name: 'TESCO PLC', company_status: 'active', sic_code: '47110', positions: [{ officer_role: 'director', appointed_on: '2019-05-01', resigned_on: null, active: true }] },
        { company_number: '06450847', company_name: 'CLUB FREE SPIRIT LIMITED', company_status: 'active', sic_code: '79120', positions: [{ officer_role: 'secretary', appointed_on: '2010-01-01', resigned_on: '2012-01-01', active: false }] },
      ],
    }];
  }
  if (method === 'GET' && path === '/lists') {
    return [200, { lists: [{ id: 42, name: 'My clients', purpose: 'clients' }], plan: { api: 'starter' } }];
  }
  if (method === 'POST' && path === '/lists') {
    if (body?.name === 'Taken') return [409, { error: 'You already have a list called "Taken". Choose another name.', code: 'list_name_taken', field: 'name' }];
    return [201, { list: { id: 43, name: body?.name, purpose: body?.purpose ?? 'other', monitor: body?.monitor ?? true, is_default: false }, limits: { lists: 25 }, usage: { lists_used: 2 } }];
  }
  if (method === 'POST' && path === '/lists/default') {
    return [201, { list: { id: 7, name: 'My watchlist', purpose: 'other', monitor: true, is_default: true }, created: true }];
  }
  if ((m = path.match(/^\/lists\/(\d+)\/items$/))) {
    if (m[1] !== '42' && m[1] !== '7') return [404, { error: 'List not found. It may have been deleted, or it is private to the person who made it.', code: 'list_not_found' }];
    if (method === 'GET') return [200, { list_id: 42, total: 1, matching: 1, items: [{ company_number: '00445790', company_name: 'TESCO PLC' }] }];
    if (method === 'POST') {
      const numbers = (body?.items ?? []).map((i: any) => i.company_number);
      return [201, { added: numbers, updated: [], already_on_list: [], not_found: [], over_limit: [], companies_used: numbers.length, companies_limit: 100 }];
    }
  }
  return [404, { error: 'Not found', docs: '/docs' }];
}

export async function startMockApi(): Promise<MockApi> {
  const requests: RecordedRequest[] = [];
  let flakyServed = false;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = undefined;
    if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
    const query = Object.fromEntries(url.searchParams);
    requests.push({ method: req.method ?? 'GET', path: url.pathname, query, headers: req.headers, body });

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };

    const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? (req.headers['x-api-key'] as string | undefined);
    if (!auth) return send(401, { error: 'Authentication required', hint: 'Include your API key as: Authorization: Bearer cs_xxx', docs: '/docs' });
    if (!['cs_test', 'cs_free', 'cs_limited', 'cs_flaky', 'cs_full', 'cs_broke'].includes(auth)) return send(401, { error: 'Invalid or revoked API key' });
    if (auth === 'cs_limited') {
      return send(429, { error: 'Rate limit exceeded', code: 'rate_limited', plan: 'free', limit: 30, window: 'minute', retry_after_seconds: 17, upgrade_url: 'https://companystack.co.uk/pricing?product=api' }, { 'Retry-After': '17' });
    }
    if (auth === 'cs_flaky' && !flakyServed) {
      flakyServed = true;
      return send(503, { error: 'Companies House is not responding right now. Please try again shortly.', code: 'upstream_unavailable', retryable: true }, { 'Retry-After': '1' });
    }
    if (auth === 'cs_full' && req.method === 'POST' && url.pathname === '/lists/default') {
      return send(403, { error: 'Your plan includes 1 list. Add the company to "My clients" instead, or upgrade for more lists.', code: 'list_limit_reached', limit: 1, used: 1, suggested_list_id: 42, upgrade_url: 'https://companystack.co.uk/pricing?product=api' });
    }
    if ((auth === 'cs_free' || auth === 'cs_full') && !FREE_PATHS.some((p) => p.test(url.pathname))) {
      return send(403, { error: 'This endpoint needs the Starter API plan or above', code: 'plan_upgrade_required', product: 'api', current_plan: 'free', required_plan: 'starter', upgrade_url: 'https://companystack.co.uk/pricing?product=api' });
    }
    if (auth === 'cs_broke' && !FREE_PATHS.some((p) => p.test(url.pathname))) {
      return send(402, { error: 'Not enough prepaid credits for this call', code: 'insufficient_credits', manage_url: 'https://companystack.co.uk/dashboard/billing' });
    }
    const [status, payload] = route(req.method ?? 'GET', url.pathname, query, body);
    send(status, payload, status === 200 ? { 'X-CompanyStack-Usage': 'calls=12; cost_pence=14; plan=payg' } : {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

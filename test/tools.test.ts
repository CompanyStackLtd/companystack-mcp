import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createCompanyStackServer, TOOL_NAMES } from '../src/index.js';
import { companyProfileCard, parseUsageHeader } from '../src/tools.js';
import { startMockApi, type MockApi } from './mock-api.js';

let api: MockApi;

async function connect(apiKey: string | undefined) {
  const server = createCompanyStackServer({ apiKey: apiKey ?? '', baseUrl: api.url, maxRetryWaitSeconds: 2 });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };
const text = (r: unknown) => ((r as ToolResult).content[0]?.text ?? '');
const lastRequest = () => api.requests[api.requests.length - 1];

before(async () => { api = await startMockApi(); });
after(async () => { await api.close(); });

describe('tool list', () => {
  it('exposes every tool with a precise description and annotations', async () => {
    const client = await connect('cs_test');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    assert.match(byName.get_financial_history.description!, /GBP/);
    assert.match(byName.get_financial_history.description!, /not pence and not thousands/);
    assert.match(byName.get_health_score.description!, /0 to 100/);
    assert.match(byName.get_health_score.description!, /NOT a credit rating/);
    assert.match(byName.run_kyb_check.description!, /^WARNING: every call counts against the API key's request quota/);
    assert.equal(byName.run_kyb_check.annotations?.readOnlyHint, false);
    assert.equal(byName.get_company.annotations?.readOnlyHint, true);
    for (const tool of tools) {
      assert.ok((tool.description ?? '').length > 80, `${tool.name} has a substantive description`);
      assert.match(tool.description!, /(Free|Starter) API plan/, `${tool.name} states its plan`);
      assert.equal(typeof tool.annotations?.openWorldHint, 'boolean');
    }
    // Every tool advertises an output schema (structuredContent comes back with each result)
    for (const tool of tools) assert.equal((tool.outputSchema as { type?: string } | undefined)?.type, 'object', `${tool.name} has an outputSchema`);
    // Since ace8594b the search covers the whole officers register through Companies House
    assert.match(byName.get_officer_appointments.description!, /whole Companies House register of officers is searched/);
    assert.match(byName.get_officer_appointments.description!, /share a name/);
    assert.match(byName.search_companies.description!, /offset is not applied/);
    // Parameter descriptions reach the JSON Schema the model sees
    const props = (byName.get_company.inputSchema as { properties: Record<string, { description?: string }> }).properties;
    assert.match(props.company_number.description ?? '', /Companies House company number/);
    await client.close();
  });
});

describe('tool calls map to the API', () => {
  it('search_companies sends q, filters and paging', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'search_companies', arguments: { query: 'tesco', postcode: 'AL7', limit: 5 } });
    assert.equal((r as ToolResult).isError, undefined);
    assert.match(text(r), /TESCO PLC/);
    // Compact JSON for the model, the same object as structuredContent
    assert.equal(text(r), JSON.stringify(JSON.parse(text(r))));
    assert.doesNotMatch(text(r), /\n/);
    assert.deepEqual((r as ToolResult).structuredContent, JSON.parse(text(r)));
    const req = lastRequest();
    assert.equal(req.path, '/company/search');
    assert.deepEqual(req.query, { q: 'tesco', postcode: 'AL7', limit: '5', offset: '0' });
    assert.equal(req.headers.authorization, 'Bearer cs_test');
    assert.match(String(req.headers['user-agent']), /^companystack-mcp\//);
    await client.close();
  });

  it('search_companies needs at least one criterion', async () => {
    const client = await connect('cs_test');
    const before = api.requests.length;
    const r = await client.callTool({ name: 'search_companies', arguments: {} });
    assert.equal((r as ToolResult).isError, true);
    assert.equal(api.requests.length, before, 'no API call made');
    await client.close();
  });

  it('normalises company numbers and hits the right endpoint for each read tool', async () => {
    const client = await connect('cs_test');
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['get_company', { company_number: '445790' }, '/company/00445790'],
      ['get_officers', { company_number: 'sc123456' }, '/officers/company/SC123456'],
      ['get_officer_appointments', { name: 'SMITH, Jane' }, '/officers/person/SMITH%2C%20Jane/appointments'],
      ['get_persons_with_significant_control', { company_number: '00445790' }, '/psc/company/00445790'],
      ['get_filing_history', { company_number: '00445790', category: 'accounts' }, '/filings/company/00445790'],
      ['get_financial_history', { company_number: '06450847' }, '/financials/06450847/history'],
      ['get_health_score', { company_number: '06450847' }, '/intelligence/health/06450847'],
      ['list_kyb_checks', { outcome: 'refer' }, '/kyb/checks'],
      ['get_changes', { types: ['added', 'dissolved'], company_numbers: ['445790'] }, '/changes'],
      ['get_lists', {}, '/lists'],
      ['get_list_companies', { list_id: 42, search: 'tesco' }, '/lists/42/items'],
    ];
    for (const [name, args, path] of cases) {
      const r = await client.callTool({ name, arguments: args });
      assert.equal((r as ToolResult).isError, undefined, `${name}: ${text(r)}`);
      assert.equal(lastRequest().path, path, name);
    }
    assert.equal(api.requests.find((q) => q.path === '/filings/company/00445790')?.query.category, 'accounts');
    const changes = api.requests.filter((q) => q.path === '/changes').at(-1)!;
    assert.equal(changes.query.types, 'added,dissolved');
    assert.equal(changes.query.companies, '00445790');
    assert.equal(api.requests.filter((q) => q.path === '/lists/42/items').at(-1)!.query.q, 'tesco');
    await client.close();
  });

  it('run_kyb_check POSTs the request body', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'run_kyb_check', arguments: { company_number: '445790', expected_name: 'Tesco PLC', reference: 'client-1' } });
    assert.match(text(r), /"outcome":"pass"/);
    const req = lastRequest();
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/kyb/check');
    assert.deepEqual(req.body, { company_number: '00445790', expected_name: 'Tesco PLC', reference: 'client-1' });
    await client.close();
  });

  it('a KYB check for a company not on the register is a result, not an error', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'run_kyb_check', arguments: { company_number: '99999999' } });
    assert.equal((r as ToolResult).isError, undefined);
    assert.match(text(r), /COMPANY_NOT_FOUND/);
    await client.close();
  });

  it('add_companies_to_list POSTs items with method api', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'add_companies_to_list', arguments: { list_id: 42, companies: [{ company_number: '445790', tags: ['VIP'] }] } });
    assert.match(text(r), /"added"/);
    assert.equal(lastRequest().path, '/lists/42/items');
    assert.deepEqual(lastRequest().body, { items: [{ company_number: '00445790', tags: ['VIP'] }], method: 'api' });
    assert.equal((r as ToolResult).structuredContent?.list_id, 42);
    await client.close();
  });

  it('add_companies_to_list without list_id uses (and creates) the default list', async () => {
    const client = await connect('cs_test');
    const before = api.requests.length;
    const r = await client.callTool({ name: 'add_companies_to_list', arguments: { companies: [{ company_number: '00445790' }] } });
    assert.equal((r as ToolResult).isError, undefined, text(r));
    const made = api.requests.slice(before).map((q) => `${q.method} ${q.path}`);
    assert.deepEqual(made, ['POST /lists/default', 'POST /lists/7/items']);
    assert.match(text(r), /^Added to the default list "My watchlist" \(list_id 7, created just now\)\./);
    assert.deepEqual((r as ToolResult).structuredContent?.added, ['00445790']);
    await client.close();
  });

  it('add_companies_to_list without list_id names the list to use when the plan has no room for a default list', async () => {
    const client = await connect('cs_full');
    const r = await client.callTool({ name: 'add_companies_to_list', arguments: { companies: [{ company_number: '00445790' }] } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /list_limit_reached/);
    assert.match(text(r), /call add_companies_to_list again with list_id 42/);
    await client.close();
  });

  it('create_list POSTs /lists and returns the new list id', async () => {
    const client = await connect('cs_free');
    const r = await client.callTool({ name: 'create_list', arguments: { name: 'Suppliers', purpose: 'suppliers' } });
    assert.equal((r as ToolResult).isError, undefined, text(r));
    assert.equal(lastRequest().method, 'POST');
    assert.equal(lastRequest().path, '/lists');
    assert.deepEqual(lastRequest().body, { name: 'Suppliers', purpose: 'suppliers' });
    assert.equal(((r as ToolResult).structuredContent?.list as { id: number }).id, 43);
    const taken = await client.callTool({ name: 'create_list', arguments: { name: 'Taken' } });
    assert.equal((taken as ToolResult).isError, true);
    assert.match(text(taken), /Conflict \(409\)/);
    await client.close();
  });

  it('get_officer_appointments returns appointments grouped by company (Starter)', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'get_officer_appointments', arguments: { name: 'SMITH, Jane', limit: 10 } });
    assert.equal((r as ToolResult).isError, undefined, text(r));
    assert.equal(lastRequest().query.limit, '10');
    assert.equal((r as ToolResult).structuredContent?.companies_count, 2);
    const free = await connect('cs_free');
    const gated = await free.callTool({ name: 'get_officer_appointments', arguments: { name: 'SMITH, Jane' } });
    assert.equal((gated as ToolResult).isError, true);
    assert.match(text(gated), /starter API plan/);
    await client.close();
    await free.close();
  });

  it('rejects invalid arguments before calling the API', async () => {
    const client = await connect('cs_test');
    const before = api.requests.length;
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: 'not a number!' } });
    assert.equal((r as ToolResult).isError, true);
    assert.equal(api.requests.length, before);
    await client.close();
  });
});

describe('errors are actionable', () => {
  it('401 explains how to set COMPANYSTACK_API_KEY', async () => {
    const client = await connect(undefined);
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /COMPANYSTACK_API_KEY/);
    assert.match(text(r), /companystack\.co\.uk\/signup/);
    await client.close();
  });

  it('403 plan_upgrade_required passes on the upgrade_url', async () => {
    const client = await connect('cs_free');
    const ok = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((ok as ToolResult).isError, undefined, 'profiles work on Free');
    const r = await client.callTool({ name: 'get_health_score', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /starter API plan/);
    assert.match(text(r), /https:\/\/companystack\.co\.uk\/pricing\?product=api/);
    await client.close();
  });

  it('402 insufficient_credits says nothing was charged and where to buy credits', async () => {
    const client = await connect('cs_broke');
    const r = await client.callTool({ name: 'get_officers', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /402 insufficient_credits/);
    assert.match(text(r), /https:\/\/companystack\.co\.uk\/dashboard\/billing/);
    await client.close();
  });

  it('passes the usage header back as result metadata', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } }) as ToolResult & { _meta?: Record<string, unknown> };
    assert.deepEqual(r._meta?.['uk.co.companystack/usage'], { calls: 12, cost_pence: 14, plan: 'payg' });
    await client.close();
  });

  it('builds a company profile display card that links back and carries the attribution', () => {
    const card = companyProfileCard({ company_number: '00445790', company_name: 'TESCO PLC', company_status: 'active', date_of_creation: '1947-11-27' });
    assert.equal(card?.type, 'company_profile');
    assert.equal(card?.$schema, 'https://companystack.co.uk/schemas/cards/v1.json');
    assert.match(card?.attribution.affiliation ?? '', /not affiliated with or endorsed by Companies House/);
    assert.deepEqual(parseUsageHeader('calls=3; plan=free'), { calls: 3, plan: 'free' });
    assert.equal(parseUsageHeader(null), null);
  });

  it('429 says how long to wait (Retry-After)', async () => {
    const client = await connect('cs_limited');
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /Retry after 17 seconds/);
    assert.match(text(r), /per-minute limit of 30 requests/);
    await client.close();
  });

  it('404 suggests searching', async () => {
    const client = await connect('cs_test');
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '99999999' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /Not found \(404\): Company not found/);
    await client.close();
  });

  it('retries a 503 on a read and then succeeds', async () => {
    const client = await connect('cs_flaky');
    const before = api.requests.length;
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, undefined, text(r));
    assert.equal(api.requests.length - before, 2);
    await client.close();
  });

  it('reports an unreachable API', async () => {
    const server = createCompanyStackServer({ apiKey: 'cs_test', baseUrl: 'http://127.0.0.1:9', maxRetries: 0 });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(ct);
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /Could not reach the CompanyStack API/);
    await client.close();
  });
});

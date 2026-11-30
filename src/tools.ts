/**
 * CompanyStack MCP tools — transport-agnostic definitions.
 *
 * Every tool is a thin, typed wrapper over one CompanyStack REST endpoint
 * (https://api.companystack.co.uk, OpenAPI at /openapi.json). The caller
 * supplies an ApiRequester, so the same tools run:
 *   - in the npm package (@companystack/mcp), over fetch with COMPANYSTACK_API_KEY;
 *   - inside the data API at /mcp, dispatched in-process with the caller's key.
 *
 * This file must stay self-contained: it imports only the MCP SDK (v2) and
 * `z` from ./zod.js, a one-line shim each host provides (zod >= 4.2, which
 * carries .describe() text into the JSON Schema the model sees).
 * apps/data-api/src/mcp/tools.ts is a byte-identical copy kept in sync by
 * `node scripts/generate-sdks/sync-mcp-tools.mjs`; a test fails if they drift.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from './zod.js';

export interface ApiRequest {
  method: 'GET' | 'POST';
  /** Path on the API, starting with "/" (no query string). */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /**
   * Sent as Idempotency-Key with a write (toolCallKey): the same tool call sent again is carried out once, and the API
   * can keep it through an outage and carry it out later.
   */
  idempotencyKey?: string;
}

export interface ApiResponse {
  status: number;
  headers: { get(name: string): string | null };
  /** Parsed JSON body, or the raw text when the body is not JSON. */
  body: unknown;
}

export type ApiRequester = (req: ApiRequest) => Promise<ApiResponse>;

/** JSON with its object keys in order, so the same arguments always give the same text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The JSON-RPC id of the tool call being handled (the MCP SDK's handler context), or undefined. */
export function requestIdOf(ctx: unknown): string | number | undefined {
  const id = (ctx as { mcpReq?: { id?: unknown } } | undefined)?.mcpReq?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

/**
 * The Idempotency-Key of a tool call's write: a SHA-256 of the JSON-RPC request id, the tool, the step (a tool that
 * writes twice names each) and the arguments, as mcp-<48 hex>. A tool call the client sends again (the same request,
 * after a dropped connection) gets the same key, so the API carries it out once and answers the repeat from the first
 * answer; while CompanyStack is down the API keeps it and carries it out when it is back. Keys starting mcp- live an
 * hour on the API, because clients number their requests afresh in each session. No request id, no key.
 */
export async function toolCallKey(requestId: string | number | undefined, tool: string, step: string, args: unknown): Promise<string | undefined> {
  if (requestId === undefined) return undefined;
  const text = canonicalJson([typeof requestId, String(requestId), tool, step, args ?? null]);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `mcp-${hex.slice(0, 48)}`;
}

export const SERVER_INSTRUCTIONS =
  'CompanyStack gives read access to UK company data from Companies House: company profiles, officers (directors and secretaries of companies; designated members and members of LLPs; general and limited partners of limited partnerships when Companies House lists them), ' +
  'persons with significant control (PSCs, the beneficial-ownership register), filing history, financial figures parsed from filed ' +
  'accounts, a rules-based health score, a KYB (know your business) check, a register change feed and your saved company lists. ' +
  'Start with search_companies to find a company number (8 characters, e.g. 00445790 or SC586124), then call the other tools with it. ' +
  'Check that a search result is the company the user means (name, status, incorporation date) before relying on it. ' +
  'Money values are whole units of the reporting currency (normally GBP, i.e. pounds, not pence or thousands). ' +
  'Which tools work depends on the API plan of the key in use: search, company profiles and lists are on the Free plan; ' +
  'the other tools need Starter or above (the Free plan can also include a small number of get_accounts and get_health_score calls a day). ' +
  'An account with prepaid credits can also call the tools its plan does not include: each call that succeeds uses 1, 3 or 5 credits, ' +
  'a call that fails uses none, and an insufficient_credits error means the balance is too low and nothing was charged. ' +
  'A plan error includes an upgrade_url; a rate-limit error says how many seconds to wait. ' +
  'An answer limited by the plan may carry an upgrade_prompt: pass its offer to the user once, briefly, and carry on with the data you have. ' +
  'Results are compact JSON (also returned as structuredContent). ' +
  'The data is a copy of public registers and can be incomplete or out of date: it supports, and does not replace, professional judgement. ' +
  'Accounts figures and register details are the company\'s own filings, shown as filed: CompanyStack does not audit or verify them. ' +
  'CompanyStack is not affiliated with or endorsed by Companies House. Contains public sector information licensed under the Open Government Licence v3.0.';

/** Hard cap on the text returned to the model from one call. */
const MAX_TEXT = 100_000;

const PLAN_FREE = 'Available on the Free API plan and above.';
const PLAN_STARTER = 'Needs the Starter API plan or above (a Free key gets a plan_upgrade_required error with an upgrade_url).';
const PLAN_STARTER_PREVIEW = 'Needs the Starter API plan or above. The Free plan can include a small number of calls a day to get_accounts and get_health_score together: ' +
  'a preview_limit_reached error means they are used for today (they reset at 00:00 UTC), and plan_upgrade_required means the Free plan has none.';

const companyNumber = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{1,8}$/, 'A company number is up to 8 letters and digits, e.g. 00445790 or SC586124')
  .describe('Companies House company number: 8 characters, e.g. "00445790" (Tesco PLC), "SC586124" (Scotland), "NI012345", "OC301234" (LLP). Shorter all-digit numbers are left-padded with zeros. Find it with search_companies.');

/**
 * Normalise as the API does (apps/data-api/src/lib/company-number.ts normaliseOrKeep, written out here so this file
 * stays self-contained): 445790 -> 00445790, SC1234 -> SC001234, OC1 -> OC000001; an 8-character number and anything
 * that is not a company number are only trimmed and upper-cased.
 */
export function normaliseCompanyNumber(value: string): string {
  const s = String(value ?? '').trim().toUpperCase();
  if (/^\d{1,8}$/.test(s)) return s.padStart(8, '0');
  const m = /^([A-Z]{2})(\d{1,6})$/.exec(s);
  return m ? m[1] + m[2].padStart(6, '0') : s;
}

const seg = (value: string | number) => encodeURIComponent(String(value));

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function textResult(text: string, isError = false): CallToolResult {
  const clipped = text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n\n[Truncated: the response was ${text.length.toLocaleString('en-GB')} characters. Ask for fewer results (limit) or a narrower filter.]`
    : text;
  return isError ? { content: [{ type: 'text', text: clipped }], isError: true } : { content: [{ type: 'text', text: clipped }] };
}

/**
 * Turn a non-2xx API response into an error the model can act on:
 * what went wrong, and what to do next (upgrade link, seconds to wait, fix the input).
 */
export function describeApiError(res: ApiResponse): string {
  const text = describeApiErrorBase(res);
  // The API's own advice on what to do (key refusals, caps): shown when it adds something to the sentence above
  const hint = asRecord(res.body).hint;
  return typeof hint === 'string' && hint && !text.includes(hint) ? `${text} ${hint}` : text;
}

function describeApiErrorBase(res: ApiResponse): string {
  const body = asRecord(res.body);
  const message = typeof body.error === 'string' ? body.error : typeof res.body === 'string' && res.body ? res.body.slice(0, 300) : '';
  const code = typeof body.code === 'string' ? body.code : '';
  const upgradeUrl = typeof body.upgrade_url === 'string' ? body.upgrade_url : '';

  switch (res.status) {
    case 400: {
      const details = Array.isArray(body.details)
        ? body.details.map((d) => { const r = asRecord(d); return `${r.field ?? 'input'}: ${r.message ?? ''}`; }).join('; ')
        : typeof body.field === 'string' ? `${body.field}` : '';
      return `CompanyStack rejected the input (400): ${message || 'validation error'}${details ? ` (${details})` : ''}. Correct the arguments and try again.`;
    }
    case 401:
      return `CompanyStack API key missing or not accepted (401): ${message || 'authentication required'}. ` +
        'Set COMPANYSTACK_API_KEY to a key that starts with cs_ (sign up free at https://companystack.co.uk/signup?product=api, then create a key on the API keys page, https://companystack.co.uk/dashboard/keys).';
    case 403: {
      if (code === 'plan_upgrade_required') {
        const required = typeof body.required_plan === 'string' ? body.required_plan : 'a higher';
        const current = typeof body.current_plan === 'string' ? body.current_plan : 'unknown';
        return `This needs the ${required} API plan; the key in use is on the ${current} plan (403 plan_upgrade_required). ` +
          `Tell the user they can upgrade at ${upgradeUrl || 'https://companystack.co.uk/pricing?product=api'}. Do not retry.`;
      }
      return `CompanyStack refused the request (403${code ? ` ${code}` : ''}): ${message || 'forbidden'}.` +
        (upgradeUrl ? ` Upgrade or manage the plan at ${upgradeUrl}.` : '') + ' Do not retry unchanged.';
    }
    case 402: {
      const manage = typeof body.manage_url === 'string' ? body.manage_url : 'https://companystack.co.uk/dashboard/usage';
      // Prepaid credits used up: nothing was charged, and the call works again after a top-up
      if (code === 'insufficient_credits') {
        const billing = typeof body.manage_url === 'string' ? body.manage_url : 'https://companystack.co.uk/dashboard/billing';
        return `${message || 'Not enough prepaid credits for this call'} (402 insufficient_credits). Tell the user they can buy credits at ${billing}. Do not retry until they have.`;
      }
      return `${message || 'Monthly spending cap reached'} (402${code ? ` ${code}` : ''}). Tell the user they can raise the cap at ${manage}. Do not retry until they have.`;
    }
    case 404:
      return `Not found (404): ${message || 'no matching record'}. Check the company number with search_companies.`;
    case 409:
      return `Conflict (409): ${message || 'the request conflicts with the current state'}.`;
    case 429: {
      if (code === 'preview_limit_reached') {
        const limit = typeof body.limit === 'number' ? `${body.limit} ` : '';
        return `The Free plan's ${limit}calls a day to the accounts and health score tools are used for today (429 preview_limit_reached). They reset at 00:00 UTC. ` +
          `Tell the user that Starter and above have no separate limit: ${upgradeUrl || 'https://companystack.co.uk/pricing?product=api'}. Do not retry today.`;
      }
      const header = Number(res.headers.get('retry-after'));
      const retry = Number.isFinite(header) && header > 0 ? header : Number(body.retry_after_seconds) || 60;
      const window = body.window === 'day' ? 'daily' : 'per-minute';
      const limit = typeof body.limit === 'number' ? ` of ${body.limit} requests` : '';
      return `Rate limit reached (429): the ${window} limit${limit} on this API key is used up. Retry after ${retry} seconds (Retry-After: ${retry}).` +
        (body.window === 'day' ? ' The daily limit resets at 00:00 UTC.' : '') +
        (upgradeUrl ? ` Higher limits: ${upgradeUrl}.` : '');
    }
    case 502:
    case 503:
    case 504: {
      // A write CompanyStack kept during an outage (the request journal): it will be carried out, so it must not be sent
      // again as a new call, which would carry it out twice
      if (res.headers.get('x-request-journaled') === 'true') {
        return `CompanyStack has received this request and will carry it out shortly (${res.status}: it was kept safely during a brief outage). ` +
          'Do not call this tool again for the same action, or it may be done twice. In a minute or two, check the result with get_lists, ' +
          'get_list_companies or list_kyb_checks.';
      }
      const retry = Number(res.headers.get('retry-after')) || 30;
      return `CompanyStack or Companies House is temporarily unavailable (${res.status}): ${message || 'upstream error'}. Try again in about ${retry} seconds.`;
    }
    default:
      return `CompanyStack returned HTTP ${res.status}${message ? `: ${message}` : ''}.`;
  }
}

/**
 * A successful result: compact JSON text for the model (pretty-printing costs
 * about 28% more tokens for nothing), and the same object as structuredContent
 * for clients that read the tool's outputSchema.
 */
function jsonResult(body: unknown, note?: string, card?: Card | null, usage?: Record<string, string | number> | null): CallToolResult {
  const json = typeof body === 'string' ? body : JSON.stringify(body);
  const result = textResult(note ? `${note}\n\n${json}` : json);
  const structured = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : { value: body };
  // The display card rides in structuredContent only (the model already has the JSON text), under `card`
  const content = card ? { ...structured, card } : structured;
  return { ...result, structuredContent: content, ...(usage ? { _meta: { [USAGE_META_KEY]: usage } } : {}) };
}

/** Result _meta key for the caller's usage this month (the API's X-CompanyStack-Usage header, when it sends one). */
export const USAGE_META_KEY = 'uk.co.companystack/usage';

/** `calls=12; cost_pence=14; plan=payg` → { calls: 12, cost_pence: 14, plan: 'payg' }; null when absent or unreadable. */
export function parseUsageHeader(value: string | null): Record<string, string | number> | null {
  if (!value) return null;
  const out: Record<string, string | number> = {};
  for (const part of value.split(';').slice(0, 20)) {
    const m = /^\s*([a-z_]{1,32})=([A-Za-z0-9_.-]{1,40})\s*$/.exec(part);
    if (!m) continue;
    out[m[1]] = /^\d+$/.test(m[2]) ? Number(m[2]) : m[2];
  }
  return Object.keys(out).length ? out : null;
}

async function request(api: ApiRequester, req: ApiRequest): Promise<ApiResponse | CallToolResult> {
  try {
    return await api(req);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return textResult(`Could not reach the CompanyStack API: ${reason}. Check the network connection and try again.`, true);
  }
}

const isToolResult = (value: ApiResponse | CallToolResult): value is CallToolResult => 'content' in value;
const ok = (res: ApiResponse) => res.status >= 200 && res.status < 300;

/**
 * The hosted server (api.companystack.co.uk/mcp) adds `upgrade_prompt` to an answer the caller's plan limits:
 * what the full answer holds, the plan that has it, its price from the live catalogue and the upgrade link
 * (apps/data-api/src/mcp/upgrade-prompt.ts). Its `message` is shown to the model; the object is returned as
 * structuredContent. Answers without one are unchanged.
 */
function upgradePromptOf(body: unknown): Record<string, unknown> | null {
  const prompt = asRecord(asRecord(body).upgrade_prompt);
  return typeof prompt.message === 'string' && prompt.message ? prompt : null;
}

async function call(api: ApiRequester, req: ApiRequest, note?: string, cardOf?: (body: unknown) => Card | null): Promise<CallToolResult> {
  const res = await request(api, req);
  if (isToolResult(res)) return res;
  const prompt = upgradePromptOf(res.body);
  if (!ok(res)) {
    // A KYB check for a company that is not on the register is still a result (outcome fail / COMPANY_NOT_FOUND)
    const body = asRecord(res.body);
    if (!(res.status === 404 && typeof body.check_id === 'string')) {
      if (!prompt) return textResult(describeApiError(res), true);
      // An informational prompt (ChatGPT) replaces the API's own "upgrade at …" sentence
      const refused = prompt.replaces_error === true
        ? `CompanyStack did not return this (${res.status}${typeof body.code === 'string' ? ` ${body.code}` : ''}). ${String(prompt.message)} Do not retry unchanged.`
        : `${describeApiError(res)}\n\n${prompt.message}`;
      // Errors skip outputSchema validation, so the refusal can carry the prompt as structured content too
      return {
        ...textResult(refused, true),
        structuredContent: { code: typeof body.code === 'string' ? body.code : null, upgrade_prompt: prompt },
      };
    }
  }
  const promptNote = prompt ? String(prompt.message) : undefined;
  let card: Card | null = null;
  if (cardOf && ok(res)) { try { card = cardOf(res.body); } catch { card = null; } }
  return jsonResult(res.body, note && promptNote ? `${note}\n\n${promptNote}` : note ?? promptNote, card, parseUsageHeader(res.headers.get('x-companystack-usage')));
}


// ── Display cards (CompanyStack card format v1, https://companystack.co.uk/schemas/cards/v1.json) ──
// Built from the API answer and returned beside it as structuredContent.card, for clients and CompanyStack Elements
// that draw a card instead of reading JSON. Every card links back to the matching page on companystack.co.uk.
// Officers cards carry names, roles and dates only: never a date of birth, nationality or address.

export const CARD_SCHEMA_URL = 'https://companystack.co.uk/schemas/cards/v1.json';
const SITE = 'https://companystack.co.uk';
const REGISTER = 'https://find-and-update.company-information.service.gov.uk/company/';

export interface Card {
  $schema: typeof CARD_SCHEMA_URL;
  version: 1;
  type: 'company_profile' | 'officers' | 'accounts_summary' | 'filing_deadlines' | 'search_results';
  title?: string;
  as_of?: string;
  powered_by: { text: string; url: string };
  attribution: { text: string; licence: string; licence_url: string; affiliation: string };
  data: Record<string, unknown>;
}

const ATTRIBUTION = {
  text: 'Companies House data via CompanyStack',
  licence: 'Contains public sector information licensed under the Open Government Licence v3.0.',
  licence_url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
  affiliation: 'CompanyStack is not affiliated with or endorsed by Companies House.',
};

const STATUS_LABELS: Record<string, string> = {
  active: 'Active', dissolved: 'Dissolved', liquidation: 'In liquidation', administration: 'In administration',
  receivership: 'In receivership', 'voluntary-arrangement': 'Voluntary arrangement', 'insolvency-proceedings': 'Insolvency proceedings',
  'converted-closed': 'Converted or closed', closed: 'Closed', open: 'Open', registered: 'Registered', removed: 'Removed',
};
const CLOSED_STATUSES = new Set(['dissolved', 'converted-closed', 'closed', 'removed']);

function statusSlug(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase().replace(/[\s_]+/g, '-') : 'unknown';
}
export function statusLabel(slugValue: string): string {
  return STATUS_LABELS[slugValue] ?? (slugValue === 'unknown' ? 'Unknown' : slugValue.charAt(0).toUpperCase() + slugValue.slice(1).replace(/-/g, ' '));
}
function isoDate(v: unknown): string | null {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
}
function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function money(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function deadline(v: unknown): Record<string, unknown> | null {
  const r = asRecord(v);
  if (!Object.keys(r).length) return null;
  const out: Record<string, unknown> = {};
  if ('next_due' in r) out.next_due = isoDate(r.next_due);
  if (typeof r.overdue === 'boolean') out.overdue = r.overdue;
  if ('last_made_up_to' in r) out.last_made_up_to = isoDate(r.last_made_up_to);
  return out;
}
function card(type: Card['type'], url: string, data: Record<string, unknown>, title?: string | null, asOf?: string | null): Card {
  return {
    $schema: CARD_SCHEMA_URL, version: 1, type,
    ...(title ? { title: title.slice(0, 200) } : {}),
    ...(asOf ? { as_of: asOf } : {}),
    powered_by: { text: 'Powered by CompanyStack', url },
    attribution: ATTRIBUTION,
    data,
  };
}
const companyUrl = (n: string, tab = '') => `${SITE}/company/${encodeURIComponent(n)}${tab}`;

export function companyProfileCard(body: unknown): Card | null {
  const b = asRecord(body);
  const number = text(b.company_number);
  const name = text(b.company_name);
  if (!number || !name) return null;
  const status = statusSlug(b.company_status);
  const sic = Array.isArray(b.sic_codes) ? b.sic_codes.slice(0, 4).map((s) => {
    const r = asRecord(s);
    return typeof s === 'string' ? { code: s } : { code: String(r.code ?? ''), description: text(r.description) };
  }).filter((s) => s.code) : [];
  const office = text(b.registered_office_address);
  const freshness = asRecord(b.data_freshness);
  return card('company_profile', companyUrl(number), {
    company_number: number, company_name: name, company_status: status, status_label: statusLabel(status),
    active: status === 'active', closed: CLOSED_STATUSES.has(status),
    company_type: text(b.company_type), incorporated_on: isoDate(b.date_of_creation), dissolved_on: isoDate(b.dissolution_date),
    registered_office: office ? { full: office, registrar_default: !!b.registrar_default_address } : null,
    sic_codes: sic, accounts: deadline(b.accounts), confirmation_statement: deadline(b.confirmation_statement),
    register_url: REGISTER + encodeURIComponent(number),
  }, null, isoDate(freshness.register_date ?? freshness.as_of ?? b.data_freshness));
}

export function officersCard(body: unknown, companyNumber: string): Card | null {
  const b = asRecord(body);
  const number = text(b.company_number) ?? companyNumber;
  const items = Array.isArray(b.items) ? b.items : [];
  const officers = items.slice(0, 100).map((o) => {
    const r = asRecord(o);
    const role = text(r.officer_role) ?? '';
    return {
      name: text(r.name) ?? 'Name not given',
      role: role || undefined,
      role_label: role ? role.charAt(0).toUpperCase() + role.slice(1).replace(/-/g, ' ') : 'Officer',
      kind: /^corporate/.test(role) ? 'corporate' : 'person',
      appointed_on: isoDate(r.appointed_on),
      resigned_on: isoDate(r.resigned_on),
    };
  });
  return card('officers', companyUrl(number, '#officers'), {
    company_number: number, officers,
    ...(typeof b.active_count === 'number' ? { active_count: b.active_count } : {}),
    ...(typeof b.resigned_count === 'number' ? { resigned_count: b.resigned_count } : {}),
    truncated: items.length > 100 || (typeof b.total_results === 'number' && b.total_results > officers.length),
  });
}

export function accountsSummaryCard(body: unknown): Card | null {
  const b = asRecord(body);
  const number = text(b.company_number);
  if (!number) return null;
  const all = (Array.isArray(b.periods) ? b.periods : []).map(asRecord)
    .filter((p) => isoDate(p.balance_sheet_date))
    .sort((x, y) => String(y.balance_sheet_date).localeCompare(String(x.balance_sheet_date)));
  const periods = all.slice(0, 10).map((p) => ({
    period_end: isoDate(p.balance_sheet_date), period_start: isoDate(p.period_start), accounts_type: text(p.accounts_type),
    turnover: money(p.turnover), profit_after_tax: money(p.profit_after_tax), net_assets: money(p.net_assets),
    total_assets: money(p.total_assets), cash: money(p.cash_at_bank), current_liabilities: money(p.current_liabilities),
    employees: typeof p.num_employees === 'number' ? Math.round(p.num_employees) : null,
  }));
  const currency = typeof b.currency === 'string' && /^[A-Z]{3}$/.test(b.currency) ? b.currency : 'GBP';
  return card('accounts_summary', companyUrl(number, '#accounts'), {
    company_number: number, ...(text(b.company_name) ? { company_name: text(b.company_name) } : {}),
    currency, periods, more_periods: all.length > 10,
  });
}

export function searchResultsCard(body: unknown, query: string): Card | null {
  const b = asRecord(body);
  const rows = Array.isArray(b.results) ? b.results : [];
  const results = rows.slice(0, 50).map(asRecord).filter((r) => text(r.company_number) && text(r.company_name)).map((r) => {
    const number = String(r.company_number);
    const status = statusSlug(r.company_status);
    const office = text(r.registered_office_address) ?? '';
    const postcode = /([A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2})\s*$/i.exec(office.replace(/,?\s*(United Kingdom|England|Wales|Scotland|Northern Ireland)$/i, ''))?.[1] ?? null;
    return {
      company_number: number, company_name: String(r.company_name), company_status: status, status_label: statusLabel(status),
      company_type: text(r.company_type), postcode: postcode ? postcode.toUpperCase() : null,
      incorporated_on: isoDate(r.date_of_creation), url: companyUrl(number),
    };
  });
  const q = query.slice(0, 200);
  return card('search_results', `${SITE}/search?q=${encodeURIComponent(q)}`, {
    query: q, total: typeof b.total === 'number' ? b.total : null, results,
  });
}

export function filingDeadlinesCard(body: unknown): Card | null {
  const b = asRecord(body);
  const rows = Array.isArray(b.data) ? b.data : Array.isArray(b.items) ? b.items : Array.isArray(b.watchlist) ? b.watchlist : [];
  const companies = rows.slice(0, 25).map(asRecord).filter((r) => text(r.company_number)).map((r) => {
    const status = statusSlug(r.company_status);
    const due = isoDate(r.accounts_next_due);
    return {
      company_number: String(r.company_number), company_name: text(r.current_name) ?? text(r.company_name) ?? String(r.company_number),
      status_label: statusLabel(status), closed: CLOSED_STATUSES.has(status),
      accounts: due ? { next_due: due, overdue: !CLOSED_STATUSES.has(status) && due < new Date().toISOString().slice(0, 10) } : null,
    };
  });
  return card('filing_deadlines', `${SITE}/dashboard/watchlist`, { companies }, 'Filing deadlines on your watchlist');
}

// ── Output schemas ──────────────────────────────────────────────────
// The main fields of each response, advertised as outputSchema and returned as
// structuredContent. Every field is optional and every object is loose (other
// fields pass through), so an API response that adds or omits a field is never
// turned into a validation error: the API stays the source of truth.
const str = () => z.string().nullish();
const num = () => z.number().nullish();
const bool = () => z.boolean().nullish();
const list = () => z.array(z.unknown()).nullish();
const obj = z.looseObject;

const companyOut = obj({
  company_number: str(), company_name: str(), company_status: str(), company_type: str(), date_of_creation: str(),
  dissolution_date: str(), registered_office_address: z.unknown().optional(), sic_codes: list(),
  accounts: z.unknown().optional(), confirmation_statement: z.unknown().optional(), data_freshness: z.unknown().optional(),
});
const listOut = obj({ id: num(), name: str(), purpose: str(), monitor: bool(), is_default: bool() });

const OUT = {
  search_companies: obj({ total: num(), total_capped: bool(), limit: num(), offset: num(), query: str(), results: z.array(companyOut).nullish() }),
  get_company: companyOut,
  get_officers: obj({ company_number: str(), total_results: num(), active_count: num(), resigned_count: num(), items: list() }),
  get_officer_appointments: obj({
    search_name: str(), total_appointments: num(), active_appointments: num(), resigned_appointments: num(), companies_count: num(),
    companies: z.array(obj({ company_number: str(), company_name: str(), company_status: str(), positions: list() })).nullish(),
    people: list(), people_matched: num(), people_truncated: bool(), people_unavailable: num(), other_names_found: list(),
  }),
  get_persons_with_significant_control: obj({ company_number: str(), total: num(), active: num(), items: list() }),
  get_shareholders: obj({
    company_number: str(), status: str(), notice: str(), display: str(), display_reasons: list(), heading: str(), totals_note: str(),
    display_note: str(), as_at: str(), confirmed_to: str(),
    total_shares: num(), votes_known: bool(), holder_count: num(), top3_pct: num(), classes: list(), limited: bool(),
    percentages_withheld: bool(), percentages_note: str(), worked_out_notes: list(), movements: list(),
    holders: list(), by_class: list(), pending: list(), discrepancies: list(), discrepancy_count: num(), queued: bool(),
    retry_after_seconds: num(), upgrade_url: str(), code: str(), message: str(),
  }),
  get_filing_history: obj({ company_number: str(), total_count: num(), items_returned: num(), items: list() }),
  get_financial_history: obj({ company_number: str(), company_name: str(), currency: str(), periods_available: num(), periods: list(), trends: z.unknown().optional(), signals: list() }),
  get_health_score: obj({ company_number: str(), company_name: str(), overall_score: num(), grade: str(), risk_level: str(), not_rated: z.unknown().optional(), dimensions: list(), red_flags: list(), positive_signals: list() }),
  run_kyb_check: obj({ check_id: str(), company_number: str(), outcome: str(), summary: z.unknown().optional(), reason_codes: list(), warnings: list(), checks: z.unknown().optional() }),
  list_kyb_checks: obj({ data: list(), has_more: bool(), next_cursor: str() }),
  get_changes: obj({ data: list(), has_more: bool(), next_cursor: str() }),
  get_lists: obj({ lists: z.array(listOut).nullish(), limits: z.unknown().optional(), usage: z.unknown().optional() }),
  create_list: obj({ list: listOut.nullish(), limits: z.unknown().optional(), usage: z.unknown().optional() }),
  get_list_companies: obj({ list_id: num(), total: num(), matching: num(), limit: num(), offset: num(), items: list() }),
  new_company_check: obj({
    level: str(), eligible: bool(), company_number: str(), company_name: str(), company_status: str(), incorporation_date: str(),
    age: z.unknown().optional(), eligibility: z.unknown().optional(), shared_address: z.unknown().optional(), directors: z.unknown().optional(),
    ownership: z.unknown().optional(), first_shareholders: z.unknown().optional(), sanctions: z.unknown().optional(),
    filing_deadlines: z.unknown().optional(), first_accounts_due: str(), confirmation_statement_due: str(), plan: z.unknown().optional(), upgrade: z.unknown().optional(),
  }),
  new_companies: obj({
    date_range: z.unknown().optional(), newest_date_held: str(), total: num(), count: num(), has_more: bool(), next_offset: num(),
    results: list(), directors_not_read: num(), plan: z.unknown().optional(), upgrade: z.unknown().optional(), notice: str(),
  }),
  get_accounts: obj({
    company_number: str(), basis: str(), bases: z.unknown().optional(), accounts: list(), total: num(), years_available: num(), history_limited_to: num(),
  }),
  screen_companies: obj({
    total: num(), total_capped: bool(), basis: str(), basis_code: str(), filters_applied: list(), notes: list(), results: list(),
    limit: num(), offset: num(), sort: str(), order: str(),
  }),
  screen_sanctions: obj({
    company_number: str(), company_name: str(), verdict: str(), verdict_label: str(), summary: str(), screened_at: str(),
    lists: list(), lists_screened: list(), lists_not_screened: list(), subjects: list(), not_screened: list(), matches: list(), ruled_out: list(),
  }),
  creditor_pack: obj({
    applies: bool(), level: str(), company_number: str(), company_name: str(), company_status: str(), situation: z.unknown().optional(), headline: str(),
    procedure: z.unknown().optional(), trouble_since: str(), events: list(), deadlines: list(), practitioners: list(), controllers: z.unknown().optional(),
    charges: z.unknown().optional(), steps: list(), not_included: list(), disclaimer: str(), notice: str(), message: str(), plan: z.unknown().optional(), upgrade: z.unknown().optional(),
  }),
  payment_risk: obj({
    applies: bool(), level: str(), company_number: str(), company_name: str(), company_status: str(), situation: z.unknown().optional(), dormant: bool(),
    headline: str(), patterns: list(), checked: z.unknown().optional(), accounts_quality: z.unknown().optional(), disclaimer: str(), notice: str(), dormant_note: str(), message: str(),
    plan: z.unknown().optional(), upgrade: z.unknown().optional(), reported_payment_practices: z.unknown().optional(),
  }),
  add_companies_to_list: obj({
    list_id: num(), added: list(), updated: list(), already_on_list: list(), not_found: list(), over_limit: list(),
    companies_used: num(), companies_limit: num(), message: str(),
  }),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/** Register every CompanyStack tool on an MCP server. */
/**
 * Tools that exist only while their switch is on (the API answers 404 otherwise): the hosted server leaves
 * them out of tools/list until then (src/mcp/route.ts). Each names its platform setting and switch
 * (share_registers.show: the Shareholders results).
 */
export const SWITCHED_TOOLS: Readonly<Record<string, string>> = {
  get_shareholders: 'share_registers.show',
  new_company_check: 'new_companies.check',
  new_companies: 'new_companies.feed',
  creditor_pack: 'report_series.creditor_pack',
  payment_risk: 'report_series.can_they_pay',
};

/** `omit`: tool names not to register (the hosted server passes the switched-off tools). */
export function registerCompanyStackTools(server: McpServer, api: ApiRequester, opts: { omit?: readonly string[] } = {}): void {
  const omit = new Set(opts.omit ?? []);
  server.registerTool('search_companies', {
    title: 'Search UK companies',
    description:
      'Search the Companies House register of UK companies (as held by CompanyStack) by name and/or filters, to find company numbers. ' +
      'query is matched as whole words against the company name (full-text; not prefix or fuzzy matching). Results are ranked, but the company ' +
      'the user means is not always first: check company_name, company_status and date_of_creation before relying on a result, and if it is missing, ' +
      'search again with the fuller registered name (e.g. "greggs plc" rather than "greggs"). ' +
      'Give at least one of query, status, sic_code, postcode or town; filters combine with AND. ' +
      'Returns total (a count, capped for very broad filters), and results with company_number, company_name, company_status, company_type, ' +
      'date_of_creation, registered_office_address, sic_codes, accounts and confirmation-statement due dates, and data_freshness. ' +
      `${PLAN_FREE} On the Free plan only the first page is available: at most 10 results, and offset is not applied (the response shows offset 0 and paging_limited: true), ` +
      'so do not page with a Free key; narrow the search with filters instead. Paid plans return up to 100 results per page and page with offset.',
    inputSchema: z.object({
      query: z.string().trim().min(2).max(200).optional().describe('Words in the company name, e.g. "tesco" or "acme widgets". At least 2 characters.'),
      status: z.string().trim().max(40).optional().describe('Company status to match, e.g. "active", "dissolved", "liquidation" (case-insensitive substring match).'),
      sic_code: z.string().trim().regex(/^\d{4,5}$/).optional().describe('Exact 5-digit UK SIC 2007 code, e.g. "62020" (IT consultancy). Matches any of the company\'s SIC codes.'),
      postcode: z.string().trim().max(8).optional().describe('Registered office postcode or its start, e.g. "EC2", "M1" or "LS1 4AP".'),
      town: z.string().trim().max(60).optional().describe('Registered office post town, e.g. "LEEDS" (case-insensitive substring match).'),
      limit: z.number().int().min(1).max(100).default(20).describe('Results per page, 1–100 (default 20; Free plan capped at 10).'),
      offset: z.number().int().min(0).max(10_000).default(0).describe('Results to skip, for paging. Paid plans only: the Free plan returns only the first page whatever the offset.'),
    }),
    outputSchema: OUT.search_companies,
    annotations: { title: 'Search UK companies', ...READ_ONLY },
  }, async ({ query, status, sic_code, postcode, town, limit, offset }) => {
    if (!query && !status && !sic_code && !postcode && !town) {
      return textResult('Give at least one of query, status, sic_code, postcode or town.', true);
    }
    return call(api, { method: 'GET', path: '/company/search', query: { q: query, status, sic: sic_code, postcode, town, limit, offset } });
  });

  server.registerTool('get_company', {
    title: 'Company profile',
    description:
      'Get one UK company\'s register profile by company number: name, status (active, dissolved, liquidation…), company type, ' +
      'incorporation date (date_of_creation), registered office address, SIC codes with descriptions, accounts (category, last made up to, next due, overdue), ' +
      'confirmation statement (next due, overdue), mortgage/charge counts, previous names, and data_freshness (date of the underlying register data). ' +
      `${PLAN_FREE}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_company,
    annotations: { title: 'Company profile', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/company/${seg(normaliseCompanyNumber(company_number))}` }));

  server.registerTool('get_officers', {
    title: 'Company officers',
    description:
      'List a company\'s officers — current and resigned directors and secretaries, or an LLP\'s designated members and members, or a limited partnership\'s general and limited partners — from Companies House (cached for up to 24 hours). For an LLP, call them designated members and members, never directors; designated members carry the LLP\'s filing duties. ' +
      'Returns total_results, active_count, resigned_count and items with officer_id, name, officer_role, appointed_on, resigned_on (null if current), ' +
      'nationality, occupation, country_of_residence, date_of_birth (month and year only, as Companies House publishes) and correspondence address. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_officers,
    annotations: { title: 'Company officers', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/officers/company/${seg(normaliseCompanyNumber(company_number))}` }));

  server.registerTool('get_officer_appointments', {
    title: 'A person\'s other appointments',
    description:
      'Find the company appointments (director, secretary, LLP member) held by people of a given name, grouped by company, ' +
      'with current and resigned positions. Use it to see which other companies a director is involved in: pass the name as get_officers ' +
      'returned it (e.g. "SMITH, Jane Elizabeth"). The whole Companies House register of officers is searched; people whose name holds every word ' +
      'given (in any order) are kept, and the appointments of up to 5 of them are read. Different people can share a name: each position carries ' +
      'officer_id and officer_name, and `people` lists each person with their month and year of birth. Tell the user which person each appointment ' +
      'belongs to, and match the date of birth against get_officers before treating two appointments as the same person. ' +
      'people_truncated is true when more people matched than were read; people_unavailable counts people who could not be read just now; ' +
      'other_names_found lists names the search found that do not hold every word given (often Companies House\'s own spelling): call again with one of them. ' +
      'Returns search_name, total_appointments, active_appointments, resigned_appointments, companies_count, companies (company_number, company_name, ' +
      'company_status, sic_code, positions with officer_id, officer_name, officer_role, appointed_on, resigned_on and active), people, people_matched, ' +
      'people_truncated, people_unavailable and other_names_found. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      name: z.string().trim().min(2).max(100).describe('The person\'s name as Companies House records it, e.g. "SMITH, Jane Elizabeth" (from get_officers). 2 to 100 characters.'),
      limit: z.number().int().min(1).max(200).default(50).describe('Appointments to return, 1–200 (default 50), current ones first.'),
    }),
    outputSchema: OUT.get_officer_appointments,
    annotations: { title: 'A person\'s other appointments', ...READ_ONLY },
  }, async ({ name, limit }) => call(api, { method: 'GET', path: `/officers/person/${seg(name)}/appointments`, query: { limit } }));

  server.registerTool('get_persons_with_significant_control', {
    title: 'Persons with significant control (beneficial owners)',
    description:
      'List the persons with significant control (PSCs) registered for a company — the UK beneficial-ownership register: individuals, ' +
      'corporate entities and legal persons who own or control it. Returns total, active (not ceased) and items with name, kind ' +
      '(e.g. individual-person-with-significant-control, corporate-entity-person-with-significant-control), natures_of_control ' +
      '(e.g. ownership-of-shares-75-to-100-percent, voting-rights-25-to-50-percent, right-to-appoint-and-remove-directors), ' +
      'nationality, country_of_residence, notified_on, ceased_on and address. From CompanyStack\'s copy of the PSC register. ' +
      'An empty list does not mean nobody owns the company: it may have filed a PSC statement instead (for example that it knows of no registrable person), ' +
      'which the REST endpoint GET /psc/company/{number}/statements returns in words with its date; a statement that is not about a person is not a PSC. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_persons_with_significant_control,
    annotations: { title: 'Persons with significant control', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/psc/company/${seg(normaliseCompanyNumber(company_number))}` }));

  if (!omit.has('get_shareholders')) {
  server.registerTool('get_shareholders', {
    title: 'Shareholders (cap table)',
    description:
      'Who holds a company\'s shares: the cap table rebuilt from the documents the company filed at Companies House (subscribers on ' +
      'incorporation, shareholder lists in annual returns and confirmation statements, returns of allotment and other capital forms). ' +
      'Returns each holder with shares and % by class and across all classes (holders), % of votes where every class\'s voting rights ' +
      'are filed, as_at (the date of the shareholder list used), confirmed_to, and links to the filings. Every list is checked against a ' +
      'filed statement of capital: display is fact, as_filed (the latest shareholder list as the company filed it: quote it as ' +
      '"as filed on" its date, with heading and totals_note when present) or withheld (no shareholder list on record; display_note ' +
      'says why when the company has no shareholders by its nature), and discrepancies lists where the company\'s filings disagree. This is a reconstruction from public ' +
      'filings; the company\'s own register of members is the legal record, so say so when quoting it. status "building" means the first ' +
      'reconstruction is running: call again after retry_after_seconds. Free keys get the top three holders, holder_count and ' +
      'top3_pct; every paid plan (Starter, Business and Enterprise) gets everything. An LLP, limited partnership or Scottish partnership has no share capital: ' +
      'the answer is status "not_applicable" with a message, so do not call again. ' + `${PLAN_FREE}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_shareholders,
    annotations: { title: 'Shareholders', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/company/${seg(normaliseCompanyNumber(company_number))}/shareholders` }));
  }

  server.registerTool('get_filing_history', {
    title: 'Filing history',
    description:
      'A company\'s Companies House filing history, newest first (cached for up to 24 hours). Each item has transaction_id, category (e.g. accounts, ' +
      'confirmation-statement, officers, mortgage), subcategory, description, filing_date, action_date, paper_filed and pages. ' +
      'Returns total_count, items_returned and a page of items. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      company_number: companyNumber,
      category: z.enum(['accounts', 'annual-return', 'confirmation-statement', 'incorporation', 'officers', 'mortgage', 'resolution', 'capital'])
        .optional().describe('Only filings in this category.'),
      limit: z.number().int().min(1).max(100).default(25).describe('Filings per page, 1–100 (default 25).'),
      offset: z.number().int().min(0).default(0).describe('Filings to skip for paging.'),
    }),
    outputSchema: OUT.get_filing_history,
    annotations: { title: 'Filing history', ...READ_ONLY },
  }, async ({ company_number, category, limit, offset }) =>
    call(api, { method: 'GET', path: `/filings/company/${seg(normaliseCompanyNumber(company_number))}`, query: { category, limit, offset } }));

  server.registerTool('get_financial_history', {
    title: 'Financial history from filed accounts',
    description:
      'Financial figures read by software from the accounts a company filed at Companies House (iXBRL data tags, or OCR of PDF and paper filings), one entry per accounts period (newest first): ' +
      'turnover, gross_profit, operating_profit, profit_before_tax, profit_after_tax, total_assets, current_assets, cash_at_bank, debtors, ' +
      'current_liabilities, total_liabilities, net_assets, num_employees; ratios (current_ratio, cash_ratio, gearing, net_margin_pct, turnover_per_employee); ' +
      'per-metric trends (change_pct, cagr_pct, direction) and signals (e.g. NEGATIVE_NET_ASSETS, CASH_DECLINING, CURRENT_RATIO_BELOW_ONE). ' +
      'UNITS: money values are whole units of the reporting currency in the `currency` field, normally GBP — i.e. pounds sterling, not pence and not thousands. ' +
      'null means the figure was not published: small and micro-entity companies usually file filleted accounts with no turnover or profit. ' +
      'Companies that file only PDF or group accounts can have no periods. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_financial_history,
    annotations: { title: 'Financial history', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/financials/${seg(normaliseCompanyNumber(company_number))}/history` }));

  server.registerTool('get_health_score', {
    title: 'Company health score',
    description:
      'CompanyStack Health Score for a company: a rules-based indicator from 0 to 100 (higher is healthier) built from public records — ' +
      'registration status and age, filing timeliness, ownership stability, secured borrowing (charges), financial strength from the company\'s filed accounts ' +
      '(net assets, net current liabilities, losses and how long they have persisted), ' +
      'mass-registration registered offices, sector survival norms, regulator registrations and London Gazette insolvency notices. ' +
      'Returns overall_score, grade (A+ ≥90, A ≥80, B+ ≥70, B ≥60, C+ ≥50, C ≥40, D ≥30, F <30), ' +
      'risk_level (very_low ≥75, low ≥60, medium ≥45, high ≥30, critical <30), weighted dimensions with the signals behind each score, red_flags, ' +
      'positive_signals, score_caps (ceilings applied, e.g. persistent net liabilities), check_items (not scored: other companies whose PSC has the same name and month and year of birth that failed, and disqualified directors register entries with the same name and month and year of birth as a PSC, which are possible matches to review unless the entry also names this company; ' +
      'each may be a different person, so report it as the stated fact only, never as the person\'s record), score_confidence (low when no accounts figures are held — ' +
      'say so to the user), excluded_dimensions (and why), methodology, data_as_of and data_coverage. ' +
      'It is NOT a credit rating or a probability of default and has not been statistically validated against outcomes; describe it to users as an indicator. ' +
      'A UK establishment (BR), overseas company (FC, SF, NF) or overseas entity (OE) is not rated: overall_score, grade and risk_level are null and ' +
      'not_rated gives a code and the reason; tell the user it is not rated and why, and never give it a grade or a risk level. ' +
      `${PLAN_STARTER_PREVIEW}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.get_health_score,
    annotations: { title: 'Company health score', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/intelligence/health/${seg(normaliseCompanyNumber(company_number))}` }));

  server.registerTool('get_accounts', {
    title: 'Filed accounts, year by year',
    description:
      'Every year of accounts figures CompanyStack holds for a company, newest first, read from the accounts it filed at Companies House, with ratios and where each ' +
      'year came from: source.kind is filed (electronic accounts), scanned (PDF or paper read by OCR), comparative (the prior-year column of the next year\'s accounts) ' +
      'or unverified, with source.quality and flags from the plausibility checks. A company that heads a group files its own figures (basis company) and the ' +
      'group\'s (basis group); by default one row per year is returned, the group figures where held. Figures include turnover, profit, total assets, cash, ' +
      'current and total liabilities, net assets and employees. UNITS: whole units of the `currency` filed (normally GBP pounds, not pence or thousands); ' +
      'null means not filed (small and micro companies often omit turnover and profit). The figures are the company\'s own, as filed: not audited or verified by CompanyStack. ' +
      `${PLAN_STARTER_PREVIEW}`,
    inputSchema: z.object({
      company_number: companyNumber,
      basis: z.enum(['presented', 'group', 'company']).optional().describe('presented (default): one row per year, group figures where held. group or company: that basis only.'),
      limit: z.number().int().min(1).max(50).default(20).describe('Years to return, newest first (1–50, default 20).'),
    }),
    outputSchema: OUT.get_accounts,
    annotations: { title: 'Filed accounts', ...READ_ONLY },
  }, async ({ company_number, basis, limit }) =>
    call(api, { method: 'GET', path: `/accounts/${seg(normaliseCompanyNumber(company_number))}`, query: { basis, limit } }));

  server.registerTool('screen_companies', {
    title: 'Screen companies by figures, place and filings',
    description:
      'The financial screener: UK companies matching every filter given, for prospect lists, sector and lending screens. Filters on the latest filed accounts ' +
      '(turnover, net assets, profit, employees, total assets: whole pounds), year-on-year turnover growth, SIC code, region, town or ONS local authority, ' +
      'incorporation date, overdue accounts, Gazette notices and outstanding charges. When a figure is filtered or sorted on, each company is judged on its ' +
      'latest filed accounts (basis_code accounts); otherwise every company on the register counts, with or without accounts (register). Give at least one filter. ' +
      'Returns total (capped at 10,000), filters_applied, notes and results with company_number, company_name, status, SIC, the latest figures, town, region, ' +
      'incorporation date, due dates and overdue days, outstanding charges and the latest Gazette notice. Figures that fail plausibility checks and companies at ' +
      'mass-registration addresses are left out. Page with offset. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      min_turnover: z.number().optional().describe('Turnover at least, in pounds, e.g. 1000000.'),
      max_turnover: z.number().optional().describe('Turnover at most, in pounds.'),
      min_net_assets: z.number().optional().describe('Net assets at least (negative for net liabilities).'),
      max_net_assets: z.number().optional().describe('Net assets at most.'),
      min_profit: z.number().optional().describe('Profit at least.'),
      max_profit: z.number().optional().describe('Profit at most.'),
      min_employees: z.number().int().optional().describe('Employees at least.'),
      max_employees: z.number().int().optional().describe('Employees at most.'),
      min_assets: z.number().optional().describe('Total assets at least.'),
      max_assets: z.number().optional().describe('Total assets at most.'),
      min_turnover_growth: z.number().optional().describe('Turnover growth on the year before, at least, in percent.'),
      sic_code: z.string().trim().regex(/^\d{2,5}(,\d{2,5})*$/).optional().describe('SIC code or its start (2–5 digits), comma-separated for several, e.g. "62" or "56101,56102".'),
      region: z.string().trim().max(60).optional().describe('Region slug, e.g. "london", "north-west", "yorkshire-and-the-humber", "scotland".'),
      town: z.string().trim().max(60).optional().describe('Registered office post town, e.g. "LEEDS".'),
      local_authority: z.string().trim().max(600).optional().describe('ONS local authority codes, comma-separated, e.g. "E08000035" (Leeds).'),
      incorporated_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Incorporated on or after (YYYY-MM-DD).'),
      incorporated_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Incorporated on or before (YYYY-MM-DD).'),
      status: z.string().trim().max(40).optional().describe('Company status, e.g. "active".'),
      accounts_overdue: z.boolean().optional().describe('Only companies whose accounts are overdue.'),
      has_charges: z.boolean().optional().describe('Only companies with outstanding charges (secured borrowing).'),
      gazette: z.string().trim().max(200).optional().describe('Gazette notice groups, comma-separated, e.g. "insolvency".'),
      exclude_holding: z.boolean().optional().describe('Leave out holding and financing vehicles.'),
      sort: z.enum(['turnover', 'assets', 'net_assets', 'profit', 'employees', 'name', 'turnover_growth', 'incorporated', 'accounts_due']).optional(),
      order: z.enum(['asc', 'desc']).optional(),
      limit: z.number().int().min(1).max(100).default(25).describe('Companies per page, 1–100 (default 25).'),
      offset: z.number().int().min(0).max(10_000).default(0).describe('Companies to skip, for paging.'),
    }),
    outputSchema: OUT.screen_companies,
    annotations: { title: 'Screen companies', ...READ_ONLY },
  }, async ({ accounts_overdue, has_charges, exclude_holding, ...rest }) => {
    const filters = Object.entries(rest).filter(([k, v]) => !['sort', 'order', 'limit', 'offset'].includes(k) && v !== undefined);
    if (!filters.length && !accounts_overdue && !has_charges) {
      return textResult('Give at least one filter: a figure range (e.g. min_turnover), sic_code, region, town, local_authority, incorporated_from, status, accounts_overdue, has_charges or gazette.', true);
    }
    return call(api, {
      method: 'GET', path: '/accounts/search/filter',
      query: {
        ...rest,
        accounts_overdue: accounts_overdue ? 'true' : undefined,
        has_charges: has_charges ? 'true' : undefined,
        exclude_holding: exclude_holding ? 'true' : undefined,
      },
    });
  });

  server.registerTool('screen_sanctions', {
    title: 'Screen a company against sanctions lists',
    description:
      'Screen a company\'s name and previous names, its current owners (persons with significant control) and its current officers against the official sanctions ' +
      'lists CompanyStack loads, each from its official publisher (the UK Sanctions List and the EU, US, Canadian, Australian, New Zealand, Japanese and French lists). ' +
      'Returns verdict (with verdict_label and summary), the subjects screened, matches (each with what agreed and disagreed: birth month and year, nationality or country, ' +
      'registration numbers; the reasons; and a link to the official entry) and ruled_out. ' +
      'A NAME MATCH IS NOT A FINDING THAT ANYONE IS SANCTIONED, and no match is not a clearance: report potential matches as needing human review. ' +
      'lists shows the list versions screened; a list that could not be loaded is in lists_not_screened and was not checked. Nothing is stored (run_kyb_check stores a record). ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.screen_sanctions,
    annotations: { title: 'Sanctions screening', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/sanctions/company/${seg(normaliseCompanyNumber(company_number))}` }));

  server.registerTool('run_kyb_check', {
    title: 'Run a KYB check (uses quota, stores a record)',
    description:
      'WARNING: every call counts against the API key\'s request quota and permanently stores a KYB check record on the account, as due-diligence evidence. ' +
      'Only run it when the user asks to verify a company; do not run it speculatively or repeat it for the same company — use list_kyb_checks to find earlier results. ' +
      'Runs structured know-your-business checks against public registers: existence and status, name and registered postcode match, age, overdue accounts and ' +
      'confirmation statement, Gazette company insolvency notices, PSC register (a company with no PSC is checked for the statement it filed instead: NO_REGISTRABLE_PERSON_STATED is a warning quoting the company\'s own statement, never a clean result; PSC_STATEMENT_OPEN_QUESTION is a refer; PSC_STATEMENTS_UNAVAILABLE is unable_to_check) and discrepancies against the beneficial owners supplied, named directors, ' +
      'disqualified-director screening (unable_to_check while CompanyStack\'s copy of the register is not complete and current), optional ECCTA identity verification, registered-address density and net assets. ' +
      'Returns check_id, outcome (pass, refer, fail, or unable_to_check when a check that matters could not run, for example the officers could not be read from Companies House or a source the check needs is missing, incomplete or out of date: never a pass, run it again later), ' +
      'summary, reason_codes (e.g. COMPANY_DISSOLVED, NAME_MISMATCH, PSC_DISCREPANCY, ACCOUNTS_OVERDUE, OFFICERS_UNAVAILABLE), warnings, ' +
      'per-check results with evidence, facts.charges (outstanding and satisfied charges as at a date: information only, not a check), data_as_of, checked_at and a disclaimer. Name matches without a full date of birth are possible matches only; ' +
      'the result supports, and does not replace, the user\'s own customer due diligence. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      company_number: companyNumber,
      expected_name: z.string().trim().max(160).optional().describe('The company name the customer gave, to compare with the register.'),
      expected_postcode: z.string().trim().max(10).optional().describe('The registered office postcode the customer gave.'),
      expected_pscs: z.array(z.string().trim().min(1).max(160)).max(25).optional().describe('Beneficial owners the customer declared, compared with the PSC register.'),
      expected_directors: z.array(z.string().trim().min(1).max(160)).max(25).optional().describe('People who claim to be directors.'),
      include_identity_verification: z.boolean().optional().describe('Also check Companies House identity verification (ECCTA) deadlines for directors and PSCs. Default false.'),
      reference: z.string().trim().max(100).optional().describe('The user\'s own reference (e.g. a client ID), stored with the check.'),
    }),
    outputSchema: OUT.run_kyb_check,
    annotations: { title: 'Run a KYB check', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ company_number, ...rest }, ctx) => {
    const body = { company_number: normaliseCompanyNumber(company_number), ...rest };
    return call(api, { method: 'POST', path: '/kyb/check', body, idempotencyKey: await toolCallKey(requestIdOf(ctx), 'run_kyb_check', 'check', body) });
  });

  server.registerTool('list_kyb_checks', {
    title: 'Earlier KYB checks',
    description:
      'List KYB checks already run on this account, newest first, without running any more (no stored record is created): check_id, company_number, company_name, ' +
      'reference, outcome (pass, refer, fail, unable_to_check), reason_codes and checked_at. Page with next_cursor. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      company_number: companyNumber.optional(),
      outcome: z.enum(['pass', 'refer', 'fail', 'unable_to_check']).optional().describe('Only checks with this outcome.'),
      limit: z.number().int().min(1).max(100).default(20).describe('Checks per page, 1–100 (default 20).'),
      cursor: z.string().max(500).optional().describe('next_cursor from the previous page.'),
    }),
    outputSchema: OUT.list_kyb_checks,
    annotations: { title: 'Earlier KYB checks', ...READ_ONLY },
  }, async ({ company_number, outcome, limit, cursor }) =>
    call(api, { method: 'GET', path: '/kyb/checks', query: { company_number: company_number ? normaliseCompanyNumber(company_number) : undefined, outcome, limit, cursor } }));

  server.registerTool('get_changes', {
    title: 'Register change feed',
    description:
      'Changes to the UK company register recorded by CompanyStack from the monthly snapshot import, so an event can lag the change by up to about five weeks, oldest first, cursor-paginated: ' +
      'each event has id, company_number, change_type (added, updated, dissolved, removed_from_snapshot, missing_from_snapshot), source, occurred_at and a company summary. ' +
      'Without cursor the feed starts at since (default 7 days ago). Store next_cursor and pass it back to get only newer events. Each call scans at most 20,000 events, ' +
      'so with narrow filters a page can be empty while has_more is true — keep paging. ' +
      `${PLAN_STARTER}`,
    inputSchema: z.object({
      cursor: z.string().max(500).optional().describe('next_cursor from a previous call.'),
      since: z.string().max(40).optional().describe('ISO 8601 date or date-time to start from when no cursor is given, e.g. "2026-09-01".'),
      types: z.array(z.enum(['added', 'updated', 'dissolved', 'removed_from_snapshot', 'missing_from_snapshot'])).max(5).optional().describe('Only these change types.'),
      company_numbers: z.array(z.string().trim().regex(/^[A-Za-z0-9]{1,8}$/)).max(500).optional().describe('Only these companies (up to 500).'),
      watchlist_only: z.boolean().optional().describe('Only companies on the account\'s watchlist.'),
      sic: z.string().max(200).optional().describe('Comma-separated SIC codes or 2–4 digit prefixes, e.g. "62,6311".'),
      postcode: z.string().max(200).optional().describe('Comma-separated postcode areas, districts, sectors or full postcodes, e.g. "EC2,M1".'),
      limit: z.number().int().min(1).max(500).default(100).describe('Events per page, 1–500 (default 100).'),
    }),
    outputSchema: OUT.get_changes,
    annotations: { title: 'Register change feed', ...READ_ONLY },
  }, async ({ cursor, since, types, company_numbers, watchlist_only, sic, postcode, limit }) =>
    call(api, {
      method: 'GET', path: '/changes',
      query: {
        cursor, since, types: types?.join(','), companies: company_numbers?.map(normaliseCompanyNumber).join(','),
        watchlist: watchlist_only, sic, postcode, limit,
      },
    }));

  if (!omit.has('new_company_check')) {
  server.registerTool('new_company_check', {
    title: 'New company check',
    description:
      'Who is behind a new UK company and what to check before dealing with it, from the Companies House register: age, the directors and each director\'s other ' +
      'appointments (matched by Companies House officer id, with how many of those companies were dissolved or went into insolvency; same-name matches against ' +
      'PSC records are listed only as "possible" and may be a different person), persons with significant control or the statement that there are none, the first ' +
      'shareholders at incorporation with percentages (when the incorporation filing has been read), how many companies share the registered office postcode ' +
      '(flagged at 100 or more: formation agents, accountants, virtual offices), sanctions screening of officers and owners, and the first accounts and ' +
      'confirmation statement due dates. For new companies: incorporated less than 24 months ago with no accounts filed; for others eligible is false. ' +
      'Report facts as stated; a shared address or a director\'s dissolved companies is not a finding of wrongdoing, and a sanctions name match is not a finding that anyone is sanctioned. ' +
      'Free API plan: the summary (age, shared address, PSCs or the no-PSC statement, the three largest first shareholders with the number of shareholders and the share the three hold, ' +
      'first accounts due, the number of directors\' other appointments) for 25 companies a day. Starter and above: the full check, with every shareholder.',
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.new_company_check,
    annotations: { title: 'New company check', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/company/${seg(normaliseCompanyNumber(company_number))}/new-company-check` }));
  }

  if (!omit.has('new_companies')) {
  server.registerTool('new_companies', {
    title: 'New UK companies (incorporations feed)',
    description:
      'Companies incorporated in the UK, newest first, as they reach the Companies House register. Each result has company_number, company_name, company_type, ' +
      'incorporation_date, sic_codes, registered office post town, postcode and region, how many companies share the postcode, the directors and how many hold ' +
      'appointments at other companies (status not_read for companies not read yet), PSC count, and first accounts and confirmation statement due dates. ' +
      'Filters combine with AND. Directors\' names are published in their business capacity: do not suggest using them for unsolicited marketing to individuals. ' +
      'Free API plan: the latest 10 companies of one day (date within the last 7 days), with name, number, incorporation date, SIC codes and postcode only; ' +
      'filters and paging need Starter (90 days back) or Business (2 years back).',
    inputSchema: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('One incorporation day, YYYY-MM-DD (default: the newest day held).'),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Start of a date range, YYYY-MM-DD (paid plans).'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('End of a date range, YYYY-MM-DD (paid plans).'),
      sic: z.string().max(200).optional().describe('SIC codes or 2–4 digit prefixes, comma-separated, e.g. "56101" or "62".'),
      region: z.enum(['TLC', 'TLD', 'TLE', 'TLF', 'TLG', 'TLH', 'TLI', 'TLJ', 'TLK', 'TLL', 'TLM', 'TLN']).optional()
        .describe('ONS region: TLC North East, TLD North West, TLE Yorkshire and The Humber, TLF East Midlands, TLG West Midlands, TLH East of England, TLI London, TLJ South East, TLK South West, TLL Wales, TLM Scotland, TLN Northern Ireland.'),
      town: z.string().max(60).optional().describe('Registered office post town, e.g. "LEEDS".'),
      postcode: z.string().max(8).optional().describe('Postcode area, district or sector, e.g. "LS1" or "M1 1".'),
      type: z.enum(['ltd', 'plc', 'llp', 'guarantee', 'lp', 'cic', 'unlimited']).optional().describe('Company type.'),
      shared_address: z.boolean().optional().describe('true: registered at a postcode shared with 100 or more companies; false: not.'),
      directors_with_other_companies: z.boolean().optional().describe('true: at least one director holds appointments at other companies.'),
      limit: z.number().int().min(1).max(100).default(25).describe('Results per page, 1–100 (paid plans).'),
      offset: z.number().int().min(0).max(100_000).default(0).describe('Results to skip, for paging (paid plans).'),
    }),
    outputSchema: OUT.new_companies,
    annotations: { title: 'New UK companies', ...READ_ONLY },
  }, async ({ date, from, to, sic, region, town, postcode, type, shared_address, directors_with_other_companies, limit, offset }) => {
    const filtered = !!(from || to || sic || region || town || postcode || type || shared_address !== undefined || directors_with_other_companies !== undefined);
    return call(api, {
      method: 'GET', path: '/incorporations',
      query: { date, from, to, sic, region, town, postcode, type, shared_address, directors_with_other_companies, ...(filtered || offset ? { limit, offset } : {}) },
    });
  });
  }

  if (!omit.has('creditor_pack')) {
  server.registerTool('creditor_pack', {
    title: 'Creditor Pack',
    description:
      'For a UK company with a proposal to strike off, liquidation, administration, receivership or a voluntary arrangement on the register, or a petition to wind up, a ' +
      'winding-up order or an appointment of liquidators or administrators in the last 12 months): what someone the company owes money needs. What has happened, with ' +
      'dates from the register, the filing history and Gazette notices; the deadlines (objecting to a strike-off: at least 2 weeks before the strike-off date, which is ' +
      '2 months from the first Gazette notice, or 28 days in some compulsory cases, as the notice says; a claim by the date in a notice to creditors; the last date for proving before a dividend), each worked out only where the notice gives or ' +
      'implies it, else status check_notice with the notice linked; the insolvency practitioner as the notice and Companies House name them; the company\'s charges (who is entitled to each, ' +
      'its dates and what it secures, outstanding first, as at a date; when charges.available is false they could not be read, which is not a statement that there are none; no total secured amount is given); the controllers\' other ' +
      'current companies (a person matched by name and month and year of birth is a possible match only and may be a different person); and plain steps linking to ' +
      'GOV.UK and the Insolvency Service. For other companies applies is false. Report dates and facts as stated, say a date must be checked against the notice ' +
      'where status is check_notice, and say this is general information, not legal advice. ' + PLAN_STARTER,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.creditor_pack,
    annotations: { title: 'Creditor Pack', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/company/${seg(normaliseCompanyNumber(company_number))}/creditor-pack` }));
  }

  if (!omit.has('payment_risk')) {
  server.registerTool('payment_risk', {
    title: 'Can They Pay? (payment risk patterns)',
    description:
      'The patterns creditors check that hold for a UK company, each with its evidence, rule, source and date: net assets and cash falling, creditors ' +
      'rising against current assets, accounts or confirmation statement overdue, earlier figures restated downward, controllers\' other companies in insolvency or ' +
      'strike-off (possible matches by name and month and year of birth, which may be different people), a registered office where many companies have closed or are ' +
      'closing, a change of control in the last 12 months, a petition to wind up, a registered office removed by Companies House, and a registered office moved in the ' +
      'last 12 months to an address used in insolvencies. checked lists every rule looked ' +
      'at; accounts_quality holds the accounts-quality flags when they are on. There is no score and no verdict: report the patterns as patterns with their evidence, ' +
      'never as a prediction that the company will fail, and note that many companies show one or more and carry on trading. ' +
      'reported_payment_practices, present only for a company that has filed a payment practices report with the government (large companies and LLPs must, most ' +
      'companies need not, so its absence says nothing), holds the company\'s own reported figures: the reporting period, the date filed, the average days to pay, ' +
      'the share of invoices paid within 30 days, in 31 to 60 days and later than 60 days, and the share not paid within agreed terms. Give them as figures the ' +
      'company reported to the government for that period, with the period and the filing date, never as a rating or as your own or CompanyStack\'s assessment. ' + PLAN_STARTER,
    inputSchema: z.object({ company_number: companyNumber }),
    outputSchema: OUT.payment_risk,
    annotations: { title: 'Can They Pay?', ...READ_ONLY },
  }, async ({ company_number }) => call(api, { method: 'GET', path: `/company/${seg(normaliseCompanyNumber(company_number))}/payment-risk` }));
  }

  server.registerTool('get_lists', {
    title: 'Your company lists',
    description:
      'The company lists on this account (e.g. clients, suppliers, a lending portfolio, prospects; the watchlist is the default list "My watchlist"). ' +
      'Each list has id, name, purpose, monitoring settings and stats: company_count, status mix, health-grade mix, overdue filings, unread alerts and the next deadline. ' +
      'Also returns the plan\'s list limits and usage. Use a list id with get_list_companies or add_companies_to_list; create_list makes another. ' +
      `${PLAN_FREE}`,
    inputSchema: z.object({
      include_archived: z.boolean().default(false).describe('Include archived lists.'),
    }),
    outputSchema: OUT.get_lists,
    annotations: { title: 'Your company lists', ...READ_ONLY },
  }, async ({ include_archived }) => call(api, { method: 'GET', path: '/lists', query: { include_archived } }));

  server.registerTool('create_list', {
    title: 'Create a company list',
    description:
      'Create a named company list on the account, e.g. clients, suppliers, a lending portfolio or prospects. Lists are monitored for changes by default. ' +
      'Returns list (id, name, purpose, monitor) with the plan\'s limits and usage; pass list.id to add_companies_to_list. ' +
      'The number of lists is capped by plan (get_lists shows the limit): at the cap the API answers list_limit_reached, so add to an existing list instead. ' +
      'A name already in use answers list_name_taken. To add companies without choosing a list, call add_companies_to_list without list_id. ' +
      `${PLAN_FREE}`,
    inputSchema: z.object({
      name: z.string().trim().min(1).max(80).describe('List name, unique on the account, e.g. "Suppliers" (1–80 characters).'),
      purpose: z.enum(['clients', 'suppliers', 'portfolio', 'prospects', 'competitors', 'other']).default('other').describe('What the list is for.'),
      description: z.string().trim().max(500).optional().describe('Optional note about the list (up to 500 characters).'),
      monitor: z.boolean().optional().describe('Watch the companies for register changes and raise alerts (default true).'),
    }),
    outputSchema: OUT.create_list,
    annotations: { title: 'Create a company list', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ name, purpose, description, monitor }, ctx) => {
    const body = { name, purpose, description, monitor };
    return call(api, { method: 'POST', path: '/lists', body, idempotencyKey: await toolCallKey(requestIdOf(ctx), 'create_list', 'create', body) });
  });

  server.registerTool('get_list_companies', {
    title: 'Companies on a list',
    description:
      'The companies on one of the account\'s lists, each with status, health grade and score, last accounts date, next filing deadline, overdue flag, ' +
      'latest change, unread alerts, latest KYB outcome, and the user\'s reference, tags and note. Filter and sort server-side. ' +
      `${PLAN_FREE}`,
    inputSchema: z.object({
      list_id: z.number().int().positive().describe('List id from get_lists.'),
      search: z.string().trim().max(200).optional().describe('Search name, number, reference, note and tags.'),
      status: z.enum(['all', 'active', 'at_risk', 'closed', 'not_found']).optional().describe('Status group.'),
      grade: z.enum(['A', 'B', 'C', 'D', 'F', 'unscored']).optional().describe('Health grade band.'),
      overdue: z.boolean().optional().describe('Only companies with overdue filings.'),
      sort: z.enum(['name', 'added', 'grade', 'status', 'next_deadline', 'last_accounts', 'latest_change', 'ref']).optional(),
      order: z.enum(['asc', 'desc']).optional(),
      limit: z.number().int().min(1).max(500).default(100).describe('Companies per page, 1–500 (default 100).'),
      offset: z.number().int().min(0).default(0),
    }),
    outputSchema: OUT.get_list_companies,
    annotations: { title: 'Companies on a list', ...READ_ONLY },
  }, async ({ list_id, search, ...rest }) =>
    call(api, { method: 'GET', path: `/lists/${seg(list_id)}/items`, query: { q: search, ...rest } }));

  server.registerTool('add_companies_to_list', {
    title: 'Add companies to a list',
    description:
      'Add companies to one of the account\'s lists by company number (monitored lists then alert on changes). Without list_id the companies go on ' +
      'the account\'s default list, "My watchlist", which is created if the account has none; that costs one extra API request. ' +
      'Companies already on another of the account\'s lists use none of the plan\'s company cap; supplying a reference, note or tags for a company ' +
      'already on the list updates it. Returns list_id, added, updated, already_on_list, not_found and over_limit (numbers that did not fit the plan\'s cap), ' +
      'with companies_used and companies_limit. ' +
      `${PLAN_FREE} The number of companies across all lists is capped by plan.`,
    inputSchema: z.object({
      list_id: z.number().int().positive().optional().describe('List id from get_lists or create_list. Leave out to use the default list ("My watchlist").'),
      companies: z.array(z.object({
        company_number: companyNumber,
        custom_ref: z.string().trim().max(64).optional().describe('The user\'s own reference for this company.'),
        note: z.string().trim().max(1000).optional(),
        tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
      })).min(1).max(1000).describe('Companies to add (1–1,000 per call).'),
    }),
    outputSchema: OUT.add_companies_to_list,
    annotations: { title: 'Add companies to a list', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ list_id, companies }, ctx) => {
    const requestId = requestIdOf(ctx);
    let listId = list_id;
    let note: string | undefined;
    if (listId === undefined) {
      const res = await request(api, { method: 'POST', path: '/lists/default', idempotencyKey: await toolCallKey(requestId, 'add_companies_to_list', 'default-list', { companies }) });
      if (isToolResult(res)) return res;
      const body = asRecord(res.body);
      if (!ok(res)) {
        const suggested = typeof body.suggested_list_id === 'number' ? body.suggested_list_id : null;
        return textResult(describeApiError(res) + (suggested ? ` To add the companies to that list, call add_companies_to_list again with list_id ${suggested}.` : ''), true);
      }
      const defaultList = asRecord(body.list);
      if (typeof defaultList.id !== 'number') return textResult('CompanyStack did not return the default list. Call get_lists and pass a list_id.', true);
      listId = defaultList.id;
      note = `Added to the default list "${String(defaultList.name ?? 'My watchlist')}" (list_id ${listId}${body.created === true ? ', created just now' : ''}).`;
    }
    const items = { items: companies.map((c) => ({ ...c, company_number: normaliseCompanyNumber(c.company_number) })), method: 'api' };
    const res = await request(api, {
      method: 'POST', path: `/lists/${seg(listId)}/items`, body: items,
      idempotencyKey: await toolCallKey(requestId, 'add_companies_to_list', `items:${listId}`, items),
    });
    if (isToolResult(res)) return res;
    if (!ok(res)) return textResult(describeApiError(res), true);
    return jsonResult({ list_id: listId, ...asRecord(res.body) }, note);
  });
}

/** Tool names, in registration order (used by tests and documentation). */
export const TOOL_NAMES = [
  'search_companies', 'get_company', 'get_officers', 'get_officer_appointments', 'get_persons_with_significant_control', 'get_shareholders', 'get_filing_history',
  'get_financial_history', 'get_health_score', 'get_accounts', 'screen_companies', 'screen_sanctions', 'run_kyb_check', 'list_kyb_checks',
  'get_changes', 'new_company_check', 'new_companies',
  'creditor_pack', 'payment_risk',
  'get_lists', 'create_list', 'get_list_companies', 'add_companies_to_list',
] as const;

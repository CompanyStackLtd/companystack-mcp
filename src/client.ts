/**
 * fetch-based ApiRequester for the public CompanyStack API.
 */
import type { ApiRequest, ApiRequester, ApiResponse } from './tools.js';
import { VERSION } from './version.js';

export const DEFAULT_BASE_URL = 'https://api.companystack.co.uk';

export interface ClientOptions {
  /** API key (starts with cs_). Defaults to process.env.COMPANYSTACK_API_KEY. */
  apiKey?: string;
  /** Defaults to process.env.COMPANYSTACK_API_URL, then https://api.companystack.co.uk. */
  baseUrl?: string;
  /** Per-attempt timeout in milliseconds (default 30,000). */
  timeoutMs?: number;
  /**
   * Retries for 5xx responses and network errors on GET requests and on writes that
   * carry an Idempotency-Key (every write a tool makes), and for a 429 whose
   * Retry-After is at most maxRetryWaitSeconds (default 2).
   */
  maxRetries?: number;
  /** Longest Retry-After (seconds) worth waiting for inside a tool call (default 5). */
  maxRetryWaitSeconds?: number;
  fetch?: typeof fetch;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildUrl(baseUrl: string, req: ApiRequest): string {
  const url = new URL(baseUrl.replace(/\/+$/, '') + req.path);
  for (const [key, value] of Object.entries(req.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export function createFetchRequester(options: ClientOptions = {}): ApiRequester {
  const apiKey = options.apiKey ?? process.env.COMPANYSTACK_API_KEY ?? '';
  const baseUrl = options.baseUrl ?? process.env.COMPANYSTACK_API_URL ?? DEFAULT_BASE_URL;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRetries = options.maxRetries ?? 2;
  const maxWait = options.maxRetryWaitSeconds ?? 5;
  const doFetch = options.fetch ?? globalThis.fetch;

  return async (req: ApiRequest): Promise<ApiResponse> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': `companystack-mcp/${VERSION}`,
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    // A write carries the tool call's key (tools.ts toolCallKey): the API carries it out once however often it is sent,
    // so it is retried like a read, and during an outage the API keeps it and carries it out later
    if (req.idempotencyKey && req.method !== 'GET') headers['Idempotency-Key'] = req.idempotencyKey;
    const url = buildUrl(baseUrl, req);
    const idempotent = req.method === 'GET' || headers['Idempotency-Key'] !== undefined;

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (idempotent && attempt < maxRetries) { await sleep(500 * 2 ** attempt); continue; }
        throw err;
      }

      const retryAfter = Number(res.headers.get('retry-after'));
      const retryable =
        attempt < maxRetries &&
        ((res.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= maxWait) ||
          (idempotent && res.status >= 500 && res.status !== 501));
      if (retryable) {
        await res.body?.cancel().catch(() => {});
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, maxWait) * 1000 : 500 * 2 ** attempt;
        await sleep(waitMs);
        continue;
      }

      const text = await res.text();
      let body: unknown = text;
      if (text) { try { body = JSON.parse(text); } catch { /* not JSON: keep the text */ } }
      return { status: res.status, headers: res.headers, body };
    }
  };
}

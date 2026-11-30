/**
 * Streamable HTTP transport for self-hosting the CompanyStack MCP server.
 *
 * Stateless: every request is answered by a fresh server instance, so nothing
 * is held between requests and the process can sit behind a load balancer.
 * The API key comes from the request (Authorization: Bearer cs_… or
 * X-Api-Key), falling back to COMPANYSTACK_API_KEY when the operator set one.
 *
 * CompanyStack also hosts this for you at https://api.companystack.co.uk/mcp.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { createCompanyStackServer, type ServerOptions } from './server.js';

export interface HttpOptions extends ServerOptions {
  /** Largest accepted request body in bytes (default 1 MB). */
  maxBodyBytes?: number;
}

/** The API key a request carries: Authorization: Bearer … or X-Api-Key. */
export function keyFromHeaders(get: (name: string) => string | null | undefined): string | undefined {
  const auth = get('authorization');
  if (auth && /^Bearer\s+\S/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const header = get('x-api-key');
  return header ? header.trim() : undefined;
}

/** A web-standard MCP handler: pass it a Request (and the caller's key) and get a Response. */
export function createCompanyStackHandler(options: HttpOptions = {}): McpHttpHandler {
  return createMcpHandler(
    (ctx) => createCompanyStackServer({ ...options, apiKey: ctx.authInfo?.token || options.apiKey }),
    { responseMode: 'auto', maxRequestBodySize: options.maxBodyBytes ?? 1_000_000 },
  );
}

async function toWebRequest(req: IncomingMessage, limit: number): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  if (req.method === 'POST') {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
      chunks.push(chunk as Buffer);
    }
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
    else if (value !== undefined) headers.set(name, value);
  }
  const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
  return new Request(url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
}

async function writeWebResponse(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => { headers[name] = value; });
  res.writeHead(response.status, headers);
  if (!response.body) { res.end(); return; }
  await new Promise<void>((resolve, reject) => {
    const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    body.on('error', reject);
    res.on('close', () => { body.destroy(); resolve(); });
    body.pipe(res).on('finish', resolve);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createHttpServer(options: HttpOptions = {}): Server {
  const limit = options.maxBodyBytes ?? 1_000_000;
  const handler = createCompanyStackHandler(options);

  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health' && req.method === 'GET') return sendJson(res, 200, { status: 'ok' });
    if (path !== '/mcp') return sendJson(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' });
    try {
      const request = await toWebRequest(req, limit);
      const apiKey = keyFromHeaders((name) => request.headers.get(name)) ?? options.apiKey;
      const response = await handler.fetch(request, apiKey ? { authInfo: { token: apiKey, clientId: 'companystack-mcp', scopes: [] } } : undefined);
      await writeWebResponse(response, res);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      if (!res.headersSent) sendJson(res, status, { jsonrpc: '2.0', error: { code: status === 413 ? -32600 : -32603, message: status === 413 ? 'Request body too large' : 'Internal error' }, id: null });
      if (status >= 500) console.error('[companystack-mcp] request failed:', err);
    }
  });
  server.on('close', () => { void handler.close(); });
  return server;
}

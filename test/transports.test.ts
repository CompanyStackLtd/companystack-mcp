/**
 * End-to-end over the real transports: the built CLI over stdio, and the
 * Streamable HTTP server with both a current SDK client and a raw 2025-era
 * (initialize → tools/call) JSON-RPC exchange, as older clients send.
 * Run `npm run build` first (npm test does).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createHttpServer, TOOL_NAMES } from '../src/index.js';
import { startMockApi, type MockApi } from './mock-api.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const text = (r: unknown) => ((r as ToolResult).content[0]?.text ?? '');

let api: MockApi;
before(async () => { api = await startMockApi(); });
after(async () => { await api.close(); });

describe('stdio (built CLI)', () => {
  it('lists tools and calls one with COMPANYSTACK_API_KEY from the environment', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI],
      env: { PATH: process.env.PATH ?? '', COMPANYSTACK_API_KEY: 'cs_test', COMPANYSTACK_API_URL: api.url },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-test', version: '1.0.0' });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.match(text(r), /TESCO PLC/);
    assert.equal(api.requests.at(-1)!.headers.authorization, 'Bearer cs_test');
    await client.close();
  });

  it('starts without a key and explains the missing key on a call', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI],
      env: { PATH: process.env.PATH ?? '', COMPANYSTACK_API_URL: api.url },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-test', version: '1.0.0' });
    await client.connect(transport);
    const r = await client.callTool({ name: 'get_company', arguments: { company_number: '00445790' } });
    assert.equal((r as ToolResult).isError, true);
    assert.match(text(r), /COMPANYSTACK_API_KEY/);
    await client.close();
  });
});

describe('Streamable HTTP', () => {
  let server: Server;
  let url: string;
  before(async () => {
    server = createHttpServer({ baseUrl: api.url });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });

  it('serves a current SDK client, using the key from the request header', async () => {
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'X-Api-Key': 'cs_test' } } }));
    const { tools } = await client.listTools();
    assert.equal(tools.length, TOOL_NAMES.length);
    const r = await client.callTool({ name: 'get_health_score', arguments: { company_number: '06450847' } });
    assert.match(text(r), /"overall_score":85/);
    assert.equal(api.requests.at(-1)!.headers.authorization, 'Bearer cs_test');
    await client.close();
  });

  it('serves a 2025-era client (initialize, then tools/call) statelessly', async () => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer cs_free' };
    const init = await fetch(url, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } } }),
    });
    assert.equal(init.status, 200);
    const initBody = await readJsonRpc(init);
    assert.equal(initBody.result.serverInfo.name, 'companystack');
    assert.equal(initBody.result.protocolVersion, '2025-06-18');
    assert.match(initBody.result.instructions, /Companies House/);

    const call = await fetch(url, {
      method: 'POST', headers: { ...headers, 'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_officers', arguments: { company_number: '00445790' } } }),
    });
    const callBody = await readJsonRpc(call);
    assert.equal(callBody.result.isError, true);
    assert.match(callBody.result.content[0].text, /upgrade at https:\/\/companystack\.co\.uk\/pricing\?product=api/);
  });

  it('answers /health and 404s elsewhere', async () => {
    const base = url.replace(/\/mcp$/, '');
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/other`)).status, 404);
  });
});

/** A JSON-RPC response from either a JSON body or a single-event SSE body. */
async function readJsonRpc(res: Response): Promise<any> {
  const body = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const data = body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    return JSON.parse(data[data.length - 1]);
  }
  return JSON.parse(body);
}

#!/usr/bin/env node
/**
 * companystack-mcp — run the CompanyStack MCP server.
 *
 *   companystack-mcp                       stdio (for Claude Desktop, Claude Code, Cursor…)
 *   companystack-mcp --http [--port 3333]  Streamable HTTP at http://127.0.0.1:3333/mcp
 *
 * Environment: COMPANYSTACK_API_KEY (required for data), COMPANYSTACK_API_URL (optional).
 */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCompanyStackServer } from './server.js';
import { createHttpServer } from './http.js';
import { VERSION } from './version.js';

const HELP = `companystack-mcp ${VERSION} — MCP server for CompanyStack UK company data

Usage:
  companystack-mcp                         Run over stdio (default)
  companystack-mcp --http [--port N] [--host H]
                                           Run over Streamable HTTP at http://H:N/mcp
                                           (default 127.0.0.1:3333)
  companystack-mcp --version | --help

Environment:
  COMPANYSTACK_API_KEY   Your API key (cs_…). Create one free at https://companystack.co.uk/signup
  COMPANYSTACK_API_URL   API base URL (default https://api.companystack.co.uk)

In --http mode each request may send its own key (Authorization: Bearer cs_… or
X-Api-Key); COMPANYSTACK_API_KEY is used when a request sends none.
`;

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP); return; }
  if (args.includes('--version') || args.includes('-v')) { process.stdout.write(`${VERSION}\n`); return; }

  if (args.includes('--http')) {
    const port = Number(argValue(args, '--port') ?? process.env.PORT ?? 3333);
    const host = argValue(args, '--host') ?? process.env.HOST ?? '127.0.0.1';
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${port}`);
    const server = createHttpServer();
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    console.error(`[companystack-mcp] Streamable HTTP on http://${host}:${port}/mcp`);
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (!process.env.COMPANYSTACK_API_KEY) {
    // Still start, so clients and registries can list the tools; calls explain how to add a key
    console.error('[companystack-mcp] COMPANYSTACK_API_KEY is not set: tools will return an authentication error until it is.');
  }
  // Serves both the 2025 (initialize) and 2026 protocol eras from one factory
  serveStdio(() => createCompanyStackServer());
}

main().catch((err) => {
  console.error('[companystack-mcp]', err instanceof Error ? err.message : err);
  process.exit(1);
});

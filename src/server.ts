import { McpServer } from '@modelcontextprotocol/server';
import { createFetchRequester, type ClientOptions } from './client.js';
import { registerCompanyStackTools, SERVER_INSTRUCTIONS, type ApiRequester } from './tools.js';
import { VERSION } from './version.js';

export type ServerOptions = ClientOptions & {
  /** Use this requester instead of fetch (e.g. in tests or in-process). */
  requester?: ApiRequester;
};

/** A fresh MCP server with every CompanyStack tool registered. */
export function createCompanyStackServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'companystack', title: 'CompanyStack: UK company data', version: VERSION, websiteUrl: 'https://companystack.co.uk/developers/mcp' },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerCompanyStackTools(server, options.requester ?? createFetchRequester(options));
  return server;
}

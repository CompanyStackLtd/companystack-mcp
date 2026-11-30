import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/version.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const pkg = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
const serverJson = JSON.parse(readFileSync(here('../server.json'), 'utf8'));

describe('package metadata', () => {
  it('keeps versions and names consistent for npm and the MCP Registry', () => {
    assert.equal(VERSION, pkg.version);
    assert.equal(serverJson.version, pkg.version);
    assert.equal(serverJson.packages[0].version, pkg.version);
    assert.equal(serverJson.packages[0].identifier, pkg.name);
    // The registry verifies npm ownership through package.json mcpName
    assert.equal(pkg.mcpName, serverJson.name);
    assert.match(serverJson.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    assert.ok(serverJson.description.length <= 100, 'registry description limit is 100 characters');
    assert.match(serverJson.$schema, /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/);
  });

  it('exposes the 23 tools of the hosted server at https://api.companystack.co.uk/mcp', async () => {
    const { TOOL_NAMES } = await import('../src/index.js');
    assert.equal(TOOL_NAMES.length, 23);
    assert.equal(new Set(TOOL_NAMES).size, 23);
  });
});

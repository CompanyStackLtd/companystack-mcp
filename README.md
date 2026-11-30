# CompanyStack MCP Server (`uk.co.companystack/mcp`)

[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-uk.co.companystack%2Fmcp-4f46e5)](https://registry.modelcontextprotocol.io/v0/servers?search=uk.co.companystack)
[![Endpoint](https://img.shields.io/badge/Endpoint-api.companystack.co.uk%2Fmcp-059669)](https://companystack.co.uk/developers/mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate)](./LICENSE)
[![CompanyStack MCP connector](https://glama.ai/mcp/connectors/uk.co.companystack/mcp/badges/score.svg)](https://glama.ai/mcp/connectors/uk.co.companystack/mcp)

**Live UK company intelligence from Companies House for software agents, IDEs, and developer workflows.**

Search 5M+ UK companies, inspect filed financial accounts and health verdicts, trace officers and PSC ownership, screen sanctions, check new incorporations, and manage live monitoring watchlists, directly over **Streamable HTTP MCP** with zero local binary to install.

- **Remote MCP Endpoint:** `https://api.companystack.co.uk/mcp`
- **Authentication:** OAuth 2.0 (Sign in with CompanyStack) **or** `X-Api-Key: cs_...`
- **Pricing:** Free plan (no card required), **pay-as-you-go prepaid credits from £10** (1–5 credits a call; errors cost nothing), or monthly API plans.

---

## Quick Setup (1-minute copy & paste)

### Claude Code
```bash
claude mcp add --transport http companystack https://api.companystack.co.uk/mcp
```
*(Or with an API key: `claude mcp add --transport http --header "X-Api-Key: cs_YOUR_KEY" companystack https://api.companystack.co.uk/mcp`)*

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "companystack": {
      "url": "https://api.companystack.co.uk/mcp",
      "headers": {
        "X-Api-Key": "cs_YOUR_KEY"
      }
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)
```json
{
  "servers": {
    "companystack": {
      "type": "http",
      "url": "https://api.companystack.co.uk/mcp",
      "headers": {
        "X-Api-Key": "${input:companystack_api_key}"
      }
    }
  },
  "inputs": [
    {
      "id": "companystack_api_key",
      "type": "promptString",
      "description": "CompanyStack API key (cs_...)",
      "password": true
    }
  ]
}
```

### Windsurf (`~/.codeium/windsurf/mcp_config.json`)
```json
{
  "mcpServers": {
    "companystack": {
      "serverUrl": "https://api.companystack.co.uk/mcp",
      "headers": {
        "X-Api-Key": "cs_YOUR_KEY"
      }
    }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`)
Add `https://api.companystack.co.uk/mcp` under **Settings → Connectors → Add custom connector** (supports OAuth 2.0 Sign in with CompanyStack out of the box).

---

## Available Tools (23)

| Category | Tools |
|---|---|
| **Company & Register** | `search_companies`, `get_company`, `get_filing_history`, `get_changes`, `new_companies`, `new_company_check` |
| **People & Ownership** | `get_officers`, `get_officer_appointments`, `get_persons_with_significant_control`, `get_shareholders` |
| **Financials & Risk** | `get_financial_history`, `get_accounts`, `get_health_score`, `payment_risk`, `creditor_pack` |
| **KYB & Screening** | `run_kyb_check`, `list_kyb_checks`, `screen_companies`, `screen_sanctions` |
| **Watchlists & Lists** | `get_lists`, `create_list`, `get_list_companies`, `add_companies_to_list` |

---

## Pay as you go

No monthly plan needed. Credits are paid for in advance by card:

- **£10:** 1,000 credits
- **£50:** 5,500 credits
- **£200:** 24,000 credits

A call is paid from credits only when your API plan does not include it: 1 credit for a standard lookup, 3 for filed accounts, financial figures, group structure and signals, 5 for KYB, the verdict, sanctions and adverse records. Calls your plan includes are never charged.

- Only calls that answer 200 or 201 are charged; errors, refusals, rate limits and timeouts cost nothing.
- With an `Idempotency-Key` header, a repeat of the same request within 24 hours is not charged again.
- With too few credits a paid call answers `402 insufficient_credits` and nothing is charged; the balance never goes below zero.

How to buy and check:

- Balance and every charge: `GET https://api.companystack.co.uk/billing/credits`
- A Stripe payment page: `POST https://api.companystack.co.uk/billing/credits/checkout`, or Billing on the website
- An API key can top up from a saved card (`POST https://api.companystack.co.uk/billing/credits/top-up`) only after the account holder allows it at checkout on the website, up to a monthly cap (£50 unless they change it).

Refunds follow the [refund policy](https://companystack.co.uk/refunds); a refunded top-up removes the credits it paid for.

---

## Documentation & Discovery

- Developer Docs: https://companystack.co.uk/developers/mcp
- Free API Key Signup: https://companystack.co.uk/signup?product=api
- Agent Card: https://companystack.co.uk/.well-known/agent-card.json
- OpenAPI Specification: https://api.companystack.co.uk/openapi.json
- `llms.txt`: https://companystack.co.uk/llms.txt
- Support: support@companystack.co.uk

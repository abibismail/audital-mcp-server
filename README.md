# @audital/mcp-server

A zero-dependency MCP stdio server that gives Claude Code, Cursor and any other MCP client one tool, `audital_check`. Your agent calls it before reporting success. If `proceed` is false, it stops and reports the diff. It treats `NEEDS_VERIFICATION` as unverified.

## Claude Code

```bash
claude mcp add audital -e AUDITAL_API_KEY=$AUDITAL_API_KEY -- npx -y @audital/mcp-server
```

## Cursor and other MCP clients (JSON config)

```json
{
  "mcpServers": {
    "audital": {
      "command": "npx",
      "args": ["-y", "@audital/mcp-server"],
      "env": { "AUDITAL_API_KEY": "ak_..." }
    }
  }
}
```

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `AUDITAL_API_KEY` | required | Your workspace API key (`ak_...`) |
| `AUDITAL_API_URL` | `https://api.audital.ai/api/v1` | API base URL |
| `AUDITAL_FAILURE_POLICY` | `fail_open` | `fail_closed` blocks when Audital is unreachable |
| `AUDITAL_TIMEOUT_MS` | `10000` | Request timeout |

Requires Node.js 18+. Docs: https://audital.ai/docs#agents

## License

MIT
